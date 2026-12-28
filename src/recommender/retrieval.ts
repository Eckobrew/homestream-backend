import { createHash } from 'node:crypto';
import { semanticText } from '@/lib/recommendation-semantic';
import { SEMANTIC_ENCODER_VERSION } from '@/lib/semantic-model';
import { cachedCatalogCertification, ratingAllowed, nativeCertification } from '@/lib/parental-ratings';
import { isKids } from '@/lib/parental-store';
import { readState } from '@/state/database';
import type { UserProfile } from '@/types';
import { stateDatabase, stateWriteBatches } from '@/state/database';
import type { SQLInputValue } from 'node:sqlite';
import type { MediaItem } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { cosine, tasteGroups } from '@/lib/recommendation-semantic';
import { EMB_IN_DIM, type RetrievalSnapshot, type RetrievedCandidate, type WideDeepFMWeights } from './types';
import { projectEmbedding } from './model-v2';
import { getKidsWarnedKeys } from './llm-critic';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();

export function ensureRetrievalTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_catalog (
        content_key TEXT PRIMARY KEY,
        tmdb_id INTEGER NOT NULL,
        media_type TEXT NOT NULL,
        title TEXT NOT NULL,
        year INTEGER,
        genres_json TEXT NOT NULL DEFAULT '[]',
        overview TEXT NOT NULL DEFAULT '',
        community_rating REAL,
        runtime_minutes INTEGER,
        original_language TEXT,
        poster_url TEXT,
        backdrop_url TEXT,
        is_local INTEGER NOT NULL DEFAULT 0,
        is_kids_safe INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rec_catalog_type ON recommender_catalog(media_type, updated_at DESC);
      CREATE TABLE IF NOT EXISTS recommender_retrieval_shadow (
        profile_id TEXT PRIMARY KEY,
        catalog_size INTEGER NOT NULL,
        embedded_count INTEGER NOT NULL,
        retrieved_count INTEGER NOT NULL,
        overlap_with_external INTEGER NOT NULL,
        novel_discoveries INTEGER NOT NULL,
        avg_topk_similarity REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const columns=db.prepare('PRAGMA table_info(recommender_catalog)').all() as Array<{name:string}>;
    if(!columns.some(c=>c.name==='keywords_json')) db.exec("ALTER TABLE recommender_catalog ADD COLUMN keywords_json TEXT NOT NULL DEFAULT '[]'");
    if(!columns.some(c=>c.name==='embedding_hash')) db.exec('ALTER TABLE recommender_catalog ADD COLUMN embedding_hash TEXT');
    ready.add(db);
  }
  return db;
}

/** Unknown/expired certification fails closed. Reuses the normal parental rating policy. */
export function catalogAllowedForProfile(key: string, profileId?: string): boolean {
  const profile = readState<UserProfile[]>('profiles', []).find(p => p.id === profileId || p.historyUserId === profileId);
  if (!profile || !isKids(profile)) return false;
  const match = /^(Movie|Series):(\d+)$/.exec(key);
  if (!match) return false;
  return ratingAllowed(cachedCatalogCertification(Number(match[2]), match[1] === 'Movie' ? 'movie' : 'tv'), profile.kidsRating);
}

/** Index seen MediaItems into the persistent local catalogue so standalone retrieval grows organically. */
export function indexCatalogItems(items: MediaItem[], nowMs = Date.now()): number {
  if (!items.length) return 0;
  const db = ensureRetrievalTables();
  const upsert = db.prepare(`
    INSERT INTO recommender_catalog (
      content_key, tmdb_id, media_type, title, year, genres_json, overview,
      community_rating, runtime_minutes, original_language, poster_url, backdrop_url,
      is_local, is_kids_safe, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(content_key) DO UPDATE SET
      title=excluded.title,
      year=COALESCE(excluded.year, recommender_catalog.year),
      genres_json=CASE WHEN length(excluded.genres_json) > 2 THEN excluded.genres_json ELSE recommender_catalog.genres_json END,
      overview=CASE WHEN length(excluded.overview) > length(recommender_catalog.overview) THEN excluded.overview ELSE recommender_catalog.overview END,
      community_rating=COALESCE(excluded.community_rating, recommender_catalog.community_rating),
      runtime_minutes=COALESCE(excluded.runtime_minutes, recommender_catalog.runtime_minutes),
      original_language=COALESCE(excluded.original_language, recommender_catalog.original_language),
      poster_url=COALESCE(excluded.poster_url, recommender_catalog.poster_url),
      backdrop_url=COALESCE(excluded.backdrop_url, recommender_catalog.backdrop_url),
      is_local=MAX(recommender_catalog.is_local, excluded.is_local),
      is_kids_safe=excluded.is_kids_safe,
      updated_at=excluded.updated_at
  `);

  // Native certification performs catalogue/schema lookups. Do it before owning
  // the writer, rather than repeating those reads inside a feed-wide transaction.
  const prepared = items.filter(item => item.tmdbId && Number.isSafeInteger(item.tmdbId)).map(item => {
    const key = contentKey(item);
    const type = item.type === 'Series' ? 'tv' : 'movie';
    const rating = item.source === 'native' || item.id.startsWith('nat-') ? nativeCertification(item.id) : null;
    const classification = cachedCatalogCertification(item.tmdbId!, type);
    const values: SQLInputValue[] = [
      key,
      item.tmdbId!,
      type,
      item.title,
      item.year ?? null,
      JSON.stringify(item.genres || []),
      (item.overview || '').slice(0, 4000),
      item.communityRating ?? null,
      item.durationMinutes ?? null,
      item.originalLanguage ?? null,
      item.posterUrl || null,
      item.backdropUrl || null,
      item.source === 'native' ? 1 : 0,
      ratingAllowed(rating || classification, 'PG') ? 1 : 0,
      nowMs,
    ];
    return { item, key, type, rating, values };
  });
  if (!prepared.length) return 0;
  const readStored = db.prepare('SELECT overview,genres_json,keywords_json FROM recommender_catalog WHERE content_key=?');
  const updateHash = db.prepare('UPDATE recommender_catalog SET keywords_json=?,embedding_hash=? WHERE content_key=?');
  const certification = db.prepare(`INSERT INTO parental_certifications VALUES(?,?,?) ON CONFLICT(content_key)
    DO UPDATE SET rating=excluded.rating, expires=excluded.expires`);
  stateWriteBatches(db, prepared, ({item, key, type, rating, values}) => {
    if (rating) certification.run(`${type}:${item.tmdbId}`, rating, nowMs + 86400000);
    upsert.run(...values);
    const stored=readStored.get(key) as {overview:string;genres_json:string;keywords_json:string};
    const keywords=item.keywords?.length?item.keywords:JSON.parse(stored.keywords_json);
    const text=semanticText({...item,overview:stored.overview,genres:JSON.parse(stored.genres_json),keywords});
    updateHash.run(JSON.stringify(keywords),text?createHash('sha256').update(text).digest('hex'):null,key);
  });
  return prepared.length;
}

export function loadLatestEmbeddings(keys?: string[]): Map<string, number[]> {
  const db=ensureRetrievalTables();
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_embeddings'").get()) return new Map();
  const result=new Map<string,number[]>();
  const chunks=keys?Array.from({length:Math.ceil(keys.length/200)},(_,i)=>keys.slice(i*200,i*200+200)):[undefined];
  for(const chunk of chunks){
    const rows=db.prepare(`SELECT e.content_key,e.vector FROM recommendation_embeddings e JOIN recommender_catalog c USING(content_key)
      WHERE e.model=? AND e.expires>? AND c.embedding_hash=e.text_hash
      ${chunk?`AND e.content_key IN (${chunk.map(()=>'?').join(',')})`:''} ORDER BY e.content_key LIMIT 10000`)
      .all(SEMANTIC_ENCODER_VERSION,Date.now(),...(chunk||[])) as Array<{content_key:string;vector:string}>;
    for(const row of rows){try{const vec=JSON.parse(row.vector);if(Array.isArray(vec)&&vec.length===EMB_IN_DIM&&vec.every(v=>typeof v==='number'&&Number.isFinite(v))) result.set(row.content_key,vec);}catch{/* corrupted vectors are ignored */}}
  }
  return result;
}

export function buildUserTasteVectors(
  signals: RecommendationSignals,
  embeddings: Map<string, number[]>,
): { centroid: number[] | null; clusters: number[][] } {
  const vectors: number[][] = [];
  const weights: number[] = [];
  const seenKeys = new Set<string>();
  const recentEmb: Array<{ vec: number[]; w: number }> = [];

  for (const [idx, item] of signals.recentItems.slice(0, 80).entries()) {
    const key = contentKey(item);
    if (seenKeys.has(key) || signals.blocked.has(key)) continue;
    const vec = embeddings.get(key);
    if (!vec) continue;
    seenKeys.add(key);
    // Dual-timescale recency: short-term mood (tau=8) + long-term taste (tau=35).
    const timeW = 0.55 * Math.exp(-idx / 8) + 0.45 * Math.exp(-idx / 35);
    const boost = signals.boosts.get(key) || 0;
    const boostMult = boost >= 5 ? Math.min(3.5, 1.4 + boost * 0.2) : Math.max(0.4, 1 + Math.min(4, boost) * 0.25);
    const w = timeW * boostMult;
    vectors.push(vec);
    weights.push(w);
    if (idx < 5) recentEmb.push({ vec, w: Math.exp(-idx / 3) });
  }

  for (const item of signals.ratedItems) {
    const key = contentKey(item);
    if (seenKeys.has(key) || signals.blocked.has(key)) continue;
    const vec = embeddings.get(key);
    if (!vec) continue;
    seenKeys.add(key);
    const timeW = 0.85;
    const boost = signals.boosts.get(key) || 0;
    const boostMult = boost >= 5 ? Math.min(3.5, 1.4 + boost * 0.2) : Math.max(0.4, 1 + Math.min(4, boost) * 0.25);
    vectors.push(vec);
    weights.push(timeW * boostMult);
  }

  if (!vectors.length) return { centroid: null, clusters: [] };

  const clusters = tasteGroups(vectors, weights, 4);

  // Short-term session mood cluster if >=2 of the 5 most recent items have embeddings and diverge from long-term clusters.
  if (recentEmb.length >= 2) {
    const sessionVec = new Array<number>(EMB_IN_DIM).fill(0);
    let sw = 0;
    for (const r of recentEmb) {
      sw += r.w;
      for (let d = 0; d < EMB_IN_DIM; d++) sessionVec[d] += r.vec[d] * r.w;
    }
    let sNormSq = 0;
    for (let d = 0; d < EMB_IN_DIM; d++) {
      sessionVec[d] /= Math.max(sw, 1e-8);
      sNormSq += sessionVec[d] * sessionVec[d];
    }
    const sInv = 1 / Math.sqrt(sNormSq + 1e-12);
    for (let d = 0; d < EMB_IN_DIM; d++) sessionVec[d] *= sInv;
    if (clusters.every(c => cosine(sessionVec, c) < 0.92)) {
      clusters.push(sessionVec);
    }
  }

  const centroid = new Array<number>(EMB_IN_DIM).fill(0);
  let totalW = 0;
  for (let i = 0; i < vectors.length; i++) {
    const w = weights[i];
    totalW += w;
    for (let d = 0; d < EMB_IN_DIM; d++) centroid[d] += vectors[i][d] * w;
  }
  let normSq = 0;
  for (let d = 0; d < EMB_IN_DIM; d++) {
    centroid[d] /= Math.max(totalW, 1e-8);
    normSq += centroid[d] * centroid[d];
  }
  const inv = 1 / Math.sqrt(normSq + 1e-12);
  for (let d = 0; d < EMB_IN_DIM; d++) centroid[d] *= inv;

  return { centroid, clusters };
}

/**
 * Standalone Two-Tower local retrieval: retrieves top-K titles directly from
 * `recommender_catalog` + MiniLM embeddings + learned 384->32 user/item projection
 * WITHOUT making any TMDB or Trakt API calls.
 */
export function retrieveTopKLocal(
  signals: RecommendationSignals,
  weights: WideDeepFMWeights,
  options: {
    limit?: number;
    isKids?: boolean;
    profileId?: string;
    excludeKeys?: Set<string>;
    towerBlend?: number;
    embeddings?: Map<string, number[]>;
  } = {},
): { candidates: RetrievedCandidate[]; catalogSize: number; embeddedCount: number } {
  const db = ensureRetrievalTables();
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const towerBlend = options.towerBlend ?? 0.45;
  const embeddings = options.embeddings ?? loadLatestEmbeddings();
  const { centroid, clusters } = buildUserTasteVectors(signals, embeddings);

  const catalogRows = db.prepare(`
    SELECT content_key, tmdb_id, media_type, title, year, genres_json, community_rating, is_local, is_kids_safe
    FROM recommender_catalog
    
  `).all() as Array<{
    content_key: string; tmdb_id: number; media_type: string; title: string;
    year: number | null; genres_json: string; community_rating: number | null;
    is_local: number; is_kids_safe: number;
  }>;

  const catalogSize = catalogRows.length;
  let embeddedCount = 0;
  if (!centroid || !clusters.length) {
    for (const r of catalogRows) if (embeddings.has(r.content_key)) embeddedCount++;
    return { candidates: [], catalogSize, embeddedCount };
  }

  const watchedSet = new Set(signals.recentItems.map(contentKey));
  const kidsWarned = options.isKids ? (() => { try { return getKidsWarnedKeys(); } catch { return new Set<string>(); } })() : new Set<string>();
  const projectedClusters = clusters.map(c => projectEmbedding(weights, c));
  const scored: Array<{ candidate: RetrievedCandidate; clusterIdx: number }> = [];

  for (const row of catalogRows) {
    if (options.isKids && (!catalogAllowedForProfile(row.content_key, options.profileId) || kidsWarned.has(row.content_key))) continue;
    const emb = embeddings.get(row.content_key);
    if (!emb) continue;
    embeddedCount++;

    if (signals.blocked.has(row.content_key) || signals.failed.has(row.content_key)) continue;
    if (options.excludeKeys?.has(row.content_key)) continue;
    if (!options.isKids && watchedSet.has(row.content_key)) continue;

    let maxRawSim = -1;
    let bestRawIdx = 0;
    for (let ci = 0; ci < clusters.length; ci++) {
      const s = cosine(emb, clusters[ci]);
      if (s > maxRawSim) {
        maxRawSim = s;
        bestRawIdx = ci;
      }
    }

    const itemProj = projectEmbedding(weights, emb);
    let maxTowerSim = -1;
    let bestTowerIdx = bestRawIdx;
    for (let ci = 0; ci < projectedClusters.length; ci++) {
      const pc = projectedClusters[ci];
      let dot = 0;
      for (let d = 0; d < pc.length; d++) dot += itemProj[d] * pc[d];
      if (dot > maxTowerSim) {
        maxTowerSim = dot;
        bestTowerIdx = ci;
      }
    }

    const combined = (1 - towerBlend) * maxRawSim + towerBlend * maxTowerSim;
    const ratingBonus = row.community_rating
      ? Math.max(-0.12, Math.min(0.08, ((row.community_rating - 6.5) / 3.5) * 0.12))
      : 0;
    const ignored = signals.ignored.get(row.content_key) || 0;
    const fatigue = ignored > 0 ? 1 / (1 + 0.12 * ignored) : 1;
    const finalScore = (combined + ratingBonus) * fatigue;

    let genres: string[] = [];
    try { genres = JSON.parse(row.genres_json) as string[]; } catch {}

    scored.push({
      clusterIdx: bestTowerIdx,
      candidate: {
        contentKey: row.content_key,
        tmdbId: row.tmdb_id,
        mediaType: row.media_type === 'tv' ? 'tv' : 'movie',
        title: row.title,
        year: row.year,
        genres,
        communityRating: row.community_rating,
        similarity: Math.max(0, maxRawSim),
        towerScore: finalScore,
        isLocal: Boolean(row.is_local),
      },
    });
  }

  scored.sort((a, b) => b.candidate.towerScore - a.candidate.towerScore);

  if (clusters.length > 1 && scored.length > limit) {
    const cap = Math.max(2, Math.ceil(limit * 0.6));
    const perCluster = new Map<number, number>();
    const chosen: RetrievedCandidate[] = [];
    const deferred: RetrievedCandidate[] = [];
    for (const entry of scored) {
      if (chosen.length >= limit) break;
      const count = perCluster.get(entry.clusterIdx) || 0;
      if (entry.candidate.similarity >= 0.15 && count < cap) {
        perCluster.set(entry.clusterIdx, count + 1);
        chosen.push(entry.candidate);
      } else {
        deferred.push(entry.candidate);
      }
    }
    for (const cand of deferred) {
      if (chosen.length >= limit) break;
      chosen.push(cand);
    }
    chosen.sort((a, b) => b.towerScore - a.towerScore);
    return { candidates: chosen, catalogSize, embeddedCount };
  }

  return { candidates: scored.slice(0, limit).map(s => s.candidate), catalogSize, embeddedCount };
}

export function recordRetrievalShadow(
  profileId: string,
  externalKeys: Set<string>,
  result: { candidates: RetrievedCandidate[]; catalogSize: number; embeddedCount: number },
  nowMs = Date.now(),
): RetrievalSnapshot {
  const db = ensureRetrievalTables();
  let overlap = 0;
  let novel = 0;
  let simSum = 0;
  for (const c of result.candidates) {
    simSum += c.similarity;
    if (externalKeys.has(c.contentKey)) overlap++;
    else novel++;
  }
  const avgSim = result.candidates.length ? simSum / result.candidates.length : 0;
  db.prepare(`
    INSERT INTO recommender_retrieval_shadow VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_id) DO UPDATE SET
      catalog_size=excluded.catalog_size,
      embedded_count=excluded.embedded_count,
      retrieved_count=excluded.retrieved_count,
      overlap_with_external=excluded.overlap_with_external,
      novel_discoveries=excluded.novel_discoveries,
      avg_topk_similarity=excluded.avg_topk_similarity,
      updated_at=excluded.updated_at
  `).run(
    profileId, result.catalogSize, result.embeddedCount, result.candidates.length,
    overlap, novel, avgSim, nowMs,
  );
  return {
    profileId,
    catalogSize: result.catalogSize,
    embeddedCount: result.embeddedCount,
    retrievedCount: result.candidates.length,
    overlapWithExternal: overlap,
    novelDiscoveries: novel,
    avgTopKSimilarity: avgSim,
    updatedAt: nowMs,
  };
}

export function getRetrievalSnapshots(): RetrievalSnapshot[] {
  const db = ensureRetrievalTables();
  const rows = db.prepare('SELECT * FROM recommender_retrieval_shadow ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map(r => ({
    profileId: String(r.profile_id),
    catalogSize: Number(r.catalog_size || 0),
    embeddedCount: Number(r.embedded_count || 0),
    retrievedCount: Number(r.retrieved_count || 0),
    overlapWithExternal: Number(r.overlap_with_external || 0),
    novelDiscoveries: Number(r.novel_discoveries || 0),
    avgTopKSimilarity: Number(r.avg_topk_similarity || 0),
    updatedAt: Number(r.updated_at || 0),
  }));
}

const TMDB_GENRE_NAMES: Record<number, string> = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
  27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction',
  10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western',
  10759: 'Action & Adventure', 10762: 'Kids', 10763: 'News', 10764: 'Reality',
  10765: 'Sci-Fi & Fantasy', 10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics',
};

/**
 * Harvests cached TMDB, Trakt, and local library titles already stored in SQLite
 * (`provider_responses` + `native_media_items`) into `recommender_catalog` with zero external API calls.
 * Also returns a provider-agreement map (`contentKey -> Set<provider>`) so warm-start training can use
 * real multi-source fusion counts alongside MDBList critics, Wikidata awards, and MiniLM embeddings.
 */
export function harvestCachedCatalogFromProviders(nowMs = Date.now()): {
  harvested: number;
  providerSources: Map<string, Set<string>>;
} {
  const db = ensureRetrievalTables();
  const providerSources = new Map<string, Set<string>>();
  const byKey = new Map<string, MediaItem>();

  const recordSource = (key: string, provider: string) => {
    let set = providerSources.get(key);
    if (!set) { set = new Set(); providerSources.set(key, set); }
    set.add(provider);
  };

  const addItem = (item: MediaItem, provider: string) => {
    if (!item.tmdbId || !Number.isSafeInteger(item.tmdbId) || item.tmdbId <= 0 || !item.title) return;
    const key = contentKey(item);
    recordSource(key, provider);
    const prev = byKey.get(key);
    if (!prev || (item.overview.length > prev.overview.length) || (item.genres.length > prev.genres.length)) {
      byKey.set(key, prev ? {
        ...prev,
        ...item,
        genres: item.genres.length >= prev.genres.length ? item.genres : prev.genres,
        overview: item.overview.length >= prev.overview.length ? item.overview : prev.overview,
        communityRating: item.communityRating ?? prev.communityRating,
        source: prev.source === 'native' || item.source === 'native' ? 'native' : item.source,
      } : item);
    }
  };

  // 1. Local native library items
  const hasNative = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_media_items'").get());
  if (hasNative) {
    const rows = db.prepare(
      'SELECT id, type, title, overview, year, community_rating, genres_json, tmdb_id FROM native_media_items WHERE tmdb_id IS NOT NULL',
    ).all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      let genres: string[] = [];
      try { genres = JSON.parse(String(r.genres_json || '[]')); } catch {}
      addItem({
        id: String(r.id),
        tmdbId: Number(r.tmdb_id),
        type: String(r.type).toLowerCase() === 'series' ? 'Series' : 'Movie',
        title: String(r.title || ''),
        year: r.year ? Number(r.year) : undefined,
        genres,
        overview: String(r.overview || ''),
        communityRating: r.community_rating ? Number(r.community_rating) : undefined,
        posterUrl: '',
        backdropUrl: '',
        source: 'native',
        status: 'available',
      }, 'library');
    }
  }

  // 2. Cached TMDB & Trakt responses in `provider_responses`
  const hasCache = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_responses'").get());
  if (hasCache) {
    const parseTmdbObj = (obj: Record<string, unknown>) => {
      const id = Number(obj.id);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      const isTv = obj.media_type === 'tv' || (!obj.title && typeof obj.name === 'string');
      const title = String(obj.title || obj.name || '').trim();
      if (!title) return;
      const dateStr = String(obj.release_date || obj.first_air_date || '');
      const year = dateStr.length >= 4 ? Number(dateStr.slice(0, 4)) : undefined;
      let genres: string[] = [];
      if (Array.isArray(obj.genres)) {
        genres = obj.genres.map(g => (typeof g === 'string' ? g : String((g as { name?: string })?.name || ''))).filter(Boolean);
      } else if (Array.isArray(obj.genre_ids)) {
        genres = obj.genre_ids.map(gid => TMDB_GENRE_NAMES[Number(gid)] || '').filter(Boolean);
      }
      const runtime = Number(obj.runtime || (Array.isArray(obj.episode_run_time) ? obj.episode_run_time[0] : 0) || 0) || undefined;
      addItem({
        id: `tmdb-${isTv ? 'tv' : 'movie'}-${id}`,
        tmdbId: id,
        type: isTv ? 'Series' : 'Movie',
        title,
        year: year && year > 1880 ? year : undefined,
        genres,
        overview: String(obj.overview || ''),
        communityRating: Number(obj.vote_average) > 0 ? Number(obj.vote_average) : undefined,
        durationMinutes: runtime,
        originalLanguage: typeof obj.original_language === 'string' ? obj.original_language : undefined,
        posterUrl: '',
        backdropUrl: '',
        source: 'tmdb',
        status: 'not_requested',
      }, 'tmdb');
    };

    const cachedRows = db.prepare(
      "SELECT provider, value FROM provider_responses WHERE provider IN ('tmdb','trakt') AND expires>? ORDER BY key LIMIT 2500",
    ).all(nowMs) as Array<{ provider: string; value: string }>;

    for (const row of cachedRows) {
      let parsed: unknown;
      try { parsed = JSON.parse(row.value); } catch { continue; }
      if (!parsed || typeof parsed !== 'object') continue;

      if (row.provider === 'tmdb') {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.results)) {
          for (const item of obj.results) {
            if (item && typeof item === 'object') parseTmdbObj(item as Record<string, unknown>);
          }
        } else if (obj.id && (obj.title || obj.name)) {
          parseTmdbObj(obj);
        }
      } else if (row.provider === 'trakt' && Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const inner = (rec.movie || rec.show || rec) as Record<string, unknown>;
          const ids = inner?.ids as { tmdb?: number } | undefined;
          const tmdbId = Number(ids?.tmdb);
          if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) continue;
          const isTv = Boolean(rec.show) || (!rec.movie && Boolean(inner.aired_episodes));
          const title = String(inner.title || '').trim();
          if (!title) continue;
          addItem({
            id: `tmdb-${isTv ? 'tv' : 'movie'}-${tmdbId}`,
            tmdbId,
            type: isTv ? 'Series' : 'Movie',
            title,
            year: Number(inner.year) > 1880 ? Number(inner.year) : undefined,
            genres: Array.isArray(inner.genres) ? inner.genres.map(String) : [],
            overview: String(inner.overview || ''),
            communityRating: Number(inner.rating) > 0 ? Number(inner.rating) : undefined,
            posterUrl: '',
            backdropUrl: '',
            source: 'tmdb',
            status: 'not_requested',
          }, 'trakt');
        }
      }
    }
  }

  // 3. Record MDBList & Wikidata cached evidence presence as additional sources
  const hasEvidence = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_evidence'").get());
  if (hasEvidence) {
    const evRows = db.prepare('SELECT content_key, source FROM recommendation_evidence WHERE expires>?').all(nowMs) as Array<{ content_key: string; source: string }>;
    for (const r of evRows) recordSource(r.content_key, r.source);
  }

  const harvested = indexCatalogItems([...byKey.values()], nowMs);
  return { harvested, providerSources };
}
