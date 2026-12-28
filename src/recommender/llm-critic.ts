import { stateDatabase } from '@/state/database';
import type { MediaItem } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { checkHostHeadroom } from './host-guard';
import {
  getWolState,
  isRemoteLlmLikelyAsleep,
  isRemoteLlmRecentlyReachable,
  probeRemoteLlm,
  recordRemoteLlmReachable,
  recordRemoteLlmUnreachable,
  wolConfig,
  wolStatus,
} from './llm-wol';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const ALLOWED_PACING = new Set(['slow-burn', 'measured', 'brisk', 'relentless']);
const ALLOWED_MOOD = new Set(['cozy', 'uplifting', 'witty', 'tense', 'bleak', 'surreal', 'thrilling', 'emotional', 'reflective', 'playful']);
const GENERIC_GENRES = new Set([
  'action', 'adventure', 'animation', 'comedy', 'crime', 'documentary', 'drama',
  'family', 'fantasy', 'history', 'horror', 'music', 'mystery', 'romance',
  'science fiction', 'sci-fi', 'scifi', 'thriller', 'war', 'western',
  'tv movie', 'kids', 'news', 'reality', 'soap', 'talk', 'movie', 'series', 'tv', 'film',
]);

let remoteBackoffUntil = 0;
let remoteBackoffSetAt = 0;

function setRemoteBackoff(now: number, durationMs = 60_000): void {
  remoteBackoffSetAt = now;
  remoteBackoffUntil = now + durationMs;
}

function isRemoteBackoffActive(now: number, wolEnabled: boolean): boolean {
  if (now >= remoteBackoffUntil) return false;
  if (wolEnabled && getWolState().lastReachableAt > remoteBackoffSetAt) {
    remoteBackoffUntil = 0;
    remoteBackoffSetAt = 0;
    return false;
  }
  return true;
}

export function clearRemoteLlmBackoff(): void {
  remoteBackoffUntil = 0;
  remoteBackoffSetAt = 0;
}

export function resetRemoteLlmBackoffForTests(): void {
  remoteBackoffUntil = 0;
  remoteBackoffSetAt = 0;
}

export function isRemoteLlmUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host !== '0.0.0.0';
  } catch {
    return false;
  }
}

export function isRemoteLlmAvailable(nowMs = Date.now()): boolean {
  const cfg = llmConfig();
  if (!cfg.configured || !isRemoteLlmUrl(cfg.url)) return false;
  const wolEnabled = wolConfig().enabled;
  if (isRemoteBackoffActive(nowMs, wolEnabled)) return false;
  if (wolEnabled && isRemoteLlmLikelyAsleep(nowMs, 60_000)) return false;
  return true;
}

export function ensureLlmTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_llm_vibes (
        content_key TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        vibes_json TEXT NOT NULL,
        pacing TEXT NOT NULL,
        mood TEXT NOT NULL,
        kids_warning INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recommender_llm_explanations (
        profile_id TEXT NOT NULL,
        content_key TEXT NOT NULL,
        model TEXT NOT NULL,
        score_delta REAL NOT NULL,
        reason TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, content_key)
      );
    `);
    const cols = db.prepare('PRAGMA table_info(recommender_llm_vibes)').all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'kids_warning')) {
      db.exec('ALTER TABLE recommender_llm_vibes ADD COLUMN kids_warning INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some(c => c.name === 'cognitive_load')) {
      db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN cognitive_load TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some(c => c.name === 'ending_type')) {
      db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN ending_type TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some(c => c.name === 'hook')) {
      db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN hook TEXT NOT NULL DEFAULT ''");
    }
    ready.add(db);
  }
  return db;
}

export function llmConfig() {
  const url = (process.env.RECOMMENDER_LLM_URL || '').trim().replace(/\/+$/, '');
  const model = (process.env.RECOMMENDER_LLM_MODEL || 'qwen2.5:3b').trim();
  const provider: 'ollama' | 'openai' = process.env.RECOMMENDER_LLM_PROVIDER === 'openai' ? 'openai' : 'ollama';
  return { url, model, provider, configured: Boolean(url) };
}

export async function unloadLlmModel(fetchFn: typeof fetch = fetch): Promise<void> {
  const cfg = llmConfig();
  if (!cfg.configured || cfg.provider !== 'ollama' || isRemoteLlmUrl(cfg.url)) return;
  try {
    await fetchFn(`${cfg.url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, prompt: '', keep_alive: 0 }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Unload failures must never interrupt worker loops.
  }
}

export async function unloadRemoteLlmModel(model?: string, fetchFn: typeof fetch = fetch): Promise<void> {
  const cfg = llmConfig();
  if (!cfg.configured || cfg.provider !== 'ollama' || !isRemoteLlmUrl(cfg.url)) return;
  const targetModel = (model || cfg.model).trim();
  if (!targetModel) return;
  try {
    await fetchFn(`${cfg.url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: targetModel, prompt: '', keep_alive: 0 }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Unload failures must never interrupt worker loops.
  }
}

export interface LlmGenerateOptions {
  timeoutMs?: number;
  numPredict?: number;
  temperature?: number;
  keepAlive?: string;
  fastFail?: boolean;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
  telemetryFile?: string;
  nowMs?: number;
  threads?: number;
}

export async function llmGenerateJson(
  prompt: string,
  options?: LlmGenerateOptions,
): Promise<{ ok: boolean; text: string | null; pausedReason: string | null; remote: boolean; memUsedPercent: number }> {
  const cfg = llmConfig();
  if (!cfg.configured) {
    return { ok: false, text: null, pausedReason: 'LLM not configured', remote: false, memUsedPercent: 0 };
  }
  const remote = isRemoteLlmUrl(cfg.url);
  const wolEnabled = remote && wolConfig().enabled;
  const now = options?.nowMs ?? Date.now();
  const fetchFn = options?.fetchFn ?? fetch;
  let threads = options?.threads ?? 2;
  let memUsedPercent = 0;

  if (remote) {
    if (isRemoteBackoffActive(now, wolEnabled)) {
      return { ok: false, text: null, pausedReason: 'Remote LLM offline backoff', remote: true, memUsedPercent: 0 };
    }
    if (wolEnabled && isRemoteLlmLikelyAsleep(now, 60_000)) {
      return { ok: false, text: null, pausedReason: 'Remote LLM asleep', remote: true, memUsedPercent: 0 };
    }
    if (wolEnabled && options?.fastFail && !isRemoteLlmRecentlyReachable(now, 60_000)) {
      const reachable = await probeRemoteLlm({ fetchFn, timeoutMs: options.probeTimeoutMs ?? 400, nowMs: now });
      if (!reachable) {
        setRemoteBackoff(now, 60_000);
        return { ok: false, text: null, pausedReason: 'Remote LLM asleep', remote: true, memUsedPercent: 0 };
      }
    }
  } else {
    const admission = checkHostHeadroom('llm', now, { telemetryFile: options?.telemetryFile });
    if (!admission.allowed) {
      return { ok: false, text: null, pausedReason: admission.reason, remote: false, memUsedPercent: admission.snapshot?.memUsedPercent ?? 0 };
    }
    threads = options?.threads ?? admission.recommendedThreads;
    memUsedPercent = admission.snapshot?.memUsedPercent ?? 0;
  }

  const timeoutMs = options?.timeoutMs ?? (remote ? 45_000 : 30_000);
  const temperature = options?.temperature ?? 0.15;
  const numPredict = options?.numPredict ?? 140;

  try {
    if (cfg.provider === 'openai') {
      const res = await fetchFn(`${cfg.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          temperature,
          max_tokens: numPredict,
          messages: [
            { role: 'system', content: 'Respond with strict JSON only. No markdown fences or commentary.' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        if (remote) setRemoteBackoff(now, 60_000);
        if (wolEnabled) recordRemoteLlmUnreachable(now);
        return { ok: false, text: null, pausedReason: `LLM HTTP ${res.status}`, remote, memUsedPercent };
      }
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      clearRemoteLlmBackoff();
      if (wolEnabled) recordRemoteLlmReachable(now);
      return { ok: true, text: data.choices?.[0]?.message?.content ?? null, pausedReason: null, remote, memUsedPercent };
    }

    const ollamaOptions: Record<string, number> = { temperature, num_predict: numPredict };
    if (!remote) ollamaOptions.num_thread = Math.max(1, threads);

    const res = await fetchFn(`${cfg.url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        prompt,
        format: 'json',
        stream: false,
        keep_alive: options?.keepAlive ?? (remote ? '10m' : '2m'),
        options: ollamaOptions,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (remote) setRemoteBackoff(now, 60_000);
      if (wolEnabled) recordRemoteLlmUnreachable(now);
      return { ok: false, text: null, pausedReason: `LLM HTTP ${res.status}`, remote, memUsedPercent };
    }
    const data = await res.json() as { response?: string };
    clearRemoteLlmBackoff();
    if (wolEnabled) recordRemoteLlmReachable(now);
    return { ok: true, text: data.response ?? null, pausedReason: null, remote, memUsedPercent };
  } catch {
    if (remote) setRemoteBackoff(now, 60_000);
    if (wolEnabled) recordRemoteLlmUnreachable(now);
    return { ok: false, text: null, pausedReason: 'LLM request failed', remote, memUsedPercent };
  }
}

const ALLOWED_COGNITIVE_LOAD = new Set(['light', 'medium', 'heavy']);
const ALLOWED_ENDING_TYPE = new Set(['standalone', 'cliffhanger', 'anthology', 'completed-series', 'ongoing']);

export interface TitleVibeEntry {
  vibes: string[];
  pacing: string;
  mood: string;
  kidsWarning: boolean;
  cognitiveLoad?: 'light' | 'medium' | 'heavy';
  endingType?: string;
  hook?: string;
}

export function getTitleVibes(keys: string[]): Map<string, TitleVibeEntry> {
  const out = new Map<string, TitleVibeEntry>();
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return out;
  const db = ensureLlmTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT content_key, vibes_json, pacing, mood, kids_warning, cognitive_load, ending_type, hook FROM recommender_llm_vibes WHERE content_key IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{
      content_key: string; vibes_json: string; pacing: string; mood: string;
      kids_warning: number; cognitive_load: string; ending_type: string; hook: string;
    }>;
    for (const r of rows) {
      let vibes: string[] = [];
      try { vibes = JSON.parse(r.vibes_json) as string[]; } catch {}
      const cog = ALLOWED_COGNITIVE_LOAD.has(r.cognitive_load) ? (r.cognitive_load as 'light' | 'medium' | 'heavy') : undefined;
      out.set(r.content_key, {
        vibes,
        pacing: r.pacing,
        mood: r.mood,
        kidsWarning: Boolean(r.kids_warning),
        ...(cog ? { cognitiveLoad: cog } : {}),
        ...(r.ending_type ? { endingType: r.ending_type } : {}),
        ...(r.hook ? { hook: r.hook } : {}),
      });
    }
  }
  return out;
}

export function getKidsWarnedKeys(): Set<string> {
  const db = ensureLlmTables();
  const rows = db.prepare('SELECT content_key FROM recommender_llm_vibes WHERE kids_warning = 1').all() as Array<{ content_key: string }>;
  return new Set(rows.map(r => r.content_key));
}

export function getProfileLlmAdjustments(
  profileId: string,
  keys: string[],
  nowMs = Date.now(),
): Map<string, { delta: number; reason: string }> {
  const out = new Map<string, { delta: number; reason: string }>();
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return out;
  const db = ensureLlmTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT content_key, score_delta, reason FROM recommender_llm_explanations
       WHERE profile_id=? AND expires_at>? AND content_key IN (${chunk.map(() => '?').join(',')})`,
    ).all(profileId, nowMs, ...chunk) as Array<{ content_key: string; score_delta: number; reason: string }>;
    for (const r of rows) {
      out.set(r.content_key, { delta: r.score_delta, reason: r.reason });
    }
  }
  return out;
}

function sanitizeVibes(rawVibes: unknown, genres: string[]): string[] {
  if (!Array.isArray(rawVibes)) return [];
  const genreSet = new Set([...GENERIC_GENRES, ...genres.map(g => g.toLowerCase().trim())]);
  const cleaned = [...new Set(
    rawVibes
      .filter((v): v is string => typeof v === 'string')
      .map(v => v.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, ' ').slice(0, 28))
      .filter(Boolean),
  )];
  const specific = cleaned.filter(v => !genreSet.has(v));
  return (specific.length >= 2 ? specific : cleaned).slice(0, 5);
}

/**
 * Tags untagged catalog titles with Netflix-style vibes, pacing, mood, and kids_warning.
 * For local URLs, pre-checks Proxmox whole-node headroom BEFORE every item and immediately
 * unloads the LLM (`keep_alive: 0`) if host contention appears mid-batch.
 * For remote LAN GPU URLs, bypasses Proxmox host checks and uses unreachable backoff.
 */
export async function warmLlmVibeStep(
  limit = 2,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ tagged: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { tagged: 0, pausedReason: 'LLM not configured' };
  const remote = isRemoteLlmUrl(cfg.url);
  const fetchFn = options?.fetchFn ?? fetch;
  const db = ensureLlmTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_catalog'").get()) {
    return { tagged: 0, pausedReason: null };
  }

  const candidates = db.prepare(`
    SELECT c.content_key, c.title, c.year, c.genres_json, c.overview
    FROM recommender_catalog c
    LEFT JOIN recommender_llm_vibes v ON v.content_key=c.content_key
    WHERE v.content_key IS NULL AND length(c.overview)>=40
    ORDER BY c.is_local DESC, COALESCE(c.community_rating, 0) DESC, c.updated_at DESC
    LIMIT ?
  `).all(Math.max(1, limit)) as Array<{ content_key: string; title: string; year: number | null; genres_json: string; overview: string }>;

  if (!candidates.length) return { tagged: 0, pausedReason: null };

  let tagged = 0;
  let lastMemUsedPct = 0;
  const upsert = db.prepare(`
    INSERT INTO recommender_llm_vibes (content_key, model, vibes_json, pacing, mood, kids_warning, cognitive_load, ending_type, hook, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(content_key) DO UPDATE SET
      model=excluded.model, vibes_json=excluded.vibes_json, pacing=excluded.pacing, mood=excluded.mood,
      kids_warning=excluded.kids_warning, cognitive_load=excluded.cognitive_load,
      ending_type=excluded.ending_type, hook=excluded.hook, updated_at=excluded.updated_at
  `);

  for (const item of candidates) {
    const now = options?.nowMs ?? Date.now();
    let genres: string[] = [];
    try { genres = JSON.parse(item.genres_json || '[]') as string[]; } catch {}
    const yearPart = item.year ? ` (${item.year})` : '';
    const plot = item.overview.replace(/\s+/g, ' ').trim().slice(0, 600);
    const prompt = `Tag this title:
Title: ${item.title}${yearPart}
Genres: ${genres.join(', ') || 'Unknown'}
Plot: ${plot}

Return ONLY strict JSON with keys vibes, pacing, mood, kids_warning, cognitive_load, ending_type, hook:
- vibes: JSON array of 5 specific lowercase 1-3 word viewer vibe tags derived strictly from THIS title's plot and tone (no generic genre repeats like drama/comedy/action, and no mood repeats)
- pacing: choose exactly ONE from [slow-burn, measured, brisk, relentless]
- mood: choose exactly ONE from [cozy, uplifting, witty, tense, bleak, surreal, thrilling, emotional, reflective, playful]
- kids_warning: true ONLY if the plot contains mature/disturbing themes, horror, graphic violence, or adult humor unsuitable for children under 12, otherwise false
- cognitive_load: choose exactly ONE from [light, medium, heavy]
- ending_type: choose exactly ONE from [standalone, cliffhanger, anthology, completed-series, ongoing]
- hook: crisp 8-14 word spoiler-free viewer pitch (<= 120 chars)`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 45_000,
      numPredict: 190,
      temperature: 0.15,
      keepAlive: remote ? '5m' : '2m',
      fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: now,
    });

    if (!res.ok) {
      if (!remote && tagged > 0) await unloadLlmModel(fetchFn);
      return { tagged, pausedReason: res.pausedReason };
    }
    lastMemUsedPct = res.memUsedPercent;
    if (!res.text) continue;

    let parsed: { vibes?: unknown; pacing?: unknown; mood?: unknown; kids_warning?: unknown; cognitive_load?: unknown; ending_type?: unknown; hook?: unknown };
    try { parsed = JSON.parse(res.text) as typeof parsed; } catch { continue; }

    const vibes = sanitizeVibes(parsed.vibes, genres);
    const pacingCandidates = typeof parsed.pacing === 'string' ? parsed.pacing.toLowerCase().split(/[|,;/]+/).map(s => s.trim()) : [];
    const moodCandidates = typeof parsed.mood === 'string' ? parsed.mood.toLowerCase().split(/[|,;/]+/).map(s => s.trim()) : [];
    const pacing = pacingCandidates.find(p => ALLOWED_PACING.has(p)) || 'measured';
    const mood = moodCandidates.find(m => ALLOWED_MOOD.has(m)) || 'reflective';
    const kidsWarning = parsed.kids_warning === true || parsed.kids_warning === 1 ? 1 : 0;
    const cogRaw = typeof parsed.cognitive_load === 'string' ? parsed.cognitive_load.toLowerCase().trim() : '';
    const cognitiveLoad = ALLOWED_COGNITIVE_LOAD.has(cogRaw) ? cogRaw : '';
    const endRaw = typeof parsed.ending_type === 'string' ? parsed.ending_type.toLowerCase().trim() : '';
    const endingType = ALLOWED_ENDING_TYPE.has(endRaw) ? endRaw : '';
    const hook = typeof parsed.hook === 'string' ? parsed.hook.replace(/\s+/g, ' ').trim().slice(0, 120) : '';

    upsert.run(item.content_key, cfg.model, JSON.stringify(vibes), pacing, mood, kidsWarning, cognitiveLoad, endingType, hook, now);
    tagged++;
  }

  if (!remote && lastMemUsedPct > 65) {
    await unloadLlmModel(fetchFn);
  }
  return { tagged, pausedReason: null };
}

/**
 * Re-scores up to 20 candidate titles for a profile using the LLM critic
 * (bounded delta in [-0.15, +0.15], cached 72h).
 */
export async function runLlmCriticForProfile(
  profileId: string,
  candidates: MediaItem[],
  signals: RecommendationSignals,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ scored: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { scored: 0, pausedReason: 'LLM not configured' };
  const remote = isRemoteLlmUrl(cfg.url);
  const fetchFn = options?.fetchFn ?? fetch;
  const now = options?.nowMs ?? Date.now();

  const recentSummary = signals.recentItems.slice(0, 10)
    .map(i => `${i.title} (${(i.genres || []).slice(0, 2).join('/')})`).join('; ');
  const candList = candidates.slice(0, 20).map(i => ({
    key: contentKey(i),
    title: i.title,
    year: i.year,
    genres: (i.genres || []).slice(0, 3),
  }));
  if (!candList.length || !recentSummary) return { scored: 0, pausedReason: null };

  const prompt = `Viewer recently enjoyed: ${recentSummary}.
Score ALL ${candList.length} candidates — include EVERY candidate key exactly once inside the "scores" array.
For each entry provide:
- key: exact key string from Candidates
- adjustment: small number in [-0.15, 0.15]
- reason: short honest 1-line reason
Candidates: ${JSON.stringify(candList)}
Return ONLY strict JSON object with top-level key "scores".`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: 60_000,
    numPredict: 900,
    temperature: 0.15,
    fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok) return { scored: 0, pausedReason: res.pausedReason };
  if (!res.text) return { scored: 0, pausedReason: 'Empty LLM response' };

  let entries: Array<{ key?: unknown; adjustment?: unknown; reason?: unknown }>;
  try {
    const parsed = JSON.parse(res.text);
    entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed?.scores) ? parsed.scores : [];
  } catch {
    return { scored: 0, pausedReason: 'Invalid LLM JSON' };
  }

  const allowedKeys = new Set(candList.map(c => c.key));
  const db = ensureLlmTables();
  const upsert = db.prepare(`
    INSERT INTO recommender_llm_explanations (profile_id, content_key, model, score_delta, reason, expires_at, updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(profile_id, content_key) DO UPDATE SET
      model=excluded.model, score_delta=excluded.score_delta, reason=excluded.reason, expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `);

  let scored = 0;
  for (const e of entries) {
    if (typeof e?.key !== 'string' || !allowedKeys.has(e.key)) continue;
    const adjRaw = Number(e.adjustment);
    if (!Number.isFinite(adjRaw)) continue;
    const delta = Math.max(-0.15, Math.min(0.15, adjRaw));
    const reason = typeof e.reason === 'string' ? e.reason.trim().slice(0, 140) : '';
    upsert.run(profileId, e.key, cfg.model, delta, reason, now + 3 * 86_400_000, now);
    scored++;
  }

  if (!remote && res.memUsedPercent > 65) {
    await unloadLlmModel(fetchFn);
  }
  return { scored, pausedReason: null };
}

export function llmCriticStatus(nowMs = Date.now()) {
  const cfg = llmConfig();
  const remoteHost = isRemoteLlmUrl(cfg.url);
  const remoteAvail = remoteHost ? isRemoteLlmAvailable(nowMs) : undefined;
  const db = ensureLlmTables();
  const taggedTitles = Number((db.prepare('SELECT COUNT(*) n FROM recommender_llm_vibes').get() as { n: number } | undefined)?.n || 0);
  const kidsWarnedTitles = Number((db.prepare('SELECT COUNT(*) n FROM recommender_llm_vibes WHERE kids_warning = 1').get() as { n: number } | undefined)?.n || 0);
  const cachedExplanations = Number(
    (db.prepare('SELECT COUNT(*) n FROM recommender_llm_explanations WHERE expires_at>?').get(nowMs) as { n: number } | undefined)?.n || 0,
  );
  const countTable = (name: string, where = '', params: Array<number | string> = []) => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) return 0;
    return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${name}${where ? ` WHERE ${where}` : ''}`).get(...params) as { n: number } | undefined)?.n || 0);
  };
  const richVibesTagged = Number(
    (db.prepare("SELECT COUNT(*) n FROM recommender_llm_vibes WHERE cognitive_load <> ''").get() as { n: number } | undefined)?.n || 0,
  );
  return {
    configured: cfg.configured,
    model: cfg.model,
    provider: cfg.provider,
    remoteHost,
    remoteAvailable: remoteAvail,
    taggedTitles,
    kidsWarnedTitles,
    cachedExplanations,
    ultimate: {
      tasteDossiers: countTable('recommender_llm_taste_profiles'),
      gpuEmbeddings: countTable('recommender_gpu_embeddings'),
      richVibesTagged,
      criticV2Active: countTable('recommender_llm_critic_v2', 'expires_at > ?', [nowMs]),
      bridgesActive: countTable('recommender_llm_bridges', 'expires_at > ?', [nowMs]),
      curatedRowsActive: countTable('recommender_llm_row_curation', 'expires_at > ?', [nowMs]),
      watchTogetherPairs: countTable('recommender_llm_watch_together', 'expires_at > ?', [nowMs]),
    },
    hostAdmission: remoteHost
      ? { allowed: Boolean(remoteAvail), source: 'remote-lan' as const, reason: remoteAvail ? 'Remote GPU LLM enabled' : 'Remote LLM offline or asleep', recommendedThreads: 0 }
      : checkHostHeadroom('llm', nowMs),
    wol: wolStatus(nowMs),
  };
}
