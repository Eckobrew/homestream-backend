import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { stateDatabase, stateWriteBatches } from '@/state/database';
import type { RecommendationOrigin } from '@/lib/recommendation-signals';
import { MODEL_SCHEMA_VERSION } from './types';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
export function observationDatabase() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_exposures (
        profile_id TEXT NOT NULL, recommendation_id TEXT NOT NULL, row_id TEXT NOT NULL, content_key TEXT NOT NULL,
        feed_id TEXT NOT NULL, schema_version INTEGER NOT NULL, model_version TEXT NOT NULL,
        features_json TEXT NOT NULL, item_embedding TEXT, user_embedding TEXT,
        baseline_rank INTEGER NOT NULL, v2_rank INTEGER NOT NULL, baseline_score REAL NOT NULL,
        v1_prob REAL, v1_snapshot TEXT, v2_prob REAL NOT NULL, sources_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id,recommendation_id,content_key));
      CREATE TABLE IF NOT EXISTS recommender_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, recommendation_id TEXT NOT NULL,
        content_key TEXT NOT NULL, row_id TEXT NOT NULL, event_type TEXT NOT NULL,
        watch_seconds REAL NOT NULL, created_at INTEGER NOT NULL, dedupe_key TEXT NOT NULL UNIQUE);
      CREATE INDEX IF NOT EXISTS recommender_observation_exposure
        ON recommender_observations(profile_id,recommendation_id,content_key);
      CREATE INDEX IF NOT EXISTS recommender_exposure_retention
        ON recommender_exposures(created_at DESC,profile_id,recommendation_id,content_key);
      CREATE TABLE IF NOT EXISTS recommender_observation_state (
        observation_id INTEGER PRIMARY KEY, processed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recommender_training_lock (id INTEGER PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recommender_profile_training_state (profile_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recommender_training_jobs (
        id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS recommender_one_training_job ON recommender_training_jobs(profile_id,action) WHERE state IN ('queued','running');
    `);
    ready.add(db);
  }
  return db;
}

/** Find expired snapshots as a reader; an empty cleanup must not claim SQLite's writer. */
export function pruneUnobservedExposures(db: DatabaseSync): number {
  const expired = db.prepare(`SELECT e.rowid FROM recommender_exposures e
    WHERE NOT EXISTS(SELECT 1 FROM recommender_observations o WHERE o.profile_id=e.profile_id
      AND o.recommendation_id=e.recommendation_id AND o.content_key=e.content_key)
    ORDER BY e.created_at DESC LIMIT -1 OFFSET 20000`).all() as Array<{ rowid: number }>;
  let removed = 0;
  // Release the writer between bounded batches instead of deleting a backlog in one transaction.
  const batches = [];
  for (let offset = 0; offset < expired.length; offset += 8) batches.push(expired.slice(offset, offset + 8).map(row => row.rowid));
  stateWriteBatches(db, batches, batch => {
    // An API observation may arrive after selection. Recheck it atomically before deletion.
    const result = db.prepare(`DELETE FROM recommender_exposures WHERE rowid IN (${batch.map(() => '?').join(',')})
      AND NOT EXISTS(SELECT 1 FROM recommender_observations o WHERE o.profile_id=recommender_exposures.profile_id
        AND o.recommendation_id=recommender_exposures.recommendation_id AND o.content_key=recommender_exposures.content_key)`)
      .run(...batch);
    removed += Number(result.changes);
  });
  return removed;
}

/** Immutable data from the precise feed the client received. Unknown legacy IDs are never guessed. */
export function exposure(profile: string, key: string, origin: RecommendationOrigin) {
  return observationDatabase().prepare(`SELECT * FROM recommender_exposures
    WHERE profile_id=? AND recommendation_id=? AND content_key=? AND row_id=? AND schema_version=?`)
    .get(profile, origin.id, key, origin.rowId, MODEL_SCHEMA_VERSION) as {
      profile_id: string; recommendation_id: string; row_id: string; content_key: string; feed_id: string;
      model_version: string; features_json: string; item_embedding: string | null; user_embedding: string | null;
      baseline_rank: number; v2_rank: number; baseline_score: number; v1_prob: number | null; v1_snapshot: string | null; v2_prob: number;
      sources_json: string; created_at: number;
    } | undefined;
}

export function enqueueObservation(profile: string, key: string, origin: RecommendationOrigin | undefined, event: string, seconds: number, now: number) {
  if (!origin || !['impression', 'play', 'watch', 'complete'].includes(event) || !exposure(profile, key, origin)) return;
  const watch = event === 'watch' && Number.isFinite(seconds) ? Math.max(0, Math.min(60, seconds)) : 0;
  // Playback's session state already deduplicates watch ticks; milestones are unique per exposure.
  const dedupe = `${profile}:${origin.id}:${key}:${event}${event === 'watch' ? `:${now}:${watch}` : ''}`;
  observationDatabase().prepare(`INSERT OR IGNORE INTO recommender_observations
    (profile_id,recommendation_id,content_key,row_id,event_type,watch_seconds,created_at,dedupe_key) VALUES(?,?,?,?,?,?,?,?)`)
    .run(profile, origin.id, key, origin.rowId, event, watch, now, dedupe);
}

export function queueWarmStart(profile: string): string {
  const db = observationDatabase();
  const existing = db.prepare("SELECT id FROM recommender_training_jobs WHERE profile_id=? AND action='warm-start' AND state IN ('queued','running')")
    .get(profile) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  db.prepare("INSERT OR IGNORE INTO recommender_training_jobs(id,profile_id,action,created_at) VALUES(?,?,'warm-start',?)").run(id, profile, Date.now());
  return (db.prepare("SELECT id FROM recommender_training_jobs WHERE profile_id=? AND action='warm-start' AND state IN ('queued','running')").get(profile) as {id:string}).id;
}

export function claimTrainingLock():string|undefined {
  const db=observationDatabase(),token=randomUUID(),now=Date.now();
  const result=db.prepare(`INSERT INTO recommender_training_lock VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE expires<?`).run(token,now+600000,now);
  return result.changes?token:undefined;
}
export function releaseTrainingLock(token:string):void {
  observationDatabase().prepare('DELETE FROM recommender_training_lock WHERE token=?').run(token);
}

export function ownsTrainingLock(token:string):boolean {
  return Boolean(observationDatabase().prepare('SELECT 1 FROM recommender_training_lock WHERE id=1 AND token=? AND expires>?').get(token,Date.now()));
}
