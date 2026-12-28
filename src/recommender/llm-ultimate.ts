import { createHash } from 'node:crypto';
import { readState, stateDatabase } from '@/state/database';
import type { MediaItem, UserProfile } from '@/types';
import { contentKey, recommendationSignals, type RecommendationSignals, type ViewingContext } from '@/lib/recommendation-signals';
import { cosine, tasteGroups } from '@/lib/recommendation-semantic';
import type { RecommendationRow } from '@/lib/recommendation-rows';
import { ensureLlmTables, getTitleVibes, isRemoteLlmUrl, llmConfig, llmGenerateJson, type TitleVibeEntry } from './llm-critic';
import { catalogAllowedForProfile, ensureRetrievalTables } from './retrieval';
import { isKids } from '@/lib/parental-store';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const DAY_MS = 86_400_000;
const CRITIC_TTL_MS = 3 * DAY_MS;
const DOSSIER_TTL_MS = 3 * DAY_MS;
const WEEK_TTL_MS = 7 * DAY_MS;

const ALLOWED_COGNITIVE_LOAD = new Set(['light', 'medium', 'heavy']);
const ALLOWED_ENDING_TYPE = new Set(['standalone', 'cliffhanger', 'anthology', 'completed-series', 'ongoing']);
const ALLOWED_CRITIC_BUCKET = new Set(['general', 'light', 'deep']);

function tableExists(db: ReturnType<typeof stateDatabase>, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'pick';
}

function normalizeStringList(raw: unknown, max = 6, maxLen = 40): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((v): v is string => typeof v === 'string')
      .map(v => v.replace(/\s+/g, ' ').trim().slice(0, maxLen))
      .filter(Boolean),
  )].slice(0, max);
}

export function ensureUltimateLlmTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_llm_taste_profiles (
        profile_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dossier_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recommender_gpu_embeddings (
        content_key TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recommender_llm_critic_v2 (
        profile_id TEXT NOT NULL,
        context_bucket TEXT NOT NULL,
        content_key TEXT NOT NULL,
        model TEXT NOT NULL,
        score_delta REAL NOT NULL,
        reason TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, context_bucket, content_key)
      );
      CREATE TABLE IF NOT EXISTS recommender_llm_bridges (
        profile_id TEXT NOT NULL,
        seed_key TEXT NOT NULL,
        seed_title TEXT NOT NULL,
        row_title TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        items_json TEXT NOT NULL,
        model TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, seed_key)
      );
      CREATE TABLE IF NOT EXISTS recommender_llm_row_curation (
        profile_id TEXT NOT NULL,
        row_id TEXT NOT NULL,
        editorial_title TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        drop_keys_json TEXT NOT NULL,
        model TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, row_id)
      );
      CREATE TABLE IF NOT EXISTS recommender_llm_watch_together (
        pair_key TEXT PRIMARY KEY,
        profile_a TEXT NOT NULL,
        profile_b TEXT NOT NULL,
        row_title TEXT NOT NULL,
        items_json TEXT NOT NULL,
        model TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    ready.add(db);
  }
  return db;
}

function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(Math.max(sumSq, 1e-12));
  return vec.map(v => v / norm);
}

function vectorToBlob(vec: number[]): Buffer {
  const f32 = new Float32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function blobToVector(raw: unknown, expectedDim: number): number[] | null {
  if (!raw || expectedDim <= 0) return null;
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else return null;
  if (bytes.byteLength !== expectedDim * 4) return null;
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  const f32 = new Float32Array(aligned.buffer);
  const out = new Array<number>(expectedDim);
  for (let i = 0; i < expectedDim; i++) {
    const v = f32[i];
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}

function catalogRowToMediaItem(r: {
  content_key: string; tmdb_id: number; media_type: string; title: string; year: number | null;
  genres_json: string; overview: string; community_rating: number | null; runtime_minutes: number | null;
  original_language: string | null; poster_url: string | null; backdrop_url: string | null; is_local: number;
}, vibe?: TitleVibeEntry): MediaItem {
  let genres: string[] = [];
  try { genres = JSON.parse(r.genres_json || '[]') as string[]; } catch {}
  return {
    id: `tmdb-${r.media_type === 'tv' ? 'tv' : 'movie'}-${r.tmdb_id}`,
    tmdbId: r.tmdb_id,
    type: r.media_type === 'tv' ? 'Series' : 'Movie',
    title: r.title,
    year: r.year ?? undefined,
    genres,
    overview: r.overview || '',
    communityRating: r.community_rating ?? undefined,
    durationMinutes: r.runtime_minutes ?? undefined,
    originalLanguage: r.original_language ?? undefined,
    posterUrl: r.poster_url || '',
    backdropUrl: r.backdrop_url || '',
    source: r.is_local ? 'native' : 'tmdb',
    status: r.is_local ? 'available' : 'not_requested',
    ...(vibe ? {
      vibes: vibe.vibes,
      pacing: vibe.pacing,
      mood: vibe.mood,
      ...(vibe.cognitiveLoad ? { cognitiveLoad: vibe.cognitiveLoad } : {}),
      ...(vibe.endingType ? { endingType: vibe.endingType } : {}),
      ...(vibe.hook ? { aiHook: vibe.hook } : {}),
    } : {}),
  };
}

function isProfileKids(profileId: string): boolean {
  const p = readState<UserProfile[]>('profiles', []).find(x => x.id === profileId || x.historyUserId === profileId);
  return Boolean(p && isKids(p));
}

// ---------------------------------------------------------------------------
// 1. Per-Profile Taste Dossier
// ---------------------------------------------------------------------------

export interface ProfileTasteDossier {
  summary: string;
  loves: string[];
  avoids: string[];
  lateNightPreference: 'light' | 'medium' | 'heavy';
  weekendPreference: 'light' | 'medium' | 'heavy';
  sweetSpotRuntimeMin?: number;
  preferredPacing: string[];
  preferredMoods: string[];
}

export interface ProfileBehaviorSummary {
  loved: Array<{ key: string; title: string; genres: string[]; mood?: string; pacing?: string; vibes?: string[]; cognitiveLoad?: string; runtime?: number }>;
  abandoned: Array<{ key: string; title: string; genres: string[]; mood?: string; pacing?: string; vibes?: string[]; cognitiveLoad?: string; watchSeconds: number }>;
  ignored: Array<{ key: string; title: string; genres: string[]; impressions: number }>;
  disliked: Array<{ key: string; title: string; genres: string[]; mood?: string }>;
  byPeriod: Record<string, { count: number; topMoods: string[]; topLoads: string[] }>;
}

export function gatherProfileBehaviorSummary(profileId: string): ProfileBehaviorSummary {
  const db = ensureUltimateLlmTables();
  const lovedMap = new Map<string, { key: string; title: string; genres: string[]; runtime?: number; weight: number }>();
  const abandonedMap = new Map<string, { key: string; title: string; genres: string[]; watchSeconds: number }>();
  const ignoredMap = new Map<string, { key: string; title: string; genres: string[]; impressions: number }>();
  const dislikedMap = new Map<string, { key: string; title: string; genres: string[] }>();

  const parseMeta = (raw: string): Partial<MediaItem> => {
    try { return JSON.parse(raw) as Partial<MediaItem>; } catch { return {}; }
  };

  if (tableExists(db, 'recommendation_feedback')) {
    const rows = db.prepare(
      'SELECT content_key, metadata_json, rating FROM recommendation_feedback WHERE profile_id=? ORDER BY updated_at DESC LIMIT 60',
    ).all(profileId) as Array<{ content_key: string; metadata_json: string; rating: number }>;
    for (const r of rows) {
      const m = parseMeta(r.metadata_json);
      const title = m.title || r.content_key;
      const genres = Array.isArray(m.genres) ? m.genres.slice(0, 3) : [];
      if (r.rating > 0) {
        lovedMap.set(r.content_key, { key: r.content_key, title, genres, runtime: m.durationMinutes, weight: r.rating * 5 });
      } else if (r.rating < 0) {
        dislikedMap.set(r.content_key, { key: r.content_key, title, genres });
      }
    }
  }

  if (tableExists(db, 'recommendation_activity')) {
    const rows = db.prepare(
      'SELECT content_key, metadata_json, impressions, clicks, plays, watch_seconds, completed FROM recommendation_activity WHERE profile_id=? ORDER BY updated_at DESC LIMIT 120',
    ).all(profileId) as Array<{
      content_key: string; metadata_json: string; impressions: number; clicks: number;
      plays: number; watch_seconds: number; completed: number;
    }>;
    for (const r of rows) {
      const m = parseMeta(r.metadata_json);
      const title = m.title || r.content_key;
      const genres = Array.isArray(m.genres) ? m.genres.slice(0, 3) : [];
      if (r.completed > 0 || r.watch_seconds >= 2400) {
        const cur = lovedMap.get(r.content_key);
        const w = r.completed ? 4 : 2;
        if (!cur || w > cur.weight) lovedMap.set(r.content_key, { key: r.content_key, title, genres, runtime: m.durationMinutes, weight: w });
      } else if (r.plays > 0 && r.completed === 0 && r.watch_seconds >= 120 && r.watch_seconds < 1200) {
        abandonedMap.set(r.content_key, { key: r.content_key, title, genres, watchSeconds: Math.round(r.watch_seconds) });
      }
      if (r.impressions >= 4 && r.clicks === 0 && r.plays === 0) {
        ignoredMap.set(r.content_key, { key: r.content_key, title, genres, impressions: r.impressions });
      }
    }
  }

  if (tableExists(db, 'native_watch_history') && tableExists(db, 'native_media_items')) {
    const rows = db.prepare(`
      SELECT m.id, m.type, m.title, m.tmdb_id, m.genres_json, p.watch_seconds, p.played
      FROM native_watch_history p
      JOIN native_media_items m ON m.id = COALESCE(p.series_id, p.item_id)
      WHERE p.profile_id=?
      ORDER BY p.last_played_at DESC LIMIT 60
    `).all(profileId) as Array<{
      id: string; type: string; title: string; tmdb_id: number | null;
      genres_json: string | null; watch_seconds: number; played: number;
    }>;
    for (const r of rows) {
      const key = r.tmdb_id ? `${r.type === 'Movie' ? 'Movie' : 'Series'}:${r.tmdb_id}` : r.id;
      let genres: string[] = [];
      try { genres = JSON.parse(r.genres_json || '[]') as string[]; } catch {}
      if (r.played === 1 || r.watch_seconds >= 2400) {
        if (!lovedMap.has(key)) lovedMap.set(key, { key, title: r.title, genres: genres.slice(0, 3), weight: r.played ? 3.5 : 2 });
      } else if (r.watch_seconds >= 120 && r.watch_seconds < 900 && !abandonedMap.has(key) && !lovedMap.has(key)) {
        abandonedMap.set(key, { key, title: r.title, genres: genres.slice(0, 3), watchSeconds: Math.round(r.watch_seconds) });
      }
    }
  }

  if (tableExists(db, 'netflix_watch_history')) {
    const rows = db.prepare(`
      SELECT metadata_json, COUNT(*) AS views
      FROM netflix_watch_history
      WHERE profile_id=? AND metadata_json IS NOT NULL
      GROUP BY json_extract(metadata_json, '$.id')
      ORDER BY MAX(watched_at) DESC LIMIT 40
    `).all(profileId) as Array<{ metadata_json: string; views: number }>;
    for (const r of rows) {
      const m = parseMeta(r.metadata_json);
      if (!m.id || !m.type || !m.title) continue;
      const key = contentKey({ id: m.id, type: m.type, tmdbId: m.tmdbId });
      if (!lovedMap.has(key)) {
        lovedMap.set(key, { key, title: m.title, genres: (m.genres || []).slice(0, 3), runtime: m.durationMinutes, weight: Math.min(3, 1 + Math.log2(r.views)) });
      }
    }
  }

  const allKeys = [...new Set([...lovedMap.keys(), ...abandonedMap.keys(), ...ignoredMap.keys(), ...dislikedMap.keys()])];
  const vibes = tableExists(db, 'recommender_llm_vibes') ? getTitleVibes(allKeys) : new Map<string, TitleVibeEntry>();

  const byPeriod: ProfileBehaviorSummary['byPeriod'] = {};
  if (tableExists(db, 'recommendation_events')) {
    const evRows = db.prepare(`
      SELECT context, content_key, SUM(count) AS count
      FROM recommendation_events
      WHERE profile_id=? AND event IN ('play', 'complete', 'watch')
      GROUP BY context, content_key
      ORDER BY count DESC LIMIT 120
    `).all(profileId) as Array<{ context: string; content_key: string; count: number }>;
    const periodKeys = new Set(evRows.map(e => e.content_key));
    const evVibes = tableExists(db, 'recommender_llm_vibes') ? getTitleVibes([...periodKeys]) : new Map<string, TitleVibeEntry>();
    const acc = new Map<string, { count: number; moods: Map<string, number>; loads: Map<string, number> }>();
    for (const e of evRows) {
      const period = String(e.context || 'evening').split(':')[0] || 'evening';
      const bucket = acc.get(period) || { count: 0, moods: new Map(), loads: new Map() };
      bucket.count += e.count;
      const v = evVibes.get(e.content_key);
      if (v?.mood) bucket.moods.set(v.mood, (bucket.moods.get(v.mood) || 0) + e.count);
      if (v?.cognitiveLoad) bucket.loads.set(v.cognitiveLoad, (bucket.loads.get(v.cognitiveLoad) || 0) + e.count);
      acc.set(period, bucket);
    }
    for (const [period, b] of acc.entries()) {
      byPeriod[period] = {
        count: b.count,
        topMoods: [...b.moods.entries()].sort((a, z) => z[1] - a[1]).slice(0, 3).map(([k]) => k),
        topLoads: [...b.loads.entries()].sort((a, z) => z[1] - a[1]).slice(0, 2).map(([k]) => k),
      };
    }
  }

  return {
    loved: [...lovedMap.values()]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 15)
      .map(x => {
        const v = vibes.get(x.key);
        return {
          key: x.key, title: x.title, genres: x.genres,
          ...(x.runtime ? { runtime: x.runtime } : {}),
          ...(v ? { mood: v.mood, pacing: v.pacing, vibes: v.vibes.slice(0, 4), ...(v.cognitiveLoad ? { cognitiveLoad: v.cognitiveLoad } : {}) } : {}),
        };
      }),
    abandoned: [...abandonedMap.values()]
      .slice(0, 10)
      .map(x => {
        const v = vibes.get(x.key);
        return {
          key: x.key, title: x.title, genres: x.genres, watchSeconds: x.watchSeconds,
          ...(v ? { mood: v.mood, pacing: v.pacing, vibes: v.vibes.slice(0, 3), ...(v.cognitiveLoad ? { cognitiveLoad: v.cognitiveLoad } : {}) } : {}),
        };
      }),
    ignored: [...ignoredMap.values()].sort((a, b) => b.impressions - a.impressions).slice(0, 10),
    disliked: [...dislikedMap.values()].slice(0, 10).map(x => ({
      ...x,
      ...(vibes.get(x.key)?.mood ? { mood: vibes.get(x.key)!.mood } : {}),
    })),
    byPeriod,
  };
}

export function getProfileTasteDossier(profileId: string): ProfileTasteDossier | null {
  const db = ensureUltimateLlmTables();
  const row = db.prepare('SELECT dossier_json FROM recommender_llm_taste_profiles WHERE profile_id=?').get(profileId) as { dossier_json: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(row.dossier_json) as ProfileTasteDossier; } catch { return null; }
}

export async function refreshProfileTasteDossier(
  profileId: string,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; force?: boolean },
): Promise<{ updated: boolean; dossier: ProfileTasteDossier | null; skippedReason?: string }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { updated: false, dossier: null, skippedReason: 'LLM not configured' };

  const summary = gatherProfileBehaviorSummary(profileId);
  const totalSignals = summary.loved.length + summary.abandoned.length + summary.ignored.length + summary.disliked.length;
  if (totalSignals === 0) return { updated: false, dossier: null, skippedReason: 'No viewer behavior yet' };

  const fingerprint = createHash('sha256').update(JSON.stringify(summary)).digest('hex').slice(0, 32);
  const now = options?.nowMs ?? Date.now();
  const db = ensureUltimateLlmTables();
  const existing = db.prepare(
    'SELECT dossier_json, fingerprint, updated_at FROM recommender_llm_taste_profiles WHERE profile_id=?',
  ).get(profileId) as { dossier_json: string; fingerprint: string; updated_at: number } | undefined;

  if (!options?.force && existing && existing.fingerprint === fingerprint && now - existing.updated_at < DOSSIER_TTL_MS) {
    try {
      return { updated: false, dossier: JSON.parse(existing.dossier_json) as ProfileTasteDossier, skippedReason: 'Up to date' };
    } catch {}
  }

  const prompt = `Build a concise structured viewing Taste Dossier from this profile's real behavior.
Pay special attention to what they LOVE vs what they ABANDON early, IGNORE, or DISLIKE, plus time-of-day habits.

Behavior JSON:
${JSON.stringify(summary).slice(0, 3200)}

Return ONLY strict JSON:
{
  "summary": "2 concise sentences describing their taste and viewing habits",
  "loves": ["short trait 1", "short trait 2", "short trait 3"],
  "avoids": ["short turnoff 1", "short turnoff 2"],
  "lateNightPreference": "light",
  "weekendPreference": "medium",
  "sweetSpotRuntimeMin": 105,
  "preferredPacing": ["measured", "brisk"],
  "preferredMoods": ["tense", "witty"]
}
Rules:
- lateNightPreference & weekendPreference must each be ONE of: light, medium, heavy.
- sweetSpotRuntimeMin must be an integer between 20 and 240 or null.`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: 45_000,
    numPredict: 260,
    temperature: 0.15,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok || !res.text) return { updated: false, dossier: null, skippedReason: res.pausedReason || 'LLM unavailable' };

  let raw: Record<string, unknown>;
  try { raw = JSON.parse(res.text) as Record<string, unknown>; } catch { return { updated: false, dossier: null, skippedReason: 'Invalid JSON' }; }

  const lateRaw = typeof raw.lateNightPreference === 'string' ? raw.lateNightPreference.toLowerCase().trim() : 'light';
  const wkRaw = typeof raw.weekendPreference === 'string' ? raw.weekendPreference.toLowerCase().trim() : 'medium';
  const rtNum = Number(raw.sweetSpotRuntimeMin);
  const dossier: ProfileTasteDossier = {
    summary: typeof raw.summary === 'string' ? raw.summary.replace(/\s+/g, ' ').trim().slice(0, 360) : '',
    loves: normalizeStringList(raw.loves, 6, 48),
    avoids: normalizeStringList(raw.avoids, 6, 48),
    lateNightPreference: ALLOWED_COGNITIVE_LOAD.has(lateRaw) ? (lateRaw as 'light' | 'medium' | 'heavy') : 'light',
    weekendPreference: ALLOWED_COGNITIVE_LOAD.has(wkRaw) ? (wkRaw as 'light' | 'medium' | 'heavy') : 'medium',
    ...(Number.isFinite(rtNum) && rtNum >= 20 && rtNum <= 240 ? { sweetSpotRuntimeMin: Math.round(rtNum) } : {}),
    preferredPacing: normalizeStringList(raw.preferredPacing, 4, 24).map(s => s.toLowerCase()),
    preferredMoods: normalizeStringList(raw.preferredMoods, 4, 24).map(s => s.toLowerCase()),
  };
  if (!dossier.summary && !dossier.loves.length) return { updated: false, dossier: null, skippedReason: 'Empty dossier' };

  db.prepare(`
    INSERT INTO recommender_llm_taste_profiles (profile_id, model, dossier_json, fingerprint, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET
      model=excluded.model, dossier_json=excluded.dossier_json, fingerprint=excluded.fingerprint, updated_at=excluded.updated_at
  `).run(profileId, cfg.model, JSON.stringify(dossier), fingerprint, now);

  return { updated: true, dossier };
}

// ---------------------------------------------------------------------------
// 2. GPU Semantic Embeddings (nomic-embed-text / bge-m3 via Ollama /api/embed)
// ---------------------------------------------------------------------------

export function gpuEmbedModel(): string {
  return (process.env.RECOMMENDER_EMBED_MODEL || '').trim();
}

export function buildRichEmbeddingText(
  row: {
    title: string; year?: number | null; genres_json?: string; overview: string; keywords_json?: string;
  },
  vibe?: TitleVibeEntry,
): string {
  let genres: string[] = [];
  let keywords: string[] = [];
  try { if (row.genres_json) genres = JSON.parse(row.genres_json) as string[]; } catch {}
  try { if (row.keywords_json) keywords = JSON.parse(row.keywords_json) as string[]; } catch {}
  const parts = [`${row.title}${row.year ? ` (${row.year})` : ''}`];
  if (genres.length) parts.push(`Genres: ${genres.join(', ')}`);
  if (keywords.length) parts.push(`Keywords: ${keywords.slice(0, 12).join(', ')}`);
  if (vibe) {
    if (vibe.mood) parts.push(`Mood: ${vibe.mood}`);
    if (vibe.pacing) parts.push(`Pacing: ${vibe.pacing}`);
    if (vibe.cognitiveLoad) parts.push(`Load: ${vibe.cognitiveLoad}`);
    if (vibe.vibes.length) parts.push(`Vibes: ${vibe.vibes.join(', ')}`);
    if (vibe.hook) parts.push(`Pitch: ${vibe.hook}`);
  }
  parts.push(`Plot: ${row.overview.replace(/\s+/g, ' ').trim().slice(0, 900)}`);
  return parts.join('\n').slice(0, 1800);
}

export async function warmGpuEmbeddingsStep(
  limit = 32,
  options?: { fetchFn?: typeof fetch; nowMs?: number },
): Promise<{ embedded: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  const model = gpuEmbedModel();
  if (!cfg.configured || !model || cfg.provider !== 'ollama' || !isRemoteLlmUrl(cfg.url)) {
    return { embedded: 0, pausedReason: model ? 'Remote Ollama not configured' : 'Embed model not configured' };
  }
  const db = ensureUltimateLlmTables();
  if (!tableExists(db, 'recommender_catalog')) return { embedded: 0, pausedReason: null };
  ensureLlmTables();
  const catCols = db.prepare('PRAGMA table_info(recommender_catalog)').all() as Array<{ name: string }>;
  const hasKeywords = catCols.some(c => c.name === 'keywords_json');

  const rows = db.prepare(`
    SELECT c.content_key, c.title, c.year, c.genres_json, c.overview,
           ${hasKeywords ? 'c.keywords_json' : "'[]' AS keywords_json"},
           v.vibes_json, v.pacing, v.mood, v.kids_warning, v.cognitive_load, v.ending_type, v.hook,
           g.model AS emb_model, g.text_hash AS emb_hash
    FROM recommender_catalog c
    LEFT JOIN recommender_llm_vibes v ON v.content_key = c.content_key
    LEFT JOIN recommender_gpu_embeddings g ON g.content_key = c.content_key
    WHERE length(c.overview) >= 40
    ORDER BY c.is_local DESC, COALESCE(c.community_rating, 0) DESC, c.updated_at DESC
    LIMIT 4000
  `).all() as Array<{
    content_key: string; title: string; year: number | null; genres_json: string; overview: string; keywords_json: string;
    vibes_json: string | null; pacing: string | null; mood: string | null; kids_warning: number | null;
    cognitive_load: string | null; ending_type: string | null; hook: string | null;
    emb_model: string | null; emb_hash: string | null;
  }>;

  const todo: Array<{ content_key: string; text: string; textHash: string }> = [];
  for (const r of rows) {
    let vibes: string[] = [];
    if (r.vibes_json) { try { vibes = JSON.parse(r.vibes_json) as string[]; } catch {} }
    const vibe: TitleVibeEntry | undefined = r.vibes_json ? {
      vibes,
      pacing: r.pacing || '',
      mood: r.mood || '',
      kidsWarning: Boolean(r.kids_warning),
      ...(r.cognitive_load && ALLOWED_COGNITIVE_LOAD.has(r.cognitive_load) ? { cognitiveLoad: r.cognitive_load as 'light' | 'medium' | 'heavy' } : {}),
      ...(r.ending_type ? { endingType: r.ending_type } : {}),
      ...(r.hook ? { hook: r.hook } : {}),
    } : undefined;
    const text = buildRichEmbeddingText(r, vibe);
    const textHash = createHash('sha256').update(text).digest('hex').slice(0, 32);
    if (r.emb_model === model && r.emb_hash === textHash) continue;
    todo.push({ content_key: r.content_key, text, textHash });
    if (todo.length >= Math.max(1, limit)) break;
  }

  if (!todo.length) return { embedded: 0, pausedReason: null };
  const fetchFn = options?.fetchFn ?? fetch;
  const now = options?.nowMs ?? Date.now();
  let vectors: number[][] = [];

  try {
    const res = await fetchFn(`${cfg.url}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: todo.map(t => t.text), keep_alive: '3m' }),
      signal: AbortSignal.timeout(45_000),
    });
    if (res.status === 404) {
      // Fallback for older Ollama servers supporting only /api/embeddings
      for (const item of todo) {
        const single = await fetchFn(`${cfg.url}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: item.text, keep_alive: '3m' }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!single.ok) return { embedded: 0, pausedReason: `Embed HTTP ${single.status}` };
        const d = await single.json() as { embedding?: number[] };
        if (!Array.isArray(d.embedding) || !d.embedding.length) return { embedded: 0, pausedReason: 'Empty embedding' };
        vectors.push(d.embedding);
      }
    } else if (!res.ok) {
      return { embedded: 0, pausedReason: `Embed HTTP ${res.status}` };
    } else {
      const data = await res.json() as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== todo.length) {
        return { embedded: 0, pausedReason: 'Invalid embed response shape' };
      }
      vectors = data.embeddings;
    }
  } catch {
    return { embedded: 0, pausedReason: 'Embed request failed' };
  }

  const upsert = db.prepare(`
    INSERT INTO recommender_gpu_embeddings (content_key, model, text_hash, dim, vector_blob, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(content_key) DO UPDATE SET
      model=excluded.model, text_hash=excluded.text_hash, dim=excluded.dim,
      vector_blob=excluded.vector_blob, updated_at=excluded.updated_at
  `);

  let embedded = 0;
  for (let i = 0; i < todo.length; i++) {
    const rawVec = vectors[i];
    if (!Array.isArray(rawVec) || rawVec.length < 32 || rawVec.some(v => typeof v !== 'number' || !Number.isFinite(v))) continue;
    const norm = l2Normalize(rawVec);
    upsert.run(todo[i].content_key, model, todo[i].textHash, norm.length, vectorToBlob(norm), now);
    embedded++;
  }
  return { embedded, pausedReason: null };
}

function loadGpuVectors(keys: string[]): { vectors: Map<string, number[]>; dim: number } {
  const vectors = new Map<string, number[]>();
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return { vectors, dim: 0 };
  const db = ensureUltimateLlmTables();
  let dim = 0;
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT content_key, dim, vector_blob FROM recommender_gpu_embeddings WHERE content_key IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{ content_key: string; dim: number; vector_blob: unknown }>;
    for (const r of rows) {
      if (!dim) dim = r.dim;
      if (r.dim !== dim) continue;
      const vec = blobToVector(r.vector_blob, r.dim);
      if (vec) vectors.set(r.content_key, vec);
    }
  }
  return { vectors, dim };
}

export function gpuSemanticScoresForProfile(
  signals: RecommendationSignals,
  candidateKeys: string[],
): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const recentKeys = signals.recentItems.slice(0, 40).filter(i => !signals.blocked.has(contentKey(i))).map(contentKey);
    if (!recentKeys.length || !candidateKeys.length) return out;
    const { vectors } = loadGpuVectors([...recentKeys, ...candidateKeys]);
    if (!vectors.size) return out;
    const seedVecs: number[][] = [];
    const seedWeights: number[] = [];
    recentKeys.forEach((k, idx) => {
      const v = vectors.get(k);
      if (v) { seedVecs.push(v); seedWeights.push(1 / (1 + idx / 15)); }
    });
    if (!seedVecs.length) return out;
    const centers = tasteGroups(seedVecs, seedWeights, 4);
    for (const k of candidateKeys) {
      const v = vectors.get(k);
      if (!v) continue;
      const maxSim = Math.max(...centers.map(c => cosine(v, c)));
      out.set(k, clamp((maxSim - 0.25) / 0.65, 0, 1));
    }
  } catch {}
  return out;
}

export function gpuSimilarForSeed(seedKey: string, candidateKeys: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!seedKey || !candidateKeys.length) return out;
  try {
    const { vectors } = loadGpuVectors([seedKey, ...candidateKeys]);
    const seedVec = vectors.get(seedKey);
    if (!seedVec) return out;
    for (const k of candidateKeys) {
      if (k === seedKey) continue;
      const v = vectors.get(k);
      if (!v) continue;
      out.set(k, clamp(cosine(seedVec, v), 0, 1));
    }
  } catch {}
  return out;
}

export function retrieveGpuCatalogNeighbors(
  seedKey: string,
  options: { limit?: number; isKids?: boolean; profileId?: string; excludeKeys?: Set<string> } = {},
): MediaItem[] {
  try {
    const db = ensureUltimateLlmTables();
    if (!tableExists(db, 'recommender_catalog')) return [];
    const seedRow = db.prepare('SELECT dim, vector_blob FROM recommender_gpu_embeddings WHERE content_key=?').get(seedKey) as { dim: number; vector_blob: unknown } | undefined;
    if (!seedRow) return [];
    const seedVec = blobToVector(seedRow.vector_blob, seedRow.dim);
    if (!seedVec) return [];

    const all = db.prepare('SELECT content_key, vector_blob FROM recommender_gpu_embeddings WHERE dim=?').all(seedRow.dim) as Array<{ content_key: string; vector_blob: unknown }>;
    const scored: Array<{ key: string; sim: number }> = [];
    for (const r of all) {
      if (r.content_key === seedKey || options.excludeKeys?.has(r.content_key)) continue;
      const v = blobToVector(r.vector_blob, seedRow.dim);
      if (!v) continue;
      const sim = cosine(seedVec, v);
      if (sim > 0.25) scored.push({ key: r.content_key, sim });
    }
    scored.sort((a, b) => b.sim - a.sim);
    const limit = Math.max(1, Math.min(30, options.limit ?? 8));
    const topKeys = scored.slice(0, limit * 3).map(s => s.key);
    if (!topKeys.length) return [];

    const catRows = db.prepare(`
      SELECT content_key, tmdb_id, media_type, title, year, genres_json, overview,
             community_rating, runtime_minutes, original_language, poster_url, backdrop_url, is_local
      FROM recommender_catalog WHERE content_key IN (${topKeys.map(() => '?').join(',')})
    `).all(...topKeys) as Array<{
      content_key: string; tmdb_id: number; media_type: string; title: string; year: number | null;
      genres_json: string; overview: string; community_rating: number | null; runtime_minutes: number | null;
      original_language: string | null; poster_url: string | null; backdrop_url: string | null; is_local: number;
    }>;
    const byKey = new Map(catRows.map(r => [r.content_key, r]));
    const vibes = tableExists(db, 'recommender_llm_vibes') ? getTitleVibes(topKeys) : new Map<string, TitleVibeEntry>();
    const out: MediaItem[] = [];
    for (const { key } of scored) {
      if (out.length >= limit) break;
      const r = byKey.get(key);
      if (!r) continue;
      const vibe = vibes.get(key);
      if (options.isKids) {
        if (vibe?.kidsWarning) continue;
        if (!catalogAllowedForProfile(key, options.profileId)) continue;
      }
      out.push(catalogRowToMediaItem(r, vibe));
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. cognitive_load + ending_type + hook Backfill & Brain-State Ranking
// ---------------------------------------------------------------------------

export async function warmCognitiveLoadAndHooksStep(
  limit = 10,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ updated: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { updated: 0, pausedReason: 'LLM not configured' };
  const db = ensureLlmTables();
  if (!tableExists(db, 'recommender_catalog')) return { updated: 0, pausedReason: null };

  const todo = db.prepare(`
    SELECT c.content_key, c.title, c.year, c.genres_json, c.media_type, c.overview, v.mood, v.pacing
    FROM recommender_llm_vibes v
    JOIN recommender_catalog c ON c.content_key = v.content_key
    WHERE v.cognitive_load = '' AND length(c.overview) >= 40
    ORDER BY c.is_local DESC, COALESCE(c.community_rating, 0) DESC, v.updated_at DESC
    LIMIT ?
  `).all(Math.max(1, limit)) as Array<{
    content_key: string; title: string; year: number | null; genres_json: string;
    media_type: string; overview: string; mood: string; pacing: string;
  }>;
  if (!todo.length) return { updated: 0, pausedReason: null };

  const update = db.prepare('UPDATE recommender_llm_vibes SET cognitive_load=?, ending_type=?, hook=?, updated_at=? WHERE content_key=?');
  let updated = 0;
  for (const row of todo) {
    const plot = row.overview.replace(/\s+/g, ' ').trim().slice(0, 450);
    const prompt = `Classify viewer mental load, structure, and a spoiler-free hook:
Title: ${row.title}${row.year ? ` (${row.year})` : ''} [${row.media_type}] | Mood: ${row.mood} | Pacing: ${row.pacing}
Plot: ${plot}

Return ONLY strict JSON:
- cognitive_load: ONE of [light, medium, heavy]
- ending_type: ONE of [standalone, cliffhanger, anthology, completed-series, ongoing]
- hook: crisp 8-14 word spoiler-free viewer pitch (<= 120 chars)`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 30_000,
      numPredict: 90,
      temperature: 0.15,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: options?.nowMs,
    });
    if (!res.ok) return { updated, pausedReason: res.pausedReason };
    if (!res.text) continue;
    let parsed: { cognitive_load?: unknown; ending_type?: unknown; hook?: unknown };
    try { parsed = JSON.parse(res.text) as typeof parsed; } catch { continue; }
    const cogRaw = typeof parsed.cognitive_load === 'string' ? parsed.cognitive_load.toLowerCase().trim() : '';
    const endRaw = typeof parsed.ending_type === 'string' ? parsed.ending_type.toLowerCase().trim() : '';
    const cognitiveLoad = ALLOWED_COGNITIVE_LOAD.has(cogRaw) ? cogRaw : 'medium';
    const endingType = ALLOWED_ENDING_TYPE.has(endRaw) ? endRaw : (row.media_type === 'movie' ? 'standalone' : 'ongoing');
    const hook = typeof parsed.hook === 'string' ? parsed.hook.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    update.run(cognitiveLoad, endingType, hook, options?.nowMs ?? Date.now(), row.content_key);
    updated++;
  }
  return { updated, pausedReason: null };
}

export function computeCognitiveLoadFit(
  cognitiveLoad: 'light' | 'medium' | 'heavy' | undefined,
  context: ViewingContext | undefined,
  dossier: ProfileTasteDossier | null | undefined,
  nowMs = Date.now(),
): number {
  if (!cognitiveLoad) return 0;
  const period = context?.period || 'evening';
  const device = context?.device || 'desktop';
  const day = new Date(nowMs).getDay();
  const isWeekend = day === 0 || day === 6;

  if (period === 'night' || device === 'mobile') {
    const pref = dossier?.lateNightPreference || 'light';
    if (cognitiveLoad === pref) return 0.045;
    if ((pref === 'light' && cognitiveLoad === 'medium') || (pref === 'heavy' && cognitiveLoad === 'medium') || (pref === 'medium')) {
      return 0.01;
    }
    return -0.045;
  }

  if (device === 'tv' && (period === 'evening' || isWeekend)) {
    const pref = dossier?.weekendPreference || 'medium';
    if (pref === 'light') return cognitiveLoad === 'light' ? 0.03 : cognitiveLoad === 'medium' ? 0.01 : -0.015;
    if (cognitiveLoad === pref || (pref === 'medium' && cognitiveLoad === 'heavy') || (pref === 'heavy' && cognitiveLoad === 'medium')) {
      return 0.03;
    }
    return 0.005;
  }

  // Daytime: light/medium slightly preferred over heavy
  return cognitiveLoad === 'heavy' ? 0 : 0.015;
}

// ---------------------------------------------------------------------------
// 4. Top-40 Context-Aware Critic + Hits/Misses Self-Calibration
// ---------------------------------------------------------------------------

export function gatherCriticFeedbackHistory(profileId: string): { hits: string[]; misses: string[] } {
  const db = ensureLlmTables();
  if (!tableExists(db, 'recommendation_activity')) return { hits: [], misses: [] };
  const rows = db.prepare(`
    SELECT e.content_key, e.score_delta, e.reason, a.metadata_json, a.impressions, a.clicks, a.plays, a.watch_seconds, a.completed
    FROM recommender_llm_explanations e
    JOIN recommendation_activity a ON a.profile_id = e.profile_id AND a.content_key = e.content_key
    WHERE e.profile_id=?
    ORDER BY e.updated_at DESC LIMIT 60
  `).all(profileId) as Array<{
    content_key: string; score_delta: number; reason: string; metadata_json: string;
    impressions: number; clicks: number; plays: number; watch_seconds: number; completed: number;
  }>;
  const feedbackMap = new Map<string, number>();
  if (tableExists(db, 'recommendation_feedback')) {
    const fRows = db.prepare('SELECT content_key, rating FROM recommendation_feedback WHERE profile_id=?').all(profileId) as Array<{ content_key: string; rating: number }>;
    for (const f of fRows) feedbackMap.set(f.content_key, f.rating);
  }
  const hits: string[] = [];
  const misses: string[] = [];
  for (const r of rows) {
    let title = r.content_key;
    try { title = (JSON.parse(r.metadata_json) as { title?: string }).title || title; } catch {}
    const fb = feedbackMap.get(r.content_key) || 0;
    if ((r.completed > 0 || r.watch_seconds >= 900 || fb > 0) && hits.length < 5) {
      hits.push(`${title} (${r.reason.slice(0, 60)})`);
    } else if (((r.impressions >= 3 && r.clicks === 0 && r.plays === 0) || fb < 0) && misses.length < 5) {
      misses.push(`${title} (ignored after ${r.impressions} views)`);
    }
  }
  return { hits, misses };
}

export async function runRichCriticForProfile(
  profileId: string,
  candidates: MediaItem[],
  signals: RecommendationSignals,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ scored: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { scored: 0, pausedReason: 'LLM not configured' };
  const top40 = candidates.slice(0, 40);
  if (!top40.length) return { scored: 0, pausedReason: null };
  const recentSummary = signals.recentItems.slice(0, 12)
    .map(i => `${i.title} (${(i.genres || []).slice(0, 2).join('/')})`).join('; ');
  if (!recentSummary) return { scored: 0, pausedReason: null };

  const now = options?.nowMs ?? Date.now();
  const db = ensureUltimateLlmTables();
  ensureLlmTables();
  const dossier = getProfileTasteDossier(profileId);
  const feedbackHist = gatherCriticFeedbackHistory(profileId);
  const vibes = getTitleVibes(top40.map(contentKey));

  const upsertV2 = db.prepare(`
    INSERT INTO recommender_llm_critic_v2 (profile_id, context_bucket, content_key, model, score_delta, reason, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(profile_id, context_bucket, content_key) DO UPDATE SET
      model=excluded.model, score_delta=excluded.score_delta, reason=excluded.reason,
      expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `);
  const upsertV1 = db.prepare(`
    INSERT INTO recommender_llm_explanations (profile_id, content_key, model, score_delta, reason, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(profile_id, content_key) DO UPDATE SET
      model=excluded.model, score_delta=excluded.score_delta, reason=excluded.reason,
      expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `);

  let scored = 0;
  for (let offset = 0; offset < top40.length; offset += 10) {
    const batch = top40.slice(offset, offset + 10);
    const enriched = batch.map(i => {
      const key = contentKey(i);
      const v = vibes.get(key);
      return {
        key,
        title: i.title,
        year: i.year,
        runtime: i.durationMinutes,
        rating: i.communityRating ? Math.round(i.communityRating * 10) / 10 : undefined,
        genres: (i.genres || []).slice(0, 3),
        ...(v ? { mood: v.mood, pacing: v.pacing, vibes: v.vibes.slice(0, 4), ...(v.cognitiveLoad ? { load: v.cognitiveLoad } : {}), ...(v.hook ? { hook: v.hook } : {}) } : {}),
      };
    });
    const allowedKeys = new Set(enriched.map(e => e.key));
    const prompt = `You are a sharp personal film/TV critic reranking candidates for one viewer.
Viewer recent favorites: ${recentSummary}
${dossier ? `Taste Dossier: ${dossier.summary} Loves: ${dossier.loves.join(', ')}. Avoids: ${dossier.avoids.join(', ')}. Late-night load: ${dossier.lateNightPreference}, weekend load: ${dossier.weekendPreference}.` : ''}
${feedbackHist.hits.length ? `Past critic HITS viewer loved: ${feedbackHist.hits.join('; ')}` : ''}
${feedbackHist.misses.length ? `Past critic MISSES viewer ignored/disliked (learn from these!): ${feedbackHist.misses.join('; ')}` : ''}

Candidates (${enriched.length} total):
${JSON.stringify(enriched)}

Score ALL ${enriched.length} candidates — include EVERY candidate key exactly once inside the "scores" array.
For each entry provide:
- key: exact key string from Candidates
- adjustment: number in [-0.15, 0.15]
- bucket: ONE of "general", "light", "deep"
- reason: crisp 1-line viewer-specific reason
Return ONLY strict JSON object with top-level key "scores".`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 60_000,
      numPredict: 900,
      temperature: 0.15,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: now,
    });
    if (!res.ok) return { scored, pausedReason: res.pausedReason };
    if (!res.text) continue;

    let entries: Array<{ key?: unknown; adjustment?: unknown; bucket?: unknown; reason?: unknown }>;
    try {
      const parsed = JSON.parse(res.text);
      entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed?.scores) ? parsed.scores : [];
    } catch { continue; }

    for (const e of entries) {
      if (typeof e?.key !== 'string' || !allowedKeys.has(e.key)) continue;
      const adjRaw = Number(e.adjustment);
      if (!Number.isFinite(adjRaw)) continue;
      const delta = clamp(adjRaw, -0.15, 0.15);
      const bucketRaw = typeof e.bucket === 'string' ? e.bucket.toLowerCase().trim() : 'general';
      const bucket = ALLOWED_CRITIC_BUCKET.has(bucketRaw) ? bucketRaw : 'general';
      const reason = typeof e.reason === 'string' ? e.reason.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
      upsertV2.run(profileId, bucket, e.key, cfg.model, delta, reason, now + CRITIC_TTL_MS, now);
      upsertV1.run(profileId, e.key, cfg.model, delta, reason, now + CRITIC_TTL_MS, now);
      scored++;
    }
  }
  return { scored, pausedReason: null };
}

export function getProfileRichLlmAdjustments(
  profileId: string,
  keys: string[],
  context: ViewingContext | undefined,
  nowMs = Date.now(),
): Map<string, { delta: number; reason: string; bucket?: string }> {
  const out = new Map<string, { delta: number; reason: string; bucket?: string }>();
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return out;
  const db = ensureUltimateLlmTables();
  ensureLlmTables();
  const period = context?.period || 'evening';
  const device = context?.device || 'desktop';
  const day = new Date(nowMs).getDay();
  const wantLight = period === 'night' || device === 'mobile';
  const wantDeep = !wantLight && device === 'tv' && (period === 'evening' || day === 0 || day === 6);

  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const placeholders = chunk.map(() => '?').join(',');
    const v2Rows = db.prepare(`
      SELECT content_key, context_bucket, score_delta, reason
      FROM recommender_llm_critic_v2
      WHERE profile_id=? AND expires_at>? AND content_key IN (${placeholders})
      ORDER BY updated_at ASC
    `).all(profileId, nowMs, ...chunk) as Array<{ content_key: string; context_bucket: string; score_delta: number; reason: string }>;
    for (const r of v2Rows) {
      const ctxBonus = (wantLight && r.context_bucket === 'light') || (wantDeep && r.context_bucket === 'deep') ? 0.025 : 0;
      const cur = out.get(r.content_key);
      const nextDelta = clamp(r.score_delta + ctxBonus, -0.15, 0.18);
      if (!cur || ctxBonus > 0 || nextDelta > cur.delta) {
        out.set(r.content_key, { delta: nextDelta, reason: r.reason, bucket: r.context_bucket });
      }
    }

    const missing = chunk.filter(k => !out.has(k));
    if (missing.length) {
      const v1Rows = db.prepare(`
        SELECT content_key, score_delta, reason
        FROM recommender_llm_explanations
        WHERE profile_id=? AND expires_at>? AND content_key IN (${missing.map(() => '?').join(',')})
      `).all(profileId, nowMs, ...missing) as Array<{ content_key: string; score_delta: number; reason: string }>;
      for (const r of v1Rows) {
        out.set(r.content_key, { delta: r.score_delta, reason: r.reason });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Cross-Genre "Unexpected Bridges" Rows
// ---------------------------------------------------------------------------

interface StoredBridgeItem {
  key: string;
  reason: string;
}

export async function refreshProfileUnexpectedBridges(
  profileId: string,
  signals: RecommendationSignals,
  options?: { isKids?: boolean; fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ created: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { created: 0, pausedReason: 'LLM not configured' };
  const db = ensureUltimateLlmTables();
  ensureRetrievalTables();
  if (!tableExists(db, 'recommender_catalog')) return { created: 0, pausedReason: null };
  ensureLlmTables();

  const now = options?.nowMs ?? Date.now();
  const kids = options?.isKids ?? isProfileKids(profileId);
  const seeds = [...signals.ratedItems, ...signals.recentItems].slice(0, 12);
  const seenSeed = new Set<string>();
  const uniqueSeeds: MediaItem[] = [];
  for (const s of seeds) {
    const k = contentKey(s);
    if (seenSeed.has(k) || signals.blocked.has(k)) continue;
    seenSeed.add(k);
    uniqueSeeds.push(s);
    if (uniqueSeeds.length >= 5) break;
  }

  let created = 0;
  for (const seed of uniqueSeeds) {
    if (created >= 3) break;
    const seedKey = contentKey(seed);
    const fresh = db.prepare('SELECT 1 FROM recommender_llm_bridges WHERE profile_id=? AND seed_key=? AND expires_at>?').get(profileId, seedKey, now);
    if (fresh) continue;

    const primaryGenre = (seed.genres?.[0] || '').toLowerCase().trim();
    const catRows = db.prepare(`
      SELECT content_key, title, year, genres_json, overview, community_rating
      FROM recommender_catalog
      WHERE content_key <> ? AND length(overview) >= 40
      ORDER BY is_local DESC, COALESCE(community_rating, 0) DESC
      LIMIT 400
    `).all(seedKey) as Array<{ content_key: string; title: string; year: number | null; genres_json: string; overview: string; community_rating: number | null }>;

    const vibes = getTitleVibes([seedKey, ...catRows.map(r => r.content_key)]);
    const seedVibe = vibes.get(seedKey);
    const seedTagSet = new Set(seedVibe?.vibes || []);
    const gpuSims = gpuSimilarForSeed(seedKey, catRows.map(r => r.content_key));

    const pool = catRows
      .filter(r => {
        if (signals.blocked.has(r.content_key)) return false;
        let g: string[] = [];
        try { g = JSON.parse(r.genres_json || '[]') as string[]; } catch {}
        const pGenre = (g[0] || '').toLowerCase().trim();
        if (primaryGenre && pGenre === primaryGenre) return false; // Strictly cross-primary-genre!
        if (kids) {
          if (vibes.get(r.content_key)?.kidsWarning) return false;
          if (!catalogAllowedForProfile(r.content_key, profileId)) return false;
        }
        return true;
      })
      .map(r => {
        const v = vibes.get(r.content_key);
        const shared = v ? v.vibes.filter(t => seedTagSet.has(t)).length : 0;
        const sim = gpuSims.get(r.content_key) || 0;
        const rating = (r.community_rating || 6) / 10;
        return { r, v, score: sim * 2.0 + shared * 0.6 + rating * 0.4 };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 30);

    if (pool.length < 6) continue;
    const compact = pool.map(({ r, v }) => ({
      key: r.content_key,
      title: r.title,
      year: r.year,
      genres: (() => { try { return JSON.parse(r.genres_json || '[]') as string[]; } catch { return []; } })(),
      ...(v ? { mood: v.mood, vibes: v.vibes.slice(0, 3) } : {}),
    }));

    const prompt = `Viewer loved "${seed.title}" (${(seed.genres || []).join(', ')})${seedVibe ? ` [mood=${seedVibe.mood}, vibes=${seedVibe.vibes.join(', ')}]` : ''}.
Pick 6-10 surprising CROSS-GENRE thematic bridges from the candidates below that share the same deeper appeal (tone, tension, humanity, craft) even though their primary genre is different.

Candidates:
${JSON.stringify(compact)}

Return ONLY strict JSON:
{"rowTitle":"Unexpected Bridges from ${seed.title}","subtitle":"Short 1-line explanation of the shared thread","items":[{"key":"Movie:123","reason":"Crisp bridge reason"}]}`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 45_000,
      numPredict: 420,
      temperature: 0.25,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: now,
    });
    if (!res.ok) return { created, pausedReason: res.pausedReason };
    if (!res.text) continue;
    let parsed: { rowTitle?: unknown; subtitle?: unknown; items?: unknown };
    try { parsed = JSON.parse(res.text) as typeof parsed; } catch { continue; }
    const allowed = new Set(pool.map(p => p.r.content_key));
    const items: StoredBridgeItem[] = [];
    if (Array.isArray(parsed.items)) {
      for (const e of parsed.items as Array<{ key?: unknown; reason?: unknown }>) {
        if (typeof e?.key !== 'string' || !allowed.has(e.key) || items.some(i => i.key === e.key)) continue;
        items.push({ key: e.key, reason: typeof e.reason === 'string' ? e.reason.replace(/\s+/g, ' ').trim().slice(0, 140) : '' });
        if (items.length >= 10) break;
      }
    }
    if (items.length < 5) continue;
    const rowTitle = typeof parsed.rowTitle === 'string' && parsed.rowTitle.trim()
      ? parsed.rowTitle.replace(/\s+/g, ' ').trim().slice(0, 72)
      : `Unexpected Bridges from ${seed.title}`;
    const subtitle = typeof parsed.subtitle === 'string' ? parsed.subtitle.replace(/\s+/g, ' ').trim().slice(0, 140) : '';

    db.prepare(`
      INSERT INTO recommender_llm_bridges (profile_id, seed_key, seed_title, row_title, subtitle, items_json, model, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, seed_key) DO UPDATE SET
        seed_title=excluded.seed_title, row_title=excluded.row_title, subtitle=excluded.subtitle,
        items_json=excluded.items_json, model=excluded.model, expires_at=excluded.expires_at, updated_at=excluded.updated_at
    `).run(profileId, seedKey, seed.title, rowTitle, subtitle, JSON.stringify(items), cfg.model, now + WEEK_TTL_MS, now);
    created++;
  }
  return { created, pausedReason: null };
}

export function getProfileBridgeRows(
  profileId: string,
  rankedByKey: Map<string, MediaItem>,
  options: { isKids: boolean; blocked: Set<string>; watchedKeys?: Set<string>; nowMs?: number },
): RecommendationRow[] {
  try {
    const db = ensureUltimateLlmTables();
    const now = options.nowMs ?? Date.now();
    const rows = db.prepare(
      'SELECT seed_key, seed_title, row_title, items_json FROM recommender_llm_bridges WHERE profile_id=? AND expires_at>? ORDER BY updated_at DESC LIMIT 4',
    ).all(profileId, now) as Array<{ seed_key: string; seed_title: string; row_title: string; items_json: string }>;
    if (!rows.length) return [];

    const allStoredKeys: string[] = [];
    const parsedRows = rows.map(r => {
      let items: StoredBridgeItem[] = [];
      try { items = JSON.parse(r.items_json) as StoredBridgeItem[]; } catch {}
      for (const it of items) allStoredKeys.push(it.key);
      return { ...r, items };
    });
    const vibes = tableExists(db, 'recommender_llm_vibes') ? getTitleVibes(allStoredKeys) : new Map<string, TitleVibeEntry>();
    const missingKeys = allStoredKeys.filter(k => !rankedByKey.has(k));
    const hydrated = new Map<string, MediaItem>();
    if (missingKeys.length && tableExists(db, 'recommender_catalog')) {
      const catRows = db.prepare(`
        SELECT content_key, tmdb_id, media_type, title, year, genres_json, overview,
               community_rating, runtime_minutes, original_language, poster_url, backdrop_url, is_local
        FROM recommender_catalog WHERE content_key IN (${missingKeys.map(() => '?').join(',')})
      `).all(...missingKeys) as Array<Parameters<typeof catalogRowToMediaItem>[0]>;
      for (const r of catRows) hydrated.set(r.content_key, catalogRowToMediaItem(r, vibes.get(r.content_key)));
    }

    const out: RecommendationRow[] = [];
    for (const r of parsedRows) {
      if (out.length >= 2) break;
      const items: MediaItem[] = [];
      for (const entry of r.items) {
        if (options.blocked.has(entry.key) || options.watchedKeys?.has(entry.key)) continue;
        const vibe = vibes.get(entry.key);
        if (options.isKids) {
          if (vibe?.kidsWarning) continue;
          if (!catalogAllowedForProfile(entry.key, profileId)) continue;
        }
        const base = rankedByKey.get(entry.key) || hydrated.get(entry.key);
        if (!base) continue;
        items.push(entry.reason ? { ...base, aiReason: entry.reason } : base);
      }
      if (items.length >= 5) {
        out.push({
          id: `recommended-narrow-bridge-${slugify(r.seed_key)}`,
          title: r.row_title,
          purpose: 'personal',
          items,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 6. Editorial Micro-Row Naming & Misfit Pruning
// ---------------------------------------------------------------------------

export async function refreshEditorialRowCuration(
  profileId: string,
  candidateRows: RecommendationRow[],
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ curated: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { curated: 0, pausedReason: 'LLM not configured' };
  const db = ensureUltimateLlmTables();
  ensureLlmTables();
  const now = options?.nowMs ?? Date.now();

  const narrow = candidateRows.filter(r => r.id.startsWith('recommended-narrow-') && r.items.length >= 5);
  const freshIds = new Set(
    (db.prepare('SELECT row_id FROM recommender_llm_row_curation WHERE profile_id=? AND expires_at>?').all(profileId, now) as Array<{ row_id: string }>).map(x => x.row_id),
  );
  const todo = narrow.filter(r => !freshIds.has(r.id)).slice(0, 6);
  if (!todo.length) return { curated: 0, pausedReason: null };

  const dossier = getProfileTasteDossier(profileId);
  const allKeys = todo.flatMap(r => r.items.slice(0, 12).map(contentKey));
  const vibes = getTitleVibes(allKeys);
  const payload = todo.map(r => ({
    rowId: r.id,
    currentTitle: r.title,
    items: r.items.slice(0, 12).map(i => {
      const k = contentKey(i);
      const v = vibes.get(k);
      return {
        key: k,
        title: i.title,
        genres: (i.genres || []).slice(0, 2),
        ...(v ? { mood: v.mood, pacing: v.pacing, ...(v.hook ? { hook: v.hook } : {}) } : {}),
      };
    }),
  }));

  const prompt = `Act as a Netflix editorial curator. For each micro-row below, write a punchy, natural editorial title (max 7 words, no quotes or generic words like "Picks" repeated everywhere), a short subtitle, and optionally up to 3 item keys that clearly DO NOT fit the row's vibe.
${dossier ? `Viewer taste: ${dossier.summary}` : ''}

Rows:
${JSON.stringify(payload)}

Return ONLY strict JSON:
{"rows":[{"rowId":"...","editorialTitle":"...","subtitle":"...","dropKeys":["Movie:123"]}]}`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: 45_000,
    numPredict: 500,
    temperature: 0.3,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok) return { curated: 0, pausedReason: res.pausedReason };
  if (!res.text) return { curated: 0, pausedReason: null };

  let parsed: { rows?: unknown };
  try { parsed = JSON.parse(res.text) as { rows?: unknown }; } catch { return { curated: 0, pausedReason: null }; }
  if (!Array.isArray(parsed.rows)) return { curated: 0, pausedReason: null };

  const byId = new Map(todo.map(r => [r.id, r]));
  const upsert = db.prepare(`
    INSERT INTO recommender_llm_row_curation (profile_id, row_id, editorial_title, subtitle, drop_keys_json, model, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(profile_id, row_id) DO UPDATE SET
      editorial_title=excluded.editorial_title, subtitle=excluded.subtitle,
      drop_keys_json=excluded.drop_keys_json, model=excluded.model,
      expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `);

  let curated = 0;
  for (const entry of parsed.rows as Array<{ rowId?: unknown; editorialTitle?: unknown; subtitle?: unknown; dropKeys?: unknown }>) {
    if (typeof entry?.rowId !== 'string') continue;
    const row = byId.get(entry.rowId);
    if (!row) continue;
    const title = typeof entry.editorialTitle === 'string' && entry.editorialTitle.trim()
      ? entry.editorialTitle.replace(/\s+/g, ' ').trim().slice(0, 64)
      : row.title;
    const subtitle = typeof entry.subtitle === 'string' ? entry.subtitle.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const allowed = new Set(row.items.map(contentKey));
    const drops = Array.isArray(entry.dropKeys)
      ? [...new Set(entry.dropKeys.filter((k): k is string => typeof k === 'string' && allowed.has(k)))].slice(0, 3)
      : [];
    upsert.run(profileId, row.id, title, subtitle, JSON.stringify(drops), cfg.model, now + WEEK_TTL_MS, now);
    curated++;
  }
  return { curated, pausedReason: null };
}

export function applyEditorialRowCuration(
  profileId: string,
  rows: RecommendationRow[],
  nowMs = Date.now(),
): RecommendationRow[] {
  if (!rows.length) return rows;
  try {
    const db = ensureUltimateLlmTables();
    const rowIds = rows.map(r => r.id);
    const curatedRows = db.prepare(
      `SELECT row_id, editorial_title, drop_keys_json FROM recommender_llm_row_curation WHERE profile_id=? AND expires_at>? AND row_id IN (${rowIds.map(() => '?').join(',')})`,
    ).all(profileId, nowMs, ...rowIds) as Array<{ row_id: string; editorial_title: string; drop_keys_json: string }>;
    if (!curatedRows.length) return rows;
    const byId = new Map(curatedRows.map(c => [c.row_id, c]));
    return rows.map(row => {
      const c = byId.get(row.id);
      if (!c) return row;
      let drops: string[] = [];
      try { drops = JSON.parse(c.drop_keys_json) as string[]; } catch {}
      const dropSet = new Set(drops);
      const filtered = dropSet.size ? row.items.filter(item => !dropSet.has(contentKey(item))) : row.items;
      // Safety guard: never shrink a row below 5 items.
      const finalItems = filtered.length >= 5 ? filtered : row.items;
      return {
        ...row,
        title: c.editorial_title || row.title,
        items: finalItems,
      };
    });
  } catch {
    return rows;
  }
}

// ---------------------------------------------------------------------------
// 7. Multi-Profile "Watch Together" Blend
// ---------------------------------------------------------------------------

export function watchTogetherPairKey(profileA: string, profileB: string): string {
  return [profileA, profileB].sort().join('::');
}

function scoreSingleViewerLocal(
  item: {
    content_key: string; genres: string[]; community_rating: number | null;
    is_local: number; vibe?: TitleVibeEntry; gpuSim: number;
  },
  signals: RecommendationSignals,
  vibeWeights: Map<string, number>,
  moodWeights: Map<string, number>,
  maxGenreW: number,
  maxVibeW: number,
  maxMoodW: number,
): number {
  let gScore = 0;
  if (maxGenreW > 0 && item.genres.length) {
    gScore = clamp(Math.max(0, ...item.genres.map(g => signals.genreWeights.get(g.toLowerCase().trim()) || 0)) / maxGenreW, 0, 1);
  }
  let vScore = 0;
  if (item.vibe && maxVibeW > 0 && item.vibe.vibes.length) {
    const matched = item.vibe.vibes.reduce((acc, t) => acc + (vibeWeights.get(t) || 0), 0);
    vScore = clamp(matched / (maxVibeW * 2), 0, 1);
  }
  const mScore = item.vibe && maxMoodW > 0 ? clamp((moodWeights.get(item.vibe.mood) || 0) / maxMoodW, 0, 1) : 0;
  const ratingScore = item.community_rating ? clamp((item.community_rating - 5) / 5, 0, 1) : 0.4;
  const localBonus = item.is_local ? 0.08 : 0;
  return clamp(0.32 * gScore + 0.28 * item.gpuSim + 0.16 * vScore + 0.09 * mScore + 0.15 * ratingScore + localBonus, 0.01, 1);
}

function buildVibeMoodMaps(signals: RecommendationSignals, vibeMap: Map<string, TitleVibeEntry>) {
  const vibeWeights = new Map<string, number>();
  const moodWeights = new Map<string, number>();
  signals.recentItems.slice(0, 40).forEach((item, idx) => {
    const v = vibeMap.get(contentKey(item));
    if (!v) return;
    const w = 1 / (1 + idx * 0.15);
    if (v.mood) moodWeights.set(v.mood, (moodWeights.get(v.mood) || 0) + w);
    for (const tag of v.vibes) vibeWeights.set(tag, (vibeWeights.get(tag) || 0) + w);
  });
  return {
    vibeWeights,
    moodWeights,
    maxVibeW: Math.max(0, ...vibeWeights.values()),
    maxMoodW: Math.max(0, ...moodWeights.values()),
  };
}

export function computeWatchTogetherBlend(
  profileA: string,
  profileB: string,
  options: { limit?: number; nowMs?: number } = {},
): { pairKey: string; title: string; profiles: [string, string]; items: MediaItem[]; aiCurated: boolean } {
  const pairKey = watchTogetherPairKey(profileA, profileB);
  const limit = Math.max(1, Math.min(30, options.limit ?? 15));
  const now = options.nowMs ?? Date.now();
  const db = ensureUltimateLlmTables();
  const profilesList = readState<UserProfile[]>('profiles', []);
  const recA = profilesList.find(p => p.id === profileA || p.historyUserId === profileA);
  const recB = profilesList.find(p => p.id === profileB || p.historyUserId === profileB);
  const kidsA = Boolean(recA && isKids(recA));
  const kidsB = Boolean(recB && isKids(recB));
  const enforceKids = kidsA || kidsB;
  const kidsProfileId = kidsA ? profileA : profileB;
  const defaultTitle = recA?.name && recB?.name ? `Watch Together: ${recA.name} & ${recB.name}` : 'Watch Together';

  if (!tableExists(db, 'recommender_catalog')) {
    return { pairKey, title: defaultTitle, profiles: [profileA, profileB], items: [], aiCurated: false };
  }

  const sigA = recommendationSignals(profileA);
  const sigB = recommendationSignals(profileB);
  const blockedEither = new Set([...sigA.blocked, ...sigB.blocked]);
  const watchedA = new Set(sigA.recentItems.map(contentKey));
  const watchedB = new Set(sigB.recentItems.map(contentKey));

  const catRows = db.prepare(`
    SELECT content_key, tmdb_id, media_type, title, year, genres_json, overview,
           community_rating, runtime_minutes, original_language, poster_url, backdrop_url, is_local
    FROM recommender_catalog
    WHERE length(overview) >= 40
    ORDER BY is_local DESC, COALESCE(community_rating, 0) DESC, updated_at DESC
    LIMIT 600
  `).all() as Array<Parameters<typeof catalogRowToMediaItem>[0]>;

  const allKeys = [
    ...catRows.map(r => r.content_key),
    ...sigA.recentItems.slice(0, 40).map(contentKey),
    ...sigB.recentItems.slice(0, 40).map(contentKey),
  ];
  const vibeMap = tableExists(db, 'recommender_llm_vibes') ? getTitleVibes(allKeys) : new Map<string, TitleVibeEntry>();
  const vmA = buildVibeMoodMaps(sigA, vibeMap);
  const vmB = buildVibeMoodMaps(sigB, vibeMap);
  const maxGenreA = Math.max(0, ...sigA.genreWeights.values());
  const maxGenreB = Math.max(0, ...sigB.genreWeights.values());
  const catKeys = catRows.map(r => r.content_key);
  const gpuA = gpuSemanticScoresForProfile(sigA, catKeys);
  const gpuB = gpuSemanticScoresForProfile(sigB, catKeys);

  const cachedAi = db.prepare(
    'SELECT row_title, items_json FROM recommender_llm_watch_together WHERE pair_key=? AND expires_at>?',
  ).get(pairKey, now) as { row_title: string; items_json: string } | undefined;
  const aiReasons = new Map<string, string>();
  const aiOrder = new Map<string, number>();
  if (cachedAi) {
    try {
      const parsed = JSON.parse(cachedAi.items_json) as StoredBridgeItem[];
      parsed.forEach((p, idx) => {
        aiOrder.set(p.key, idx);
        if (p.reason) aiReasons.set(p.key, p.reason);
      });
    } catch {}
  }

  const scored: Array<{ item: MediaItem; score: number }> = [];
  for (const r of catRows) {
    if (blockedEither.has(r.content_key)) continue;
    const vibe = vibeMap.get(r.content_key);
    if (enforceKids) {
      if (vibe?.kidsWarning) continue;
      if (!catalogAllowedForProfile(r.content_key, kidsProfileId)) continue;
    }
    let genres: string[] = [];
    try { genres = JSON.parse(r.genres_json || '[]') as string[]; } catch {}
    const sA = scoreSingleViewerLocal(
      { content_key: r.content_key, genres, community_rating: r.community_rating, is_local: r.is_local, vibe, gpuSim: gpuA.get(r.content_key) || 0 },
      sigA, vmA.vibeWeights, vmA.moodWeights, maxGenreA, vmA.maxVibeW, vmA.maxMoodW,
    );
    const sB = scoreSingleViewerLocal(
      { content_key: r.content_key, genres, community_rating: r.community_rating, is_local: r.is_local, vibe, gpuSim: gpuB.get(r.content_key) || 0 },
      sigB, vmB.vibeWeights, vmB.moodWeights, maxGenreB, vmB.maxVibeW, vmB.maxMoodW,
    );
    let blend = (2 * sA * sB) / (sA + sB + 1e-6);
    if (watchedA.has(r.content_key) && watchedB.has(r.content_key)) blend *= 0.35;
    else if (watchedA.has(r.content_key) || watchedB.has(r.content_key)) blend *= 0.7;
    if (aiOrder.has(r.content_key)) {
      blend += 0.25 - Math.min(0.15, (aiOrder.get(r.content_key) || 0) * 0.015);
    }
    const baseItem = catalogRowToMediaItem(r, vibe);
    const aiReason = aiReasons.get(r.content_key);
    scored.push({
      score: blend,
      item: {
        ...baseItem,
        matchPercentage: Math.round(clamp(55 + blend * 44, 55, 99)),
        ...(aiReason ? { aiReason } : {}),
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    pairKey,
    title: cachedAi?.row_title || defaultTitle,
    profiles: [profileA, profileB],
    items: scored.slice(0, limit).map(s => s.item),
    aiCurated: Boolean(cachedAi && aiOrder.size > 0),
  };
}

export async function refreshWatchTogetherForPair(
  profileA: string,
  profileB: string,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; force?: boolean },
): Promise<{ updated: boolean; pausedReason?: string }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { updated: false, pausedReason: 'LLM not configured' };
  const pairKey = watchTogetherPairKey(profileA, profileB);
  const now = options?.nowMs ?? Date.now();
  const db = ensureUltimateLlmTables();
  if (!options?.force) {
    const fresh = db.prepare('SELECT 1 FROM recommender_llm_watch_together WHERE pair_key=? AND expires_at>?').get(pairKey, now);
    if (fresh) return { updated: false };
  }

  const blend = computeWatchTogetherBlend(profileA, profileB, { limit: 25, nowMs: now });
  if (blend.items.length < 5) return { updated: false };

  const profilesList = readState<UserProfile[]>('profiles', []);
  const nameA = profilesList.find(p => p.id === profileA || p.historyUserId === profileA)?.name || 'Viewer A';
  const nameB = profilesList.find(p => p.id === profileB || p.historyUserId === profileB)?.name || 'Viewer B';
  const dossierA = getProfileTasteDossier(profileA);
  const dossierB = getProfileTasteDossier(profileB);
  const candidates = blend.items.map(i => ({
    key: contentKey(i),
    title: i.title,
    year: i.year,
    genres: (i.genres || []).slice(0, 3),
    ...(i.mood ? { mood: i.mood } : {}),
    ...(i.vibes?.length ? { vibes: i.vibes.slice(0, 3) } : {}),
  }));

  const prompt = `Curate a movie-night "Watch Together" consensus list for ${nameA} and ${nameB}.
${nameA} taste: ${dossierA ? `${dossierA.summary} Loves: ${dossierA.loves.join(', ')}. Avoids: ${dossierA.avoids.join(', ')}.` : 'Use candidate overlap.'}
${nameB} taste: ${dossierB ? `${dossierB.summary} Loves: ${dossierB.loves.join(', ')}. Avoids: ${dossierB.avoids.join(', ')}.` : 'Use candidate overlap.'}

Candidates:
${JSON.stringify(candidates)}

Pick the best 10 titles BOTH will genuinely enjoy, write a catchy row title, and give a short joint reason for each.
Return ONLY strict JSON:
{"rowTitle":"...","items":[{"key":"Movie:123","reason":"Why both will enjoy it"}]}`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: 45_000,
    numPredict: 450,
    temperature: 0.2,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok || !res.text) return { updated: false, pausedReason: res.pausedReason || undefined };
  let parsed: { rowTitle?: unknown; items?: unknown };
  try { parsed = JSON.parse(res.text) as typeof parsed; } catch { return { updated: false }; }
  const allowed = new Set(candidates.map(c => c.key));
  const items: StoredBridgeItem[] = [];
  if (Array.isArray(parsed.items)) {
    for (const e of parsed.items as Array<{ key?: unknown; reason?: unknown }>) {
      if (typeof e?.key !== 'string' || !allowed.has(e.key) || items.some(i => i.key === e.key)) continue;
      items.push({ key: e.key, reason: typeof e.reason === 'string' ? e.reason.replace(/\s+/g, ' ').trim().slice(0, 140) : '' });
      if (items.length >= 10) break;
    }
  }
  if (items.length < 5) return { updated: false };
  const rowTitle = typeof parsed.rowTitle === 'string' && parsed.rowTitle.trim()
    ? parsed.rowTitle.replace(/\s+/g, ' ').trim().slice(0, 72)
    : `Watch Together: ${nameA} & ${nameB}`;
  const [pA, pB] = [profileA, profileB].sort();
  db.prepare(`
    INSERT INTO recommender_llm_watch_together (pair_key, profile_a, profile_b, row_title, items_json, model, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pair_key) DO UPDATE SET
      row_title=excluded.row_title, items_json=excluded.items_json, model=excluded.model,
      expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `).run(pairKey, pA, pB, rowTitle, JSON.stringify(items), cfg.model, now + WEEK_TTL_MS, now);
  return { updated: true };
}
