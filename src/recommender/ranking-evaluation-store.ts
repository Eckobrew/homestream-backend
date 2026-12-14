import { gzipSync, gunzipSync } from 'node:zlib';
import { stateDatabase } from '@/state/database';
import { evaluateRanking, type RankingOutcome, type RankingReport, type RankingSnapshot } from './ranking-evaluation';
import type { MediaItem } from '@/types';

const RETENTION_MS = 7 * 86400000;
const MAX_STORAGE_BYTES = 64 * 1048576;
const MAX_SNAPSHOT_BYTES = 4 * 1048576;
const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
export function evaluationDatabase() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS recommender_ranking_snapshots (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, payload BLOB NOT NULL, raw_bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ranking_snapshots_profile_time ON recommender_ranking_snapshots(profile_id,created_at);
      CREATE TABLE IF NOT EXISTS recommender_ranking_outcomes (
      profile_id TEXT NOT NULL,session_id TEXT NOT NULL,content_key TEXT NOT NULL,started_at INTEGER NOT NULL,observed_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_id));
      CREATE INDEX IF NOT EXISTS ranking_outcomes_time ON recommender_ranking_outcomes(observed_at);
      CREATE TABLE IF NOT EXISTS recommender_ranking_reports (id INTEGER PRIMARY KEY CHECK(id=1),created_at INTEGER NOT NULL,payload TEXT NOT NULL);`);
    ready.add(db);
  }
  return db;
}

/** One immutable, non-overlapping 24h holdout opportunity per profile. Never replaced by a newer feed. */
export function needsRankingSnapshot(profileId: string, now: number): boolean {
  return !evaluationDatabase().prepare('SELECT 1 FROM recommender_ranking_snapshots WHERE profile_id=? AND created_at>?')
    .get(profileId, now - 86400000);
}

export function saveRankingSnapshot(snapshot: RankingSnapshot): boolean {
  const db = evaluationDatabase();
  // A title can occur in many proposals. Store each exact metadata variant once, without changing replay hashes.
  const items: MediaItem[] = [], indexes = new Map<string, number>();
  const rows = snapshot.rows.map(row => ({ ...row, items: row.items.map(item => {
    const fingerprint = JSON.stringify(item);
    let index = indexes.get(fingerprint);
    if (index === undefined) { index = items.length; indexes.set(fingerprint, index); items.push(item); }
    return index;
  }) }));
  const raw = JSON.stringify({ format: 'ranking-snapshot-pack-v1', snapshot: { ...snapshot, rows }, items });
  const rawBytes = Buffer.byteLength(raw);
  if (rawBytes > 8 * 1048576) return false;
  const payload = gzipSync(raw);
  if (payload.byteLength > MAX_SNAPSHOT_BYTES) return false;
  // The conditional insert is atomic across worker processes.
  const result = db.prepare(`INSERT OR IGNORE INTO recommender_ranking_snapshots
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM recommender_ranking_snapshots WHERE profile_id=? AND created_at>?)`)
    .run(snapshot.id, snapshot.profileId, snapshot.createdAt, snapshot.createdAt + RETENTION_MS, payload, rawBytes, snapshot.profileId, snapshot.createdAt - 86400000);
  pruneRankingEvaluation(snapshot.createdAt);
  if (result.changes) db.prepare('UPDATE recommender_ranking_reports SET created_at=0 WHERE id=1').run();
  return Boolean(result.changes);
}

/** Called only after measured, seek-safe viewing crosses 120s; no imports, clicks or synthetic negatives. */
export function recordRankingOutcome(profileId: string, sessionId: string, key: string, startedAt: number, at: number) {
  if (!Number.isFinite(at) || !Number.isFinite(startedAt) || startedAt > at) return;
  evaluationDatabase().prepare('INSERT OR IGNORE INTO recommender_ranking_outcomes VALUES(?,?,?,?,?)')
    .run(profileId, sessionId, key, startedAt, at);
}

export function pruneRankingEvaluation(now = Date.now()) {
  const db = evaluationDatabase();
  db.prepare('DELETE FROM recommender_ranking_snapshots WHERE expires_at<=?').run(now);
  db.prepare('DELETE FROM recommender_ranking_outcomes WHERE observed_at<?').run(now - RETENTION_MS);
  const rows = db.prepare('SELECT id,length(payload) bytes,raw_bytes FROM recommender_ranking_snapshots ORDER BY created_at DESC,id').all() as Array<{ id: string; bytes: number; raw_bytes: number }>;
  let bytes = 0, rawBytes = 0, count = 0;
  const remove = db.prepare('DELETE FROM recommender_ranking_snapshots WHERE id=?');
  for (const row of rows) { bytes += row.bytes; rawBytes += row.raw_bytes; count++; if (bytes > MAX_STORAGE_BYTES || rawBytes > MAX_STORAGE_BYTES || count > 64) remove.run(row.id); }
}

/** Evaluator can also run against a read-only SQLite backup: it does not need stateDatabase(). */
export function rankingEvaluationDataset(db: Pick<ReturnType<typeof stateDatabase>, 'prepare'>, now: number) {
  const snapshots = (db.prepare('SELECT payload FROM recommender_ranking_snapshots WHERE expires_at>? ORDER BY created_at,id').all(now) as Array<{ payload: Uint8Array }>)
    .map(row => {
      const packed = JSON.parse(gunzipSync(row.payload, { maxOutputLength: 8 * 1048576 }).toString()) as {
        format: string; snapshot: Omit<RankingSnapshot, 'rows'> & { rows: Array<Omit<RankingSnapshot['rows'][number], 'items'> & { items: number[] }> }; items: MediaItem[];
      };
      if (packed.format !== 'ranking-snapshot-pack-v1') throw Error('Unsupported ranking snapshot storage format');
      return { ...packed.snapshot, rows: packed.snapshot.rows.map(row => ({ ...row, items: row.items.map(index => {
        if (!Number.isInteger(index) || index < 0 || !packed.items[index]) throw Error('Invalid ranking catalogue index');
        return packed.items[index];
      }) })) } as RankingSnapshot;
    });
  const outcomes = (db.prepare('SELECT profile_id,session_id,content_key,started_at,observed_at FROM recommender_ranking_outcomes WHERE observed_at>=? AND observed_at<=?').all(now - RETENTION_MS, now) as Array<{ profile_id: string; session_id: string; content_key: string; started_at: number; observed_at: number }>)
    .map(row => ({ profileId: row.profile_id, key: row.content_key, sessionId: row.session_id, startedAt: row.started_at, at: row.observed_at } satisfies RankingOutcome));
  return { snapshots, outcomes };
}

export function refreshRankingReport(now = Date.now(), force = false): RankingReport | null {
  const db = evaluationDatabase();
  const last = db.prepare('SELECT created_at FROM recommender_ranking_reports WHERE id=1').get() as { created_at: number } | undefined;
  if (!force && last && now - last.created_at < 3600000) return null;
  pruneRankingEvaluation(now);
  const dataset = rankingEvaluationDataset(db, now);
  const report = evaluateRanking(dataset.snapshots, dataset.outcomes, now);
  db.prepare('INSERT OR REPLACE INTO recommender_ranking_reports VALUES(1,?,?)').run(now, JSON.stringify(report));
  return report;
}

export function rankingReportStatus() {
  const db = stateDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='recommender_ranking_reports'").get()) return { report: null, snapshots: 0, bytes: 0, retentionDays: 7 };
  const row = db.prepare('SELECT payload FROM recommender_ranking_reports WHERE id=1').get() as { payload: string } | undefined;
  const totals = db.prepare('SELECT COUNT(*) snapshots,COALESCE(SUM(length(payload)),0) bytes FROM recommender_ranking_snapshots').get() as { snapshots: number; bytes: number };
  return { report: row ? JSON.parse(row.payload) as RankingReport : null, ...totals, retentionDays: 7 };
}

export function resetRankingEvaluation(profileId: string) {
  const db = stateDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='recommender_ranking_reports'").get()) return;
  db.prepare('DELETE FROM recommender_ranking_snapshots WHERE profile_id=?').run(profileId);
  db.prepare('DELETE FROM recommender_ranking_outcomes WHERE profile_id=?').run(profileId);
  // A report contains profile-level aggregates; invalidate it until the next worker refresh.
  db.prepare('DELETE FROM recommender_ranking_reports').run();
}
