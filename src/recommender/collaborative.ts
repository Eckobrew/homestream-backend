import type { SQLInputValue } from 'node:sqlite';
import { stateDatabase, stateWriteBatches } from '@/state/database';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { catalogAllowedForProfile, ensureRetrievalTables } from './retrieval';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const SOURCE_MULTIPLIER: Record<string, number> = {
  movielens_ease: 1.0,
  local_ease: 0.75,
};

export function ensureCollaborativeTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_cf_neighbors (
        source_key TEXT NOT NULL,
        target_key TEXT NOT NULL,
        weight REAL NOT NULL,
        source TEXT NOT NULL DEFAULT 'local_ease',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(source_key, target_key, source)
      );
      CREATE INDEX IF NOT EXISTS idx_rec_cf_source ON recommender_cf_neighbors(source_key, weight DESC);
      CREATE TABLE IF NOT EXISTS recommender_cf_meta (
        source TEXT PRIMARY KEY,
        item_count INTEGER NOT NULL DEFAULT 0,
        edge_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    ready.add(db);
  }
  return db;
}

export function saveCollaborativeNeighbors(
  source: string,
  edges: Array<{ sourceKey: string; targetKey: string; weight: number }>,
  nowMs = Date.now(),
): { items: number; edges: number } {
  const db = ensureCollaborativeTables();
  const validEdges = edges.filter(
    e => e.sourceKey && e.targetKey && e.sourceKey !== e.targetKey && Number.isFinite(e.weight) && e.weight > 0,
  );
  const uniqueSources = new Set<string>();
  for (const e of validEdges) uniqueSources.add(e.sourceKey);

  // Clear previous snapshot for this source cleanly, then insert in bounded write batches.
  db.prepare('DELETE FROM recommender_cf_neighbors WHERE source=?').run(source);
  const upsert = db.prepare(`
    INSERT INTO recommender_cf_neighbors (source_key, target_key, weight, source, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(source_key, target_key, source) DO UPDATE SET
      weight=excluded.weight, updated_at=excluded.updated_at
  `);
  const rows: SQLInputValue[][] = validEdges.map(e => [e.sourceKey, e.targetKey, e.weight, source, nowMs]);
  stateWriteBatches(db, rows, values => { upsert.run(...values); });

  db.prepare(`
    INSERT INTO recommender_cf_meta (source, item_count, edge_count, updated_at)
    VALUES (?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET
      item_count=excluded.item_count, edge_count=excluded.edge_count, updated_at=excluded.updated_at
  `).run(source, uniqueSources.size, validEdges.length, nowMs);

  return { items: uniqueSources.size, edges: validEdges.length };
}

/**
 * Builds a regularized item-to-item collaborative graph (`source = 'local_ease'`) purely from
 * local SQLite watch baskets and cached TMDB/Trakt recommendation/similarity responses.
 * Uses zero external API calls and ~0 MB constant idle RAM.
 */
export function refreshLocalCollaborativeGraph(nowMs = Date.now()): { items: number; edges: number } {
  const db = ensureCollaborativeTables();
  const baskets: string[][] = [];
  const exists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

  // 1. Multi-profile watch/rating baskets
  const byProfile = new Map<string, Set<string>>();
  const addToProfile = (profile: string, key: string) => {
    if (!profile || !key) return;
    let s = byProfile.get(profile);
    if (!s) { s = new Set(); byProfile.set(profile, s); }
    s.add(key);
  };

  if (exists('native_watch_history') && exists('native_media_items')) {
    const rows = db.prepare(`
      SELECT p.profile_id, m.id, m.type, m.tmdb_id
      FROM native_watch_history p
      JOIN native_media_items m ON m.id=COALESCE(p.series_id, p.item_id)
      WHERE p.played=1 OR p.watch_seconds>=120
    `).all() as Array<{ profile_id: string; id: string; type: 'Movie' | 'Series' | 'Episode'; tmdb_id: number | null }>;
    for (const r of rows) {
      addToProfile(r.profile_id, contentKey({ id: r.id, type: r.type, tmdbId: r.tmdb_id ?? undefined }));
    }
  }
  if (exists('recommendation_activity')) {
    const rows = db.prepare('SELECT profile_id, content_key FROM recommendation_activity WHERE watch_seconds>=120')
      .all() as Array<{ profile_id: string; content_key: string }>;
    for (const r of rows) addToProfile(r.profile_id, r.content_key);
  }
  if (exists('recommendation_feedback')) {
    const rows = db.prepare('SELECT profile_id, content_key FROM recommendation_feedback WHERE rating>0')
      .all() as Array<{ profile_id: string; content_key: string }>;
    for (const r of rows) addToProfile(r.profile_id, r.content_key);
  }
  if (exists('netflix_watch_history')) {
    const rows = db.prepare('SELECT profile_id, metadata_json FROM netflix_watch_history WHERE metadata_json IS NOT NULL')
      .all() as Array<{ profile_id: string; metadata_json: string }>;
    for (const r of rows) {
      try {
        const meta = JSON.parse(r.metadata_json) as { id?: string; type?: 'Movie' | 'Series' | 'Episode'; tmdbId?: number };
        if (meta?.id && meta?.type) {
          addToProfile(r.profile_id, contentKey({ id: meta.id, type: meta.type, tmdbId: meta.tmdbId }));
        }
      } catch { /* ignore malformed legacy rows */ }
    }
  }

  for (const items of byProfile.values()) {
    if (items.size >= 2) baskets.push([...items].slice(0, 60));
  }

  // 2. Cached TMDB & Trakt recommendation/similarity lists (item co-affinity neighborhoods)
  if (exists('provider_responses')) {
    const rows = db.prepare(`
      SELECT provider, key, value FROM provider_responses
      WHERE provider IN ('tmdb','trakt') AND expires>?
        AND (key LIKE '%recommend%' OR key LIKE '%similar%' OR key LIKE '%related%')
      LIMIT 1500
    `).all(nowMs) as Array<{ provider: string; key: string; value: string }>;
    for (const row of rows) {
      let parsed: unknown;
      try { parsed = JSON.parse(row.value); } catch { continue; }
      const basket: string[] = [];
      if (row.provider === 'tmdb' && parsed && typeof parsed === 'object') {
        const results = (parsed as { results?: Array<Record<string, unknown>> }).results;
        if (Array.isArray(results)) {
          for (const item of results.slice(0, 30)) {
            const id = Number(item?.id);
            if (!Number.isSafeInteger(id) || id <= 0) continue;
            const isTv = item.media_type === 'tv' || (!item.title && typeof item.name === 'string');
            basket.push(`${isTv ? 'Series' : 'Movie'}:${id}`);
          }
        }
      } else if (row.provider === 'trakt' && Array.isArray(parsed)) {
        for (const entry of parsed.slice(0, 30)) {
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const inner = (rec.movie || rec.show || rec) as Record<string, unknown>;
          const tmdbId = Number((inner?.ids as { tmdb?: number } | undefined)?.tmdb);
          if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) continue;
          const isTv = Boolean(rec.show) || (!rec.movie && Boolean(inner.aired_episodes));
          basket.push(`${isTv ? 'Series' : 'Movie'}:${tmdbId}`);
        }
      }
      const unique = [...new Set(basket)];
      if (unique.length >= 2) baskets.push(unique);
    }
  }

  if (!baskets.length) return { items: 0, edges: 0 };

  // Compute regularized cosine co-occurrence with shrinkage lambda = 5
  const deg = new Map<string, number>();
  const co = new Map<string, Map<string, number>>();
  const bump = (a: string, b: string) => {
    let inner = co.get(a);
    if (!inner) { inner = new Map(); co.set(a, inner); }
    inner.set(b, (inner.get(b) || 0) + 1);
  };

  for (const basket of baskets) {
    const unique = [...new Set(basket)];
    for (const k of unique) deg.set(k, (deg.get(k) || 0) + 1);
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        bump(unique[i], unique[j]);
        bump(unique[j], unique[i]);
      }
    }
  }

  const SHRINK = 5;
  const edges: Array<{ sourceKey: string; targetKey: string; weight: number }> = [];
  for (const [src, neighbors] of co.entries()) {
    const ds = deg.get(src) || 0;
    const scored: Array<{ targetKey: string; weight: number }> = [];
    for (const [tgt, count] of neighbors.entries()) {
      const dt = deg.get(tgt) || 0;
      const weight = count / Math.sqrt((ds + SHRINK) * (dt + SHRINK));
      if (weight >= 0.04) scored.push({ targetKey: tgt, weight: Number(weight.toFixed(5)) });
    }
    scored.sort((a, b) => b.weight - a.weight || a.targetKey.localeCompare(b.targetKey));
    for (const entry of scored.slice(0, 30)) {
      edges.push({ sourceKey: src, targetKey: entry.targetKey, weight: entry.weight });
    }
  }

  return saveCollaborativeNeighbors('local_ease', edges, nowMs);
}

function buildPositiveSeeds(signals: RecommendationSignals): Map<string, number> {
  const seeds = new Map<string, number>();
  for (const [idx, item] of signals.recentItems.slice(0, 60).entries()) {
    const key = contentKey(item);
    if (signals.blocked.has(key)) continue;
    const w = Math.exp(-idx / 25);
    seeds.set(key, Math.max(seeds.get(key) || 0, w));
  }
  for (const item of signals.ratedItems) {
    const key = contentKey(item);
    if (signals.blocked.has(key)) continue;
    const boost = signals.boosts.get(key) || 0;
    const w = boost >= 10 ? 2.5 : boost >= 5 ? 2.0 : 1.5;
    seeds.set(key, Math.max(seeds.get(key) || 0, w));
  }
  return seeds;
}

export function collaborativeScoresForKeys(
  signals: RecommendationSignals,
  candidateKeys: string[],
  options?: { isKids?: boolean; profileId?: string },
): Map<string, { score: number; becauseOf: string[] }> {
  const out = new Map<string, { score: number; becauseOf: string[] }>();
  if (!candidateKeys.length) return out;
  const seeds = buildPositiveSeeds(signals);
  if (!seeds.size) return out;

  const db = ensureCollaborativeTables();
  const seedKeys = [...seeds.keys()];
  const candidateSet = new Set(candidateKeys);
  const acc = new Map<string, { raw: number; contribs: Array<{ seed: string; val: number }> }>();

  for (let offset = 0; offset < seedKeys.length; offset += 200) {
    const chunk = seedKeys.slice(offset, offset + 200);
    const rows = db.prepare(`
      SELECT source_key, target_key, weight, source
      FROM recommender_cf_neighbors
      WHERE source_key IN (${chunk.map(() => '?').join(',')})
    `).all(...chunk) as Array<{ source_key: string; target_key: string; weight: number; source: string }>;

    for (const r of rows) {
      if (!candidateSet.has(r.target_key)) continue;
      if (signals.blocked.has(r.target_key)) continue;
      if (options?.isKids && !catalogAllowedForProfile(r.target_key, options.profileId)) continue;
      const seedW = seeds.get(r.source_key) || 0;
      const srcMult = SOURCE_MULTIPLIER[r.source] ?? 0.75;
      const contrib = seedW * r.weight * srcMult;
      if (contrib <= 0) continue;
      let entry = acc.get(r.target_key);
      if (!entry) { entry = { raw: 0, contribs: [] }; acc.set(r.target_key, entry); }
      entry.raw += contrib;
      entry.contribs.push({ seed: r.source_key, val: contrib });
    }
  }

  for (const [key, entry] of acc.entries()) {
    const score = 1 - Math.exp(-entry.raw / 1.5);
    entry.contribs.sort((a, b) => b.val - a.val);
    const becauseOf = [...new Set(entry.contribs.map(c => c.seed))].slice(0, 2);
    out.set(key, { score: Math.max(0, Math.min(1, score)), becauseOf });
  }
  return out;
}

export interface CollaborativeCandidate {
  contentKey: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year: number | null;
  genres: string[];
  communityRating: number | null;
  cfScore: number;
  becauseOf: string[];
  isLocal: boolean;
}

export function retrieveCollaborativeCandidates(
  signals: RecommendationSignals,
  options: { limit?: number; isKids?: boolean; profileId?: string; excludeKeys?: Set<string> } = {},
): CollaborativeCandidate[] {
  const limit = Math.max(1, Math.min(200, options.limit ?? 40));
  const seeds = buildPositiveSeeds(signals);
  if (!seeds.size) return [];

  const db = ensureCollaborativeTables();
  ensureRetrievalTables();
  const watchedSet = new Set(signals.recentItems.map(contentKey));
  const seedKeys = [...seeds.keys()];
  const acc = new Map<string, { raw: number; contribs: Array<{ seed: string; val: number }> }>();

  for (let offset = 0; offset < seedKeys.length; offset += 200) {
    const chunk = seedKeys.slice(offset, offset + 200);
    const rows = db.prepare(`
      SELECT source_key, target_key, weight, source
      FROM recommender_cf_neighbors
      WHERE source_key IN (${chunk.map(() => '?').join(',')})
      ORDER BY weight DESC
    `).all(...chunk) as Array<{ source_key: string; target_key: string; weight: number; source: string }>;

    for (const r of rows) {
      if (signals.blocked.has(r.target_key) || signals.failed.has(r.target_key)) continue;
      if (options.excludeKeys?.has(r.target_key)) continue;
      if (!options.isKids && watchedSet.has(r.target_key)) continue;
      if (options.isKids && !catalogAllowedForProfile(r.target_key, options.profileId)) continue;
      const seedW = seeds.get(r.source_key) || 0;
      const srcMult = SOURCE_MULTIPLIER[r.source] ?? 0.75;
      const contrib = seedW * r.weight * srcMult;
      if (contrib <= 0) continue;
      let entry = acc.get(r.target_key);
      if (!entry) { entry = { raw: 0, contribs: [] }; acc.set(r.target_key, entry); }
      entry.raw += contrib;
      entry.contribs.push({ seed: r.source_key, val: contrib });
    }
  }

  if (!acc.size) return [];
  const rankedKeys = [...acc.entries()]
    .map(([key, entry]) => {
      const ignored = signals.ignored.get(key) || 0;
      const fatigue = ignored > 0 ? 1 / (1 + 0.12 * ignored) : 1;
      const cfScore = (1 - Math.exp(-entry.raw / 1.5)) * fatigue;
      entry.contribs.sort((a, b) => b.val - a.val);
      return { key, cfScore, becauseOf: [...new Set(entry.contribs.map(c => c.seed))].slice(0, 2) };
    })
    .sort((a, b) => b.cfScore - a.cfScore)
    .slice(0, limit * 2);

  const lookupKeys = rankedKeys.map(r => r.key);
  const catalogByKey = new Map<string, {
    content_key: string; tmdb_id: number; media_type: string; title: string;
    year: number | null; genres_json: string; community_rating: number | null; is_local: number;
  }>();
  for (let offset = 0; offset < lookupKeys.length; offset += 200) {
    const chunk = lookupKeys.slice(offset, offset + 200);
    const rows = db.prepare(`
      SELECT content_key, tmdb_id, media_type, title, year, genres_json, community_rating, is_local
      FROM recommender_catalog
      WHERE content_key IN (${chunk.map(() => '?').join(',')})
    `).all(...chunk) as Array<{
      content_key: string; tmdb_id: number; media_type: string; title: string;
      year: number | null; genres_json: string; community_rating: number | null; is_local: number;
    }>;
    for (const r of rows) catalogByKey.set(r.content_key, r);
  }

  const out: CollaborativeCandidate[] = [];
  for (const item of rankedKeys) {
    const cat = catalogByKey.get(item.key);
    if (!cat) continue;
    let genres: string[] = [];
    try { genres = JSON.parse(cat.genres_json || '[]') as string[]; } catch {}
    out.push({
      contentKey: cat.content_key,
      tmdbId: cat.tmdb_id,
      mediaType: cat.media_type === 'tv' ? 'tv' : 'movie',
      title: cat.title,
      year: cat.year,
      genres,
      communityRating: cat.community_rating,
      cfScore: item.cfScore,
      becauseOf: item.becauseOf,
      isLocal: Boolean(cat.is_local),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function collaborativeStats(): {
  totalEdges: number;
  movielensEdges: number;
  localEdges: number;
  uniqueItems: number;
  updatedAt: number | null;
} {
  const db = ensureCollaborativeTables();
  const meta = db.prepare('SELECT source, item_count, edge_count, updated_at FROM recommender_cf_meta').all() as Array<{
    source: string; item_count: number; edge_count: number; updated_at: number;
  }>;
  let movielensEdges = 0;
  let localEdges = 0;
  let totalEdges = 0;
  let updatedAt: number | null = null;
  for (const m of meta) {
    totalEdges += m.edge_count;
    if (m.source === 'movielens_ease') movielensEdges += m.edge_count;
    else if (m.source === 'local_ease') localEdges += m.edge_count;
    if (updatedAt === null || m.updated_at > updatedAt) updatedAt = m.updated_at;
  }
  const uniqueItems = Number(
    (db.prepare('SELECT COUNT(DISTINCT source_key) n FROM recommender_cf_neighbors').get() as { n: number } | undefined)?.n || 0,
  );
  return { totalEdges, movielensEdges, localEdges, uniqueItems, updatedAt };
}
