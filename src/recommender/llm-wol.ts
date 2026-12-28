import dgram from 'node:dgram';
import fs from 'node:fs';
import { stateDatabase } from '@/state/database';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const SAFE_ARTWORK_PATH_RE = /^\/[a-zA-Z0-9]+\.(jpg|png|webp)$/;
const TMDB_ARTWORK_RE = /\/t\/p\/[^/]+(\/[a-zA-Z0-9]+\.(?:jpg|png|webp))/;

export const DEFAULT_BACKFILL_PID_FILE = '/tmp/llm-vibe-backfill.pid';

export interface WolConfig {
  enabled: boolean;
  mac: string;
  broadcast: string;
  port: number;
  cooldownMinutes: number;
  minPending: number;
  maxWaitHours: number;
  waitSeconds: number;
  quietStartHour: number | null;
  quietEndHour: number | null;
  wakeOnAppUse: boolean;
  appIdleMinutes: number;
  appWakeCooldownMinutes: number;
  backfillStartHour: number | null;
  backfillEndHour: number | null;
}

export interface WolState {
  lastWakeAt: number;
  lastWakeFailedAt: number;
  lastDrainCompletedAt: number;
  lastProbeAt: number;
  lastReachableAt: number;
  wakeCount: number;
  lastAppActivityAt: number;
  lastAppWakeAt: number;
  lastAppWakeFailedAt: number;
  lastKeepaliveAt: number;
  appKeepaliveActive: boolean;
}

export interface PendingAiWork {
  vibes: number;
  richVibes: number;
  music: number;
  books: number;
  youtube: number;
  embeddings: number;
  posters: number;
  total: number;
}

export interface WolWakeDecision {
  shouldWake: boolean;
  reason: string;
  pending: PendingAiWork;
  config: WolConfig;
  state: WolState;
  nextEligibleAt: number | null;
}

export interface WolWakeResult {
  attempted: boolean;
  woke: boolean;
  alreadyAwake: boolean;
  reason: string;
  decision?: WolWakeDecision;
}

function isRemoteUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host !== '0.0.0.0';
  } catch {
    return false;
  }
}

function remoteLlmBase() {
  const url = (process.env.RECOMMENDER_LLM_URL || '').trim().replace(/\/+$/, '');
  const provider: 'ollama' | 'openai' = process.env.RECOMMENDER_LLM_PROVIDER === 'openai' ? 'openai' : 'ollama';
  const model = (process.env.RECOMMENDER_LLM_MODEL || 'qwen2.5:3b').trim();
  const embedModel = (process.env.RECOMMENDER_EMBED_MODEL || '').trim();
  const visionModel = (process.env.RECOMMENDER_VISION_MODEL || '').trim();
  return { url, provider, model, embedModel, visionModel, isRemote: isRemoteUrl(url) };
}

function parseIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseHourEnv(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 23) return null;
  return n;
}

function normalizeMacBytes(mac: string): Buffer | null {
  const cleaned = (mac || '').trim().replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length !== 12) return null;
  return Buffer.from(cleaned, 'hex');
}

export function buildMagicPacket(mac: string): Buffer {
  const macBytes = normalizeMacBytes(mac);
  if (!macBytes) {
    throw new Error(`Invalid Wake-on-LAN MAC address: "${mac}"`);
  }
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export async function sendWakeOnLan(
  mac: string,
  broadcast = '192.168.1.255',
  port = 9,
): Promise<void> {
  const packet = buildMagicPacket(mac);
  await new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch {}
      if (err) reject(err);
      else resolve();
    };
    socket.once('error', err => finish(err));
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        socket.send(packet, port, broadcast, err => {
          if (err) {
            finish(err);
            return;
          }
          setTimeout(() => {
            if (settled) return;
            socket.send(packet, port, broadcast, err2 => finish(err2 || undefined));
          }, 100);
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

export function ensureWolStateTable() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_wol_state (
        key TEXT PRIMARY KEY,
        value_int INTEGER,
        value_text TEXT
      );
    `);
    ready.add(db);
  }
  return db;
}

function tableExists(db: ReturnType<typeof stateDatabase>, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function setWolStateInt(key: string, value: number): void {
  const db = ensureWolStateTable();
  db.prepare(`
    INSERT INTO ai_wol_state (key, value_int, value_text)
    VALUES (?, ?, NULL)
    ON CONFLICT(key) DO UPDATE SET value_int = excluded.value_int
  `).run(key, Math.floor(value));
}

function incrementWolStateInt(key: string): number {
  const db = ensureWolStateTable();
  const row = db.prepare('SELECT value_int FROM ai_wol_state WHERE key = ?').get(key) as { value_int: number | null } | undefined;
  const next = (row?.value_int ?? 0) + 1;
  setWolStateInt(key, next);
  return next;
}

export function getWolState(): WolState {
  const db = ensureWolStateTable();
  const rows = db.prepare('SELECT key, value_int FROM ai_wol_state').all() as Array<{ key: string; value_int: number | null }>;
  const map = new Map<string, number>();
  for (const r of rows) {
    if (typeof r.value_int === 'number' && Number.isFinite(r.value_int)) {
      map.set(r.key, r.value_int);
    }
  }
  return {
    lastWakeAt: map.get('last_wake_at') ?? 0,
    lastWakeFailedAt: map.get('last_wake_failed_at') ?? 0,
    lastDrainCompletedAt: map.get('last_drain_completed_at') ?? 0,
    lastProbeAt: map.get('last_probe_at') ?? 0,
    lastReachableAt: map.get('last_reachable_at') ?? 0,
    wakeCount: map.get('wake_count') ?? 0,
    lastAppActivityAt: map.get('last_app_activity_at') ?? 0,
    lastAppWakeAt: map.get('last_app_wake_at') ?? 0,
    lastAppWakeFailedAt: map.get('last_app_wake_failed_at') ?? 0,
    lastKeepaliveAt: map.get('last_keepalive_at') ?? 0,
    appKeepaliveActive: (map.get('app_keepalive_active') ?? 0) === 1,
  };
}

export function wolConfig(): WolConfig {
  const llm = remoteLlmBase();
  const mac = (process.env.RECOMMENDER_LLM_WOL_MAC || '').trim();
  const broadcast = (process.env.RECOMMENDER_LLM_WOL_BROADCAST || '192.168.1.255').trim() || '192.168.1.255';
  const port = parseIntEnv('RECOMMENDER_LLM_WOL_PORT', 9, 1, 65535);
  const cooldownMinutes = parseIntEnv('RECOMMENDER_LLM_WOL_COOLDOWN_MINUTES', 360, 0, 7 * 24 * 60);
  const minPending = parseIntEnv('RECOMMENDER_LLM_WOL_MIN_PENDING', 25, 1, 10_000);
  const maxWaitHours = parseIntEnv('RECOMMENDER_LLM_WOL_MAX_WAIT_HOURS', 24, 0, 30 * 24);
  const waitSeconds = parseIntEnv('RECOMMENDER_LLM_WOL_WAIT_SECONDS', 45, 5, 300);
  const quietStartHour = parseHourEnv('RECOMMENDER_LLM_WOL_QUIET_START_HOUR');
  const quietEndHour = parseHourEnv('RECOMMENDER_LLM_WOL_QUIET_END_HOUR');
  const wakeOnAppUseRaw = (process.env.RECOMMENDER_LLM_WOL_ON_APP_USE || '').trim().toLowerCase();
  const wakeOnAppUse = wakeOnAppUseRaw !== '0' && wakeOnAppUseRaw !== 'false';
  const appIdleMinutes = parseIntEnv('RECOMMENDER_LLM_APP_IDLE_MINUTES', 10, 1, 240);
  const appWakeCooldownMinutes = parseIntEnv('RECOMMENDER_LLM_APP_WAKE_COOLDOWN_MINUTES', 10, 0, 1440);
  const backfillStartHour = parseHourEnv('RECOMMENDER_LLM_BACKFILL_START_HOUR');
  const backfillEndHour = parseHourEnv('RECOMMENDER_LLM_BACKFILL_END_HOUR');
  const validMac = Boolean(normalizeMacBytes(mac));
  return {
    enabled: llm.isRemote && validMac,
    mac,
    broadcast,
    port,
    cooldownMinutes,
    minPending,
    maxWaitHours,
    waitSeconds,
    quietStartHour,
    quietEndHour,
    wakeOnAppUse,
    appIdleMinutes,
    appWakeCooldownMinutes,
    backfillStartHour,
    backfillEndHour,
  };
}

export function isExternalLlmBackfillRunning(pidFile?: string, procRoot = '/proc'): boolean {
  if (process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP === '1') return true;
  const targetPidFile = pidFile ?? (process.env.RECOMMENDER_LLM_BACKFILL_PID_FILE || DEFAULT_BACKFILL_PID_FILE);
  try {
    const raw = fs.readFileSync(targetPidFile, 'utf8').trim();
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      const cmdline = fs.readFileSync(`${procRoot}/${pid}/cmdline`, 'utf8');
      return cmdline.includes('backfill-llm-vibes');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === 'EPERM' || code === 'EACCES';
    }
  } catch {
    return false;
  }
}

export function isInQuietHours(nowMs: number, startHour: number | null, endHour: number | null): boolean {
  if (startHour === null || endHour === null || startHour === endHour) return false;
  const hour = new Date(nowMs).getHours();
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

export function isInBackfillWindow(nowMs: number, startHour: number | null, endHour: number | null): boolean {
  if (startHour === null || endHour === null || startHour === endHour) return true;
  return isInQuietHours(nowMs, startHour, endHour);
}

export function isAppUserActive(nowMs = Date.now(), state?: WolState, config?: WolConfig): boolean {
  const s = state ?? getWolState();
  const c = config ?? wolConfig();
  return s.lastAppActivityAt > 0 && nowMs - s.lastAppActivityAt < c.appIdleMinutes * 60_000;
}

export function isAppActivityRoute(method: string, pathname: string, searchParams?: URLSearchParams): boolean {
  const m = method.toUpperCase();
  if (m !== 'GET' && m !== 'POST' && m !== 'PUT' && m !== 'DELETE') return false;

  let rel = '';
  if (pathname.startsWith('/api/mobile/v1/')) {
    rel = `/${pathname.slice('/api/mobile/v1/'.length)}`;
  } else if (pathname.startsWith('/api/v1/')) {
    rel = `/${pathname.slice('/api/v1/'.length)}`;
  } else if (pathname.startsWith('/api/')) {
    rel = `/${pathname.slice('/api/'.length)}`;
  } else {
    return false;
  }

  if (rel.length > 1 && rel.endsWith('/')) rel = rel.slice(0, -1);

  if (rel === '/home') return m === 'GET' && searchParams?.get('utilityOnly') !== '1';
  if (rel === '/capabilities') return m === 'GET';
  if (rel.startsWith('/categories/')) return m === 'GET';
  if (rel.startsWith('/library/')) return m === 'GET';
  if (rel.startsWith('/media/')) return m === 'GET';
  if (rel === '/episodes') return m === 'GET';
  if (rel === '/search') return m === 'GET';
  if (rel === '/recommendations') return m === 'GET' && searchParams?.get('metrics') !== 'true';
  if (rel === '/request') return m === 'GET' || m === 'POST';
  if (rel === '/watchlist' || rel === '/collections' || rel === '/profile-prefs') {
    return m === 'GET' || m === 'POST' || m === 'DELETE';
  }
  if (rel === '/profiles/select' || rel === '/watched') return m === 'POST';
  if (
    rel === '/playback' ||
    rel === '/subtitles' ||
    rel === '/native/stream' ||
    rel === '/stream/torrent' ||
    rel === '/preview-stream'
  ) {
    return m === 'GET';
  }
  if (rel === '/syncplay') return m === 'GET' || m === 'POST';
  if (rel === '/sessions/command') return m === 'POST';
  if (rel === '/cast-bridge/load' || rel === '/cast-bridge/control') return m === 'POST';

  // Music active routes (excludes /music/import-status, /music/artwork, /music/download)
  if (rel === '/music' || rel === '/music/stream') return m === 'GET';
  if (rel === '/music/album' || rel === '/music/playlist') return m === 'GET' || m === 'DELETE';
  if (rel === '/music/request' || rel.startsWith('/music/playlists/')) return m === 'POST';
  if (rel === '/music/profile-album' || rel === '/music/playlist/track') return m === 'POST' || m === 'DELETE';
  if (rel === '/music/playlists') return m === 'GET' || m === 'POST';

  // Books active routes (excludes /books/queue, /books/cover)
  if (rel === '/books' || rel === '/books/search' || rel === '/books/book' || rel === '/books/file') return m === 'GET';
  if (rel === '/books/progress') return m === 'GET' || m === 'POST';
  if (rel === '/books/request') return m === 'POST';
  if (rel === '/books/profile-book') return m === 'POST' || m === 'DELETE';

  // YouTube active routes (excludes /youtube/queue, /youtube/archive, /youtube/thumbnail)
  if (
    rel === '/youtube/search' ||
    rel === '/youtube/mix' ||
    rel === '/youtube/stream' ||
    rel === '/youtube/stream-video' ||
    rel === '/youtube/stream-local' ||
    rel === '/youtube/continue-watching' ||
    rel === '/youtube/recommendations'
  ) {
    return m === 'GET';
  }
  if (
    rel === '/youtube/progress' ||
    rel === '/youtube/download' ||
    rel === '/youtube/subscriptions/check' ||
    rel === '/youtube/summary'
  ) {
    return m === 'POST';
  }
  if (rel === '/youtube/subscriptions') return m === 'GET' || m === 'POST' || m === 'PUT' || m === 'DELETE';

  return false;
}

export function countPendingAiWork(options?: { pidFile?: string; procRoot?: string }): PendingAiWork {
  const db = ensureWolStateTable();
  const backfillRunning = isExternalLlmBackfillRunning(options?.pidFile, options?.procRoot);
  const embedModel = (process.env.RECOMMENDER_EMBED_MODEL || '').trim();
  const visionModel = (process.env.RECOMMENDER_VISION_MODEL || '').trim();

  let vibes = 0;
  let richVibes = 0;
  if (!backfillRunning && tableExists(db, 'recommender_catalog')) {
    if (tableExists(db, 'recommender_llm_vibes')) {
      vibes = Number((db.prepare(`
        SELECT COUNT(*) AS n
        FROM recommender_catalog c
        LEFT JOIN recommender_llm_vibes v ON v.content_key = c.content_key
        WHERE v.content_key IS NULL AND length(c.overview) >= 40
      `).get() as { n: number } | undefined)?.n || 0);
      const vibeCols = db.prepare('PRAGMA table_info(recommender_llm_vibes)').all() as Array<{ name: string }>;
      if (vibeCols.some(c => c.name === 'cognitive_load')) {
        richVibes = Number((db.prepare(`
          SELECT COUNT(*) AS n
          FROM recommender_llm_vibes v
          JOIN recommender_catalog c ON c.content_key = v.content_key
          WHERE v.cognitive_load = '' AND length(c.overview) >= 40
        `).get() as { n: number } | undefined)?.n || 0);
      }
    } else {
      vibes = Number((db.prepare(`
        SELECT COUNT(*) AS n FROM recommender_catalog WHERE length(overview) >= 40
      `).get() as { n: number } | undefined)?.n || 0);
    }
  }

  let embeddings = 0;
  if (!backfillRunning && embedModel && tableExists(db, 'recommender_catalog')) {
    if (tableExists(db, 'recommender_gpu_embeddings')) {
      embeddings = Number((db.prepare(`
        SELECT COUNT(*) AS n
        FROM recommender_catalog c
        LEFT JOIN recommender_gpu_embeddings g ON g.content_key = c.content_key
        WHERE length(c.overview) >= 40 AND (g.content_key IS NULL OR g.model <> ?)
      `).get(embedModel) as { n: number } | undefined)?.n || 0);
    } else {
      embeddings = Number((db.prepare(`
        SELECT COUNT(*) AS n FROM recommender_catalog WHERE length(overview) >= 40
      `).get() as { n: number } | undefined)?.n || 0);
    }
  }

  let music = 0;
  if (tableExists(db, 'music_albums')) {
    if (tableExists(db, 'ai_music_vibes')) {
      music = Number((db.prepare(`
        SELECT COUNT(*) AS n
        FROM music_albums a
        LEFT JOIN ai_music_vibes v ON v.album_id = a.id
        WHERE v.album_id IS NULL AND a.in_library = 1
      `).get() as { n: number } | undefined)?.n || 0);
    } else {
      music = Number((db.prepare('SELECT COUNT(*) AS n FROM music_albums WHERE in_library = 1').get() as { n: number } | undefined)?.n || 0);
    }
  }

  let books = 0;
  if (tableExists(db, 'books_catalog')) {
    if (tableExists(db, 'ai_book_vibes')) {
      books = Number((db.prepare(`
        SELECT COUNT(*) AS n
        FROM books_catalog b
        LEFT JOIN ai_book_vibes v ON v.book_id = b.book_id
        WHERE v.book_id IS NULL
      `).get() as { n: number } | undefined)?.n || 0);
    } else {
      books = Number((db.prepare('SELECT COUNT(*) AS n FROM books_catalog').get() as { n: number } | undefined)?.n || 0);
    }
  }

  let youtube = 0;
  if (tableExists(db, 'youtube_downloads')) {
    if (tableExists(db, 'ai_youtube_summaries')) {
      youtube = Number((db.prepare(`
        SELECT COUNT(*) AS n
        FROM youtube_downloads d
        LEFT JOIN ai_youtube_summaries s ON s.video_id = d.video_id
        WHERE d.status = 'completed' AND s.video_id IS NULL
      `).get() as { n: number } | undefined)?.n || 0);
    } else {
      youtube = Number((db.prepare("SELECT COUNT(*) AS n FROM youtube_downloads WHERE status = 'completed'").get() as { n: number } | undefined)?.n || 0);
    }
  }

  let posters = 0;
  if (!backfillRunning && visionModel && tableExists(db, 'recommender_catalog')) {
    const rows = db.prepare(`
      SELECT poster_url FROM recommender_catalog
      WHERE poster_url IS NOT NULL AND poster_url <> ''
      ORDER BY is_local DESC, updated_at DESC
      LIMIT 200
    `).all() as Array<{ poster_url: string }>;
    const uniquePaths = new Set<string>();
    for (const r of rows) {
      let raw = r.poster_url;
      try { raw = decodeURIComponent(r.poster_url); } catch {}
      const m = TMDB_ARTWORK_RE.exec(raw) || (SAFE_ARTWORK_PATH_RE.test(raw) ? [raw, raw] : null);
      if (m?.[1]) uniquePaths.add(m[1]);
    }
    if (uniquePaths.size > 0) {
      if (tableExists(db, 'ai_poster_styles')) {
        const list = [...uniquePaths];
        const existing = new Set<string>();
        for (let offset = 0; offset < list.length; offset += 200) {
          const chunk = list.slice(offset, offset + 200);
          const found = db.prepare(
            `SELECT artwork_path FROM ai_poster_styles WHERE artwork_path IN (${chunk.map(() => '?').join(',')})`,
          ).all(...chunk) as Array<{ artwork_path: string }>;
          for (const f of found) existing.add(f.artwork_path);
        }
        posters = list.filter(p => !existing.has(p)).length;
      } else {
        posters = uniquePaths.size;
      }
    }
  }

  return {
    vibes,
    richVibes,
    music,
    books,
    youtube,
    embeddings,
    posters,
    total: vibes + richVibes + music + books + youtube + embeddings + posters,
  };
}

export function evaluateWolWakeDecision(
  nowMs = Date.now(),
  options?: { pidFile?: string; procRoot?: string },
): WolWakeDecision {
  const config = wolConfig();
  const state = getWolState();
  const pending = countPendingAiWork(options);

  if (!config.enabled) {
    return { shouldWake: false, reason: 'disabled', pending, config, state, nextEligibleAt: null };
  }
  if (isExternalLlmBackfillRunning(options?.pidFile, options?.procRoot)) {
    return { shouldWake: false, reason: 'backfill-running', pending, config, state, nextEligibleAt: null };
  }
  if (isAppUserActive(nowMs, state, config)) {
    return {
      shouldWake: false,
      reason: 'app-active',
      pending,
      config,
      state,
      nextEligibleAt: state.lastAppActivityAt + config.appIdleMinutes * 60_000,
    };
  }
  if (pending.total <= 0) {
    return { shouldWake: false, reason: 'no-pending-work', pending, config, state, nextEligibleAt: null };
  }
  if (!isInBackfillWindow(nowMs, config.backfillStartHour, config.backfillEndHour)) {
    return { shouldWake: false, reason: 'outside-backfill-window', pending, config, state, nextEligibleAt: null };
  }
  if (isInQuietHours(nowMs, config.quietStartHour, config.quietEndHour)) {
    return { shouldWake: false, reason: 'quiet-hours', pending, config, state, nextEligibleAt: null };
  }

  const cooldownMs = config.cooldownMinutes * 60_000;
  const lastEventAt = Math.max(state.lastWakeAt, state.lastWakeFailedAt, state.lastDrainCompletedAt);
  if (cooldownMs > 0 && lastEventAt > 0 && nowMs - lastEventAt < cooldownMs) {
    return {
      shouldWake: false,
      reason: 'cooldown',
      pending,
      config,
      state,
      nextEligibleAt: lastEventAt + cooldownMs,
    };
  }

  const maxWaitMs = config.maxWaitHours * 3_600_000;
  if (
    pending.total < config.minPending &&
    state.lastDrainCompletedAt > 0 &&
    nowMs - state.lastDrainCompletedAt < maxWaitMs
  ) {
    const waitUntil = state.lastDrainCompletedAt + maxWaitMs;
    const cooldownUntil = lastEventAt > 0 ? lastEventAt + cooldownMs : 0;
    return {
      shouldWake: false,
      reason: 'below-threshold',
      pending,
      config,
      state,
      nextEligibleAt: Math.max(waitUntil, cooldownUntil),
    };
  }

  return {
    shouldWake: true,
    reason: pending.total >= config.minPending ? 'threshold-met' : 'max-wait-elapsed',
    pending,
    config,
    state,
    nextEligibleAt: null,
  };
}

export function recordRemoteLlmReachable(nowMs = Date.now()): void {
  setWolStateInt('last_probe_at', nowMs);
  setWolStateInt('last_reachable_at', nowMs);
}

export function recordRemoteLlmUnreachable(nowMs = Date.now()): void {
  setWolStateInt('last_probe_at', nowMs);
}

export function isRemoteLlmLikelyAsleep(nowMs = Date.now(), maxStaleMs = 60_000): boolean {
  const state = getWolState();
  return state.lastProbeAt > 0 && state.lastProbeAt > state.lastReachableAt && nowMs - state.lastProbeAt < maxStaleMs;
}

export function isRemoteLlmRecentlyReachable(nowMs = Date.now(), maxAgeMs = 60_000): boolean {
  const state = getWolState();
  return state.lastReachableAt > 0 && state.lastReachableAt >= state.lastProbeAt && nowMs - state.lastReachableAt < maxAgeMs;
}

export async function probeRemoteLlm(options?: {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<boolean> {
  const llm = remoteLlmBase();
  if (!llm.isRemote || !llm.url) return false;
  const fetchFn = options?.fetchFn ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();
  const timeoutMs = options?.timeoutMs ?? 2500;
  recordRemoteLlmUnreachable(nowMs);
  try {
    const endpoint = llm.provider === 'openai' ? `${llm.url}/v1/models` : `${llm.url}/api/tags`;
    const res = await fetchFn(endpoint, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      recordRemoteLlmReachable(nowMs);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function wakeRemoteLlmIfNeeded(options?: {
  force?: boolean;
  nowMs?: number;
  fetchFn?: typeof fetch;
  sendPacketFn?: (mac: string, broadcast: string, port: number) => Promise<void>;
  pollIntervalMs?: number;
  pidFile?: string;
  procRoot?: string;
}): Promise<WolWakeResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const config = wolConfig();
  if (!config.enabled) {
    return { attempted: false, woke: false, alreadyAwake: false, reason: 'disabled' };
  }

  const alreadyAwake = await probeRemoteLlm({ fetchFn: options?.fetchFn, nowMs });
  if (alreadyAwake) {
    return { attempted: false, woke: false, alreadyAwake: true, reason: 'already-awake' };
  }

  let decision: WolWakeDecision | undefined;
  if (!options?.force) {
    decision = evaluateWolWakeDecision(nowMs, { pidFile: options?.pidFile, procRoot: options?.procRoot });
    if (!decision.shouldWake) {
      return { attempted: false, woke: false, alreadyAwake: false, reason: decision.reason, decision };
    }
  }

  const sendFn = options?.sendPacketFn ?? sendWakeOnLan;
  try {
    await sendFn(config.mac, config.broadcast, config.port);
  } catch {
    setWolStateInt('last_wake_failed_at', nowMs);
    return { attempted: true, woke: false, alreadyAwake: false, reason: 'send-failed', decision };
  }

  setWolStateInt('last_wake_at', nowMs);
  incrementWolStateInt('wake_count');

  const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? 2000);
  const deadlineMs = Date.now() + config.waitSeconds * 1000;
  let attempts = 0;
  while (true) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    attempts++;
    const reachable = await probeRemoteLlm({ fetchFn: options?.fetchFn, nowMs: options?.nowMs ?? Date.now() });
    if (reachable) {
      return { attempted: true, woke: true, alreadyAwake: false, reason: 'woke', decision };
    }
    if (Date.now() >= deadlineMs || (options?.pollIntervalMs !== undefined && attempts >= 5)) {
      setWolStateInt('last_wake_failed_at', options?.nowMs ?? Date.now());
      return { attempted: true, woke: false, alreadyAwake: false, reason: 'wake-timeout', decision };
    }
  }
}

let lastActivityWriteMs = 0;
let inFlightAppWake: Promise<WolWakeResult> | null = null;
let inFlightKeepalive: Promise<boolean> | null = null;

export function resetAppActivityThrottleForTests(): void {
  lastActivityWriteMs = 0;
  inFlightAppWake = null;
  inFlightKeepalive = null;
}

export function recordAppUserActivity(nowMs = Date.now(), options?: { forceWrite?: boolean }): boolean {
  if (process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND === '1') return false;
  const cfg = wolConfig();
  if (!cfg.enabled || !cfg.wakeOnAppUse) return false;
  if (
    options?.forceWrite ||
    lastActivityWriteMs === 0 ||
    nowMs < lastActivityWriteMs ||
    nowMs - lastActivityWriteMs >= 15_000
  ) {
    setWolStateInt('last_app_activity_at', nowMs);
    lastActivityWriteMs = nowMs;
  }
  return true;
}

export async function unloadLoadedRemoteLlmModels(options?: {
  fetchFn?: typeof fetch;
  pidFile?: string;
  procRoot?: string;
  onlyLoaded?: boolean;
}): Promise<{ unloaded: string[]; skippedForBackfill: boolean }> {
  if (isExternalLlmBackfillRunning(options?.pidFile, options?.procRoot)) {
    return { unloaded: [], skippedForBackfill: true };
  }

  const llm = remoteLlmBase();
  if (!llm.isRemote || !llm.url || llm.provider !== 'ollama') {
    return { unloaded: [], skippedForBackfill: false };
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const onlyLoaded = options?.onlyLoaded ?? true;
  let models = [...new Set([llm.model, llm.embedModel, llm.visionModel].filter(Boolean))];
  if (onlyLoaded) {
    try {
      const psRes = await fetchFn(`${llm.url}/api/ps`, {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      });
      if (psRes.ok) {
        const psData = await psRes.json() as { models?: Array<{ name?: string; model?: string }> };
        if (Array.isArray(psData?.models)) {
          const loadedModels = [...new Set(
            psData.models.map(m => String(m?.name || m?.model || '').trim()).filter(Boolean),
          )];
          if (loadedModels.length === 0) {
            return { unloaded: [], skippedForBackfill: false };
          }
          models = loadedModels;
        }
      }
    } catch {
      // Fall back to configured models if /api/ps is unavailable or invalid.
    }
  }

  const unloaded: string[] = [];
  for (const model of models) {
    try {
      await fetchFn(`${llm.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
        signal: AbortSignal.timeout(5000),
      });
      unloaded.push(model);
    } catch {
      // Unload failures must never prevent drain completion recording.
    }
  }
  return { unloaded, skippedForBackfill: false };
}

export async function keepRemoteLlmAwakeForApp(options?: {
  model?: string;
  keepAlive?: string;
  nowMs?: number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    const llm = remoteLlmBase();
    if (!llm.isRemote || !llm.url || llm.provider !== 'ollama') return false;
    const targetModel = (options?.model || llm.model).trim();
    if (!targetModel) return false;
    const fetchFn = options?.fetchFn ?? fetch;
    const nowMs = options?.nowMs ?? Date.now();
    try {
      const res = await fetchFn(`${llm.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: targetModel,
          prompt: '',
          keep_alive: options?.keepAlive ?? '10m',
        }),
        signal: AbortSignal.timeout(options?.timeoutMs ?? 30_000),
      });
      if (res.ok) {
        recordRemoteLlmReachable(nowMs);
        setWolStateInt('last_keepalive_at', nowMs);
        setWolStateInt('app_keepalive_active', 1);
        return true;
      }
      recordRemoteLlmUnreachable(nowMs);
      return false;
    } catch {
      recordRemoteLlmUnreachable(nowMs);
      return false;
    }
  };

  if (options?.fetchFn) return run();
  if (inFlightKeepalive) return inFlightKeepalive;
  const promise = run().finally(() => {
    if (inFlightKeepalive === promise) inFlightKeepalive = null;
  });
  inFlightKeepalive = promise;
  return promise;
}

export async function triggerAppActivityWakeIfNeeded(options?: {
  nowMs?: number;
  fetchFn?: typeof fetch;
  sendPacketFn?: (mac: string, broadcast: string, port: number) => Promise<void>;
  pollIntervalMs?: number;
  probeTimeoutMs?: number;
  keepAlive?: string;
}): Promise<WolWakeResult> {
  const run = async (): Promise<WolWakeResult> => {
    const nowMs = options?.nowMs ?? Date.now();
    const cfg = wolConfig();
    if (!cfg.enabled || !cfg.wakeOnAppUse) {
      return { attempted: false, woke: false, alreadyAwake: false, reason: 'disabled' };
    }
    if (isRemoteLlmRecentlyReachable(nowMs, 90_000)) {
      return { attempted: false, woke: false, alreadyAwake: true, reason: 'already-awake' };
    }
    const state = getWolState();
    const lastAppWakeEvent = Math.max(state.lastAppWakeAt, state.lastAppWakeFailedAt);
    const cooldownMs = cfg.appWakeCooldownMinutes * 60_000;
    if (cooldownMs > 0 && lastAppWakeEvent > 0 && nowMs - lastAppWakeEvent < cooldownMs) {
      return { attempted: false, woke: false, alreadyAwake: false, reason: 'app-wake-cooldown' };
    }

    const alreadyAwake = await probeRemoteLlm({
      fetchFn: options?.fetchFn,
      timeoutMs: options?.probeTimeoutMs ?? 1200,
      nowMs,
    });
    if (alreadyAwake) {
      if (!state.appKeepaliveActive || nowMs - state.lastKeepaliveAt >= 4 * 60_000) {
        await keepRemoteLlmAwakeForApp({
          nowMs,
          fetchFn: options?.fetchFn,
          keepAlive: options?.keepAlive ?? '10m',
        });
      }
      return { attempted: false, woke: false, alreadyAwake: true, reason: 'already-awake' };
    }

    const sendFn = options?.sendPacketFn ?? sendWakeOnLan;
    try {
      await sendFn(cfg.mac, cfg.broadcast, cfg.port);
    } catch {
      setWolStateInt('last_app_wake_failed_at', nowMs);
      return { attempted: true, woke: false, alreadyAwake: false, reason: 'send-failed' };
    }

    setWolStateInt('last_app_wake_at', nowMs);
    incrementWolStateInt('wake_count');

    const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? 2000);
    const deadlineMs = Date.now() + cfg.waitSeconds * 1000;
    let attempts = 0;
    while (true) {
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      attempts++;
      const checkMs = options?.nowMs ?? Date.now();
      const reachable = await probeRemoteLlm({ fetchFn: options?.fetchFn, nowMs: checkMs });
      if (reachable) {
        await keepRemoteLlmAwakeForApp({
          nowMs: checkMs,
          fetchFn: options?.fetchFn,
          keepAlive: options?.keepAlive ?? '10m',
        });
        return { attempted: true, woke: true, alreadyAwake: false, reason: 'woke' };
      }
      if (Date.now() >= deadlineMs || (options?.pollIntervalMs !== undefined && attempts >= 5)) {
        setWolStateInt('last_app_wake_failed_at', checkMs);
        return { attempted: true, woke: false, alreadyAwake: false, reason: 'wake-timeout' };
      }
    }
  };

  if (options?.fetchFn || options?.sendPacketFn) return run();
  if (inFlightAppWake) return inFlightAppWake;
  const promise = run().finally(() => {
    if (inFlightAppWake === promise) inFlightAppWake = null;
  });
  inFlightAppWake = promise;
  return promise;
}

export function notifyAppActivity(nowMs = Date.now()): void {
  if (recordAppUserActivity(nowMs)) {
    void triggerAppActivityWakeIfNeeded().catch(() => {});
  }
}

export async function markAiDrainCompleted(options?: {
  nowMs?: number;
  fetchFn?: typeof fetch;
  pidFile?: string;
  procRoot?: string;
  onlyLoaded?: boolean;
}): Promise<{ unloaded: string[]; skippedForBackfill: boolean }> {
  const nowMs = options?.nowMs ?? Date.now();
  setWolStateInt('last_drain_completed_at', nowMs);
  return unloadLoadedRemoteLlmModels({ ...options, onlyLoaded: options?.onlyLoaded ?? false });
}

export function wolStatus(nowMs = Date.now(), options?: { pidFile?: string; procRoot?: string }) {
  const decision = evaluateWolWakeDecision(nowMs, options);
  const { config, state, pending } = decision;
  return {
    enabled: config.enabled,
    macConfigured: Boolean(normalizeMacBytes(config.mac)),
    broadcast: config.broadcast,
    port: config.port,
    cooldownMinutes: config.cooldownMinutes,
    minPending: config.minPending,
    maxWaitHours: config.maxWaitHours,
    waitSeconds: config.waitSeconds,
    quietStartHour: config.quietStartHour,
    quietEndHour: config.quietEndHour,
    wakeOnAppUse: config.wakeOnAppUse,
    appIdleMinutes: config.appIdleMinutes,
    appWakeCooldownMinutes: config.appWakeCooldownMinutes,
    backfillStartHour: config.backfillStartHour,
    backfillEndHour: config.backfillEndHour,
    appActive: isAppUserActive(nowMs, state, config),
    inBackfillWindow: isInBackfillWindow(nowMs, config.backfillStartHour, config.backfillEndHour),
    backfillRunning: isExternalLlmBackfillRunning(options?.pidFile, options?.procRoot),
    pending,
    state,
    nextWakeDecision: {
      shouldWake: decision.shouldWake,
      reason: decision.reason,
      nextEligibleAt: decision.nextEligibleAt,
    },
  };
}
