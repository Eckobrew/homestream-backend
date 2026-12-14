import { historicalTitles } from './training-data';
import { stateDatabase } from '@/state/database';
import type { MediaItem } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { cosine, tasteGroups } from '@/lib/recommendation-semantic';
import { EMB_IN_DIM } from './types';
import { catalogAllowedForProfile, ensureRetrievalTables, loadLatestEmbeddings } from './retrieval';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'for', 'from',
  'had', 'has', 'have', 'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'in', 'into',
  'is', 'it', 'its', 'just', 'more', 'most', 'must', 'not', 'now', 'of', 'off', 'on',
  'one', 'only', 'or', 'other', 'our', 'out', 'over', 'own', 'she', 'should', 'so', 'some',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those',
  'through', 'to', 'too', 'two', 'under', 'up', 'very', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
  'about', 'after', 'all', 'also', 'back', 'before', 'between', 'both', 'can', 'could',
  'does', 'doing', 'done', 'down', 'during', 'each', 'even', 'every', 'few', 'first',
  'get', 'gets', 'getting', 'go', 'goes', 'going', 'life', 'lives', 'make', 'makes',
  'man', 'men', 'new', 'old', 'people', 'series', 'show', 'story', 'take', 'takes',
  'time', 'way', 'woman', 'women', 'world', 'year', 'years', 'young', 'film', 'movie',
]);

function stemToken(token: string): string {
  if (token.length < 5) return token;
  if (token.endsWith('ies') && token.length >= 6) return `${token.slice(0, -3)}y`;
  if (token.endsWith('tion') && token.length >= 7) return token.slice(0, -4);
  if (token.endsWith('ment') && token.length >= 7) return token.slice(0, -4);
  if (token.endsWith('ing') && token.length >= 6) return token.slice(0, -3);
  if (token.endsWith('ed') && token.length >= 5) return token.slice(0, -2);
  if (token.endsWith('ly') && token.length >= 6) return token.slice(0, -2);
  if (token.endsWith('es') && token.length >= 5) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length >= 5) return token.slice(0, -1);
  return token;
}

function fnv1a(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Zero-storage, zero-dependency built-in text encoder using signed feature hashing
 * (word unigrams + bigrams + character 4-grams + genre/keyword anchors) into a normalized 384-D vector.
 * Computed on-the-fly in <0.05 ms/title without duplicating MiniLM embeddings on disk.
 */
export function encodeTextBuiltIn384(input: {
  title?: string;
  overview?: string;
  genres?: string[];
  keywords?: string[];
}): number[] {
  const vec = new Float32Array(EMB_IN_DIM);
  const addFeature = (feat: string, weight: number) => {
    const h1 = fnv1a(feat, 2166136261);
    const h2 = fnv1a(feat, 0x9e3779b9);
    const bucket = h1 % EMB_IN_DIM;
    const sign = (h2 >>> 31) === 0 ? 1 : -1;
    vec[bucket] += sign * weight;
  };

  // 1. Genre & keyword anchors
  for (const g of input.genres || []) {
    const clean = g.toLowerCase().trim();
    if (clean) addFeature(`g:${clean}`, 1.6);
  }
  for (const k of input.keywords || []) {
    const clean = k.toLowerCase().trim();
    if (clean) addFeature(`k:${clean}`, 1.35);
  }

  // 2. Plot + title tokenization with lightweight stemming & sublinear TF
  const rawText = `${input.title || ''} ${input.overview || ''}`.toLowerCase();
  const rawTokens = rawText.match(/[a-z0-9]{3,}/g) || [];
  const tokens: string[] = [];
  const counts = new Map<string, number>();

  for (const tok of rawTokens) {
    if (STOPWORDS.has(tok)) continue;
    const stem = stemToken(tok);
    if (stem.length < 3) continue;
    tokens.push(stem);
    counts.set(stem, (counts.get(stem) || 0) + 1);
  }

  // Unigrams + character 4-grams
  for (const [stem, tf] of counts.entries()) {
    const w = 1 + Math.log(tf);
    addFeature(`u:${stem}`, w);
    if (stem.length >= 6) {
      for (let i = 0; i <= stem.length - 4; i++) {
        addFeature(`c:${stem.slice(i, i + 4)}`, 0.3 * w);
      }
    }
  }

  // Word bigrams (captures multi-word concepts like "serial killer", "time travel", "cold war")
  for (let i = 0; i < tokens.length - 1; i++) {
    addFeature(`b:${tokens[i]}_${tokens[i + 1]}`, 1.25);
  }

  let normSq = 0;
  for (let i = 0; i < EMB_IN_DIM; i++) normSq += vec[i] * vec[i];
  if (normSq <= 1e-12) return Array.from(vec);
  const inv = 1 / Math.sqrt(normSq);
  const out = new Array<number>(EMB_IN_DIM);
  for (let i = 0; i < EMB_IN_DIM; i++) out[i] = vec[i] * inv;
  return out;
}

export interface TextEncoderShadowComparison {
  profileId: string;
  encoderVersion: string;
  sharedCatalogTitles: number;
  watchedEmbedded: number;
  overlapAt20: number;
  overlapAt50: number;
  rankCorrelation: number | null;
  miniLmAvgTop20Sim: number;
  builtInAvgTop20Sim: number;
  holdoutCount: number;
  miniLmHoldoutRecall20: number | null;
  builtInHoldoutRecall20: number | null;
  encodeMs: number;
  updatedAt: number;
}

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
export const BUILTIN_ENCODER_VERSION = 'builtin-hash-ngram-384-v2';

export function ensureTextShadowTable() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_text_shadow (
        profile_id TEXT PRIMARY KEY,
        encoder_version TEXT NOT NULL,
        shared_catalog_titles INTEGER NOT NULL,
        watched_embedded INTEGER NOT NULL,
        overlap_at_20 REAL NOT NULL,
        overlap_at_50 REAL NOT NULL,
        rank_correlation REAL,
        minilm_avg_sim REAL NOT NULL,
        builtin_avg_sim REAL NOT NULL,
        holdout_count INTEGER NOT NULL DEFAULT 0,
        minilm_holdout_recall20 REAL,
        builtin_holdout_recall20 REAL,
        encode_ms REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    ready.add(db);
  }
  return db;
}

function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 5) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx <= 1e-12 || dy <= 1e-12) return null;
  return num / Math.sqrt(dx * dy);
}

export function toRanks(values:number[]):number[] {
  const indexed=values.map((v,i)=>({v,i})).sort((a,b)=>b.v-a.v);
  const ranks=new Array<number>(values.length);
  for(let start=0;start<indexed.length;){let end=start+1;while(end<indexed.length&&indexed[end].v===indexed[start].v)end++;
    const average=(start+1+end)/2;for(let i=start;i<end;i++)ranks[indexed[i].i]=average;start=end;}
  return ranks;
}

/**
 * Shadow comparison between the zero-storage built-in text encoder and MiniLM
 * over the exact same watched history and local catalog titles (zero extra embedding rows stored).
 */
export function evaluateTextEncoderShadow(
  profileId: string,
  signals: RecommendationSignals,
  options: { isKids?: boolean; miniLmEmbeddings?: Map<string, number[]>; nowMs?: number } = {},
): TextEncoderShadowComparison {
  const started = performance.now();
  const db = ensureTextShadowTable();
  ensureRetrievalTables();
  const now = options.nowMs ?? Date.now();
  const miniLm = options.miniLmEmbeddings ?? loadLatestEmbeddings();

  const catalogRows = db.prepare(`
    SELECT content_key, title, overview, genres_json, keywords_json, is_kids_safe
    FROM recommender_catalog
    ORDER BY content_key
  `).all() as Array<{ content_key: string; title: string; overview: string; genres_json: string; keywords_json:string; is_kids_safe: number }>;

  // Build on-the-fly built-in vectors ONLY in memory for titles that have text + MiniLM vectors
  const miniWatched: Array<{ key: string; vec: number[]; builtIn: number[]; weight: number }> = [];
  const watchedKeys = new Set(signals.recentItems.map(contentKey));
  const catalogByKey = new Map(catalogRows.map(r => [r.content_key, r]));

  for (const [idx, item] of historicalTitles(profileId,signals).reverse().map(h=>h.item).entries()) {
    const key = contentKey(item);
    if (options.isKids && !catalogAllowedForProfile(key, profileId)) continue;
    watchedKeys.add(key);
    const mVec = miniLm.get(key);
    if (!mVec) continue;
    const cat = catalogByKey.get(key);
    let genres = item.genres || [];
    if (!genres.length && cat?.genres_json) {
      try { genres = JSON.parse(cat.genres_json) as string[]; } catch {}
    }
    const overview = (item.overview && item.overview.length >= 20 ? item.overview : cat?.overview) || '';
    const bVec = encodeTextBuiltIn384({ title: item.title || cat?.title, overview, genres, keywords: item.keywords || (cat?.keywords_json ? JSON.parse(cat.keywords_json) : []) });
    miniWatched.push({ key, vec: mVec, builtIn: bVec, weight: Math.exp(-idx / 30) });
  }

  const sharedCandidates: Array<{ key: string; mVec: number[]; bVec: number[] }> = [];
  for (const row of catalogRows) {
    if (options.isKids && !catalogAllowedForProfile(row.content_key, profileId)) continue;
    if (watchedKeys.has(row.content_key) || signals.blocked.has(row.content_key)) continue;
    const mVec = miniLm.get(row.content_key);
    if (!mVec) continue;
    let genres: string[] = [];
    try { genres = JSON.parse(row.genres_json || '[]') as string[]; } catch {}
    const bVec = encodeTextBuiltIn384({ title: row.title, overview: row.overview, genres,keywords:JSON.parse(row.keywords_json||'[]') });
    sharedCandidates.push({ key: row.content_key, mVec, bVec });
  }

  let overlapAt20 = 0;
  let overlapAt50 = 0;
  let rankCorrelation: number | null = null;
  let miniLmAvgTop20Sim = 0;
  let builtInAvgTop20Sim = 0;
  let holdoutCount = 0;
  let miniLmHoldoutRecall20: number | null = null;
  let builtInHoldoutRecall20: number | null = null;

  if (miniWatched.length >= 2 && sharedCandidates.length >= 5) {
    const mClusters = tasteGroups(miniWatched.map(w => w.vec), miniWatched.map(w => w.weight), 4);
    const bClusters = tasteGroups(miniWatched.map(w => w.builtIn), miniWatched.map(w => w.weight), 4);

    const scoreAgainst = (vec: number[], clusters: number[][]) => {
      let best = -1;
      for (const c of clusters) {
        const s = cosine(vec, c);
        if (s > best) best = s;
      }
      return best;
    };

    const mScores = sharedCandidates.map(c => scoreAgainst(c.mVec, mClusters));
    const bScores = sharedCandidates.map(c => scoreAgainst(c.bVec, bClusters));

    const mOrder = sharedCandidates.map((c, i) => ({ key: c.key, s: mScores[i] })).sort((a, b) => b.s - a.s);
    const bOrder = sharedCandidates.map((c, i) => ({ key: c.key, s: bScores[i] })).sort((a, b) => b.s - a.s);

    const k20 = Math.min(20, mOrder.length);
    const k50 = Math.min(50, mOrder.length);
    const mTop20 = new Set(mOrder.slice(0, k20).map(x => x.key));
    const mTop50 = new Set(mOrder.slice(0, k50).map(x => x.key));
    const hit20 = bOrder.slice(0, k20).filter(x => mTop20.has(x.key)).length;
    const hit50 = bOrder.slice(0, k50).filter(x => mTop50.has(x.key)).length;
    overlapAt20 = hit20 / Math.max(1, k20);
    overlapAt50 = hit50 / Math.max(1, k50);
    miniLmAvgTop20Sim = mOrder.slice(0, k20).reduce((a, b) => a + b.s, 0) / Math.max(1, k20);
    builtInAvgTop20Sim = bOrder.slice(0, k20).reduce((a, b) => a + b.s, 0) / Math.max(1, k20);

    // Spearman rank correlation across shared candidates
    rankCorrelation = pearson(toRanks(mScores), toRanks(bScores));

    // Mini temporal holdout Recall@20: hold out the most recent 20% of watched titles against unwatched candidates
    if (miniWatched.length >= 10 && sharedCandidates.length >= 25) {
      holdoutCount = Math.min(25, Math.max(2, Math.floor(miniWatched.length * 0.2)));
      const heldOut = miniWatched.slice(0, holdoutCount);
      const trainSet = miniWatched.slice(holdoutCount);
      const mTrainClusters = tasteGroups(trainSet.map(w => w.vec), trainSet.map(w => w.weight), 4);
      const bTrainClusters = tasteGroups(trainSet.map(w => w.builtIn), trainSet.map(w => w.weight), 4);
      const heldKeys = new Set(heldOut.map(h => h.key));

      const evalPool = [
        ...heldOut.map(h => ({ key: h.key, mVec: h.vec, bVec: h.builtIn })),
        ...([...sharedCandidates].sort((a,b)=>fnv1a(a.key)-fnv1a(b.key)).slice(0,300)),
      ];
      const mRank = evalPool
        .map(p => ({ key: p.key, s: scoreAgainst(p.mVec, mTrainClusters) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 20);
      const bRank = evalPool
        .map(p => ({ key: p.key, s: scoreAgainst(p.bVec, bTrainClusters) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 20);

      miniLmHoldoutRecall20 = mRank.filter(r => heldKeys.has(r.key)).length / holdoutCount;
      builtInHoldoutRecall20 = bRank.filter(r => heldKeys.has(r.key)).length / holdoutCount;
    }
  }

  const encodeMs = Math.max(0.1, Number((performance.now() - started).toFixed(1)));
  db.prepare(`
    INSERT INTO recommender_text_shadow VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_id) DO UPDATE SET
      encoder_version=excluded.encoder_version,
      shared_catalog_titles=excluded.shared_catalog_titles,
      watched_embedded=excluded.watched_embedded,
      overlap_at_20=excluded.overlap_at_20,
      overlap_at_50=excluded.overlap_at_50,
      rank_correlation=excluded.rank_correlation,
      minilm_avg_sim=excluded.minilm_avg_sim,
      builtin_avg_sim=excluded.builtin_avg_sim,
      holdout_count=excluded.holdout_count,
      minilm_holdout_recall20=excluded.minilm_holdout_recall20,
      builtin_holdout_recall20=excluded.builtin_holdout_recall20,
      encode_ms=excluded.encode_ms,
      updated_at=excluded.updated_at
  `).run(
    profileId, BUILTIN_ENCODER_VERSION, sharedCandidates.length, miniWatched.length,
    overlapAt20, overlapAt50, rankCorrelation, miniLmAvgTop20Sim, builtInAvgTop20Sim,
    holdoutCount, miniLmHoldoutRecall20, builtInHoldoutRecall20, encodeMs, now,
  );

  return {
    profileId,
    encoderVersion: BUILTIN_ENCODER_VERSION,
    sharedCatalogTitles: sharedCandidates.length,
    watchedEmbedded: miniWatched.length,
    overlapAt20,
    overlapAt50,
    rankCorrelation,
    miniLmAvgTop20Sim,
    builtInAvgTop20Sim,
    holdoutCount,
    miniLmHoldoutRecall20,
    builtInHoldoutRecall20,
    encodeMs,
    updatedAt: now,
  };
}

export function getTextEncoderShadowComparisons(): TextEncoderShadowComparison[] {
  const db = ensureTextShadowTable();
  const rows = db.prepare('SELECT * FROM recommender_text_shadow ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map(r => ({
    profileId: String(r.profile_id),
    encoderVersion: String(r.encoder_version),
    sharedCatalogTitles: Number(r.shared_catalog_titles || 0),
    watchedEmbedded: Number(r.watched_embedded || 0),
    overlapAt20: Number(r.overlap_at_20 || 0),
    overlapAt50: Number(r.overlap_at_50 || 0),
    rankCorrelation: r.rank_correlation === null || r.rank_correlation === undefined ? null : Number(r.rank_correlation),
    miniLmAvgTop20Sim: Number(r.minilm_avg_sim || 0),
    builtInAvgTop20Sim: Number(r.builtin_avg_sim || 0),
    holdoutCount: Number(r.holdout_count || 0),
    miniLmHoldoutRecall20: r.minilm_holdout_recall20 === null || r.minilm_holdout_recall20 === undefined ? null : Number(r.minilm_holdout_recall20),
    builtInHoldoutRecall20: r.builtin_holdout_recall20 === null || r.builtin_holdout_recall20 === undefined ? null : Number(r.builtin_holdout_recall20),
    encodeMs: Number(r.encode_ms || 0),
    updatedAt: Number(r.updated_at || 0),
  }));
}

export function encodeItemBuiltIn(item: Pick<MediaItem, 'title' | 'overview' | 'genres' | 'keywords'>): number[] {
  return encodeTextBuiltIn384({
    title: item.title,
    overview: item.overview,
    genres: item.genres,
    keywords: item.keywords,
  });
}
