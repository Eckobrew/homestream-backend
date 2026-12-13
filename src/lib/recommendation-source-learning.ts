import { stateDatabase } from '@/state/database';
import type { MediaRowSection } from '@/types';
import { candidateKey, type SuggestionSource } from './recommendation-fusion';
const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (!initialized.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS recommendation_candidates (
      profile_id TEXT NOT NULL, row_id TEXT NOT NULL, content_key TEXT NOT NULL, sources_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,row_id,content_key));
      CREATE TABLE IF NOT EXISTS recommendation_source_outcomes (
      profile_id TEXT NOT NULL, recommendation_id TEXT NOT NULL, content_key TEXT NOT NULL, row_id TEXT NOT NULL, source TEXT NOT NULL,
      exposed INTEGER NOT NULL DEFAULT 0, attempted INTEGER NOT NULL DEFAULT 0, started INTEGER NOT NULL DEFAULT 0,
      watch_seconds REAL NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,recommendation_id,source));
      CREATE INDEX IF NOT EXISTS recommendation_source_updated ON recommendation_source_outcomes(updated_at);`);
    initialized.add(db);
  }
  return db;
}
export function rememberCandidateSources(profile: string, rows: MediaRowSection[], sources: Map<string, SuggestionSource[]>) {
  const db = database(), now = Date.now();
  db.prepare('DELETE FROM recommendation_candidates WHERE created_at<?').run(now - 86400000);
  db.prepare('DELETE FROM recommendation_source_outcomes WHERE updated_at<?').run(now - 90 * 86400000);
  const insert = db.prepare(`INSERT INTO recommendation_candidates VALUES(?,?,?,?,?) ON CONFLICT(profile_id,row_id,content_key)
    DO UPDATE SET sources_json=excluded.sources_json,created_at=excluded.created_at`);
  db.exec('SAVEPOINT candidate_sources');
  try {
    for (const row of rows) for (const item of row.items) {
      const key = candidateKey(item), evidence = sources.get(key);
      if (evidence?.length) insert.run(profile, row.id, key, JSON.stringify(evidence), now);
    }
    db.exec('RELEASE candidate_sources');
  } catch (error) { db.exec('ROLLBACK TO candidate_sources; RELEASE candidate_sources'); throw error; }
}
export function recordSourceOutcome(profile: string, key: string, origin: { id: string; rowId: string }, event: string, seconds: number) {
  const db = database();
  const candidate = db.prepare('SELECT sources_json FROM recommendation_candidates WHERE profile_id=? AND row_id=? AND content_key=? AND created_at>?')
    .get(profile, origin.rowId, key, Date.now() - 86400000) as {sources_json:string} | undefined;
  const existing = db.prepare('SELECT 1 FROM recommendation_source_outcomes WHERE profile_id=? AND recommendation_id=? LIMIT 1').get(profile, origin.id);
  if (candidate && !existing) for (const source of JSON.parse(candidate.sources_json) as string[]) {
    db.prepare(`INSERT OR IGNORE INTO recommendation_source_outcomes(profile_id,recommendation_id,content_key,row_id,source,updated_at) VALUES(?,?,?,?,?,?)`)
      .run(profile, origin.id, key, origin.rowId, source, Date.now());
  }
  // Attribution uses the first observed source set, even when the feed refreshes later.
  const field = { impression: 'exposed', attempt: 'attempted', play: 'started', failure: 'failed', watch: 'watch_seconds' }[event];
  if (field) db.prepare(`UPDATE recommendation_source_outcomes SET ${field}=${event === 'watch' ? 'watch_seconds+?' : 'MAX(' + field + ',?)'},updated_at=?
    WHERE profile_id=? AND recommendation_id=? AND content_key=? AND row_id=?`)
    .run(event === 'watch' ? Math.max(0, Math.min(120, seconds)) : 1, Date.now(), profile, origin.id, key, origin.rowId);
}
export function sourceReport(profile?: string) {
  return database().prepare(`SELECT source,SUM(exposed) AS exposures,SUM(CASE WHEN exposed=1 THEN started ELSE 0 END) AS starts,
    SUM(CASE WHEN exposed=1 AND started=1 AND watch_seconds>=120 THEN 1 ELSE 0 END) AS sustained,
    SUM(attempted) AS attempts,SUM(CASE WHEN attempted=1 THEN started ELSE 0 END) AS successful_attempts,
    SUM(failed) AS failures FROM recommendation_source_outcomes WHERE updated_at>=? ${profile === undefined ? '' : 'AND profile_id=?'} GROUP BY source`)
    .all(Date.now() - 30 * 86400000, ...(profile === undefined ? [] : [profile])) as Array<{source:SuggestionSource;exposures:number;starts:number;sustained:number;attempts:number;successful_attempts:number;failures:number}>;
}
export function sourceWeights(profile: string): Partial<Record<SuggestionSource, number>> {
  // Small, smoothed adjustments only. Observational outcomes do not establish causality.
  return Object.fromEntries(sourceReport(profile).map(row => [row.source, row.exposures < 30 ? 1 :
    Math.max(0.8, Math.min(1.2, 1 + ((row.sustained + 5) / (row.exposures + 25) - 0.2) * 0.5))]));
}
export function resetSourceLearning(profile: string) {
  const db = database();
  for (const table of ['recommendation_candidates', 'recommendation_source_outcomes']) db.prepare(`DELETE FROM ${table} WHERE profile_id=?`).run(profile);
}
