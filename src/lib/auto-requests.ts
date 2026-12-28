import { systemRecommender } from '@/recommender/system';
import { randomUUID } from 'node:crypto';
import { statfs, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { readState, stateDatabase, stateTransaction } from '@/state/database';
import { RadarrClient } from './radarr';
import { SonarrClient } from './sonarr';
import { QBittorrentClient, type IncompleteVolumeUsage } from './qbittorrent';
import { TmdbClient } from './tmdb';
import { getServerConfig } from './config';
import { ensureNativeMediaTables, listNativeLibraryItems } from './native-media';
import { ensureUserRequestsTable } from './request-state';
import { evidenceBoost, evidenceFor } from './recommendation-enrichment';
import { contentKey, recommendationSignals } from './recommendation-signals';
import { observeRecommendation } from './recommendation-observability';
import { isKids } from './parental-store';
import type { HomeResponse } from '@/public-api';
import type { MediaItem, UserProfile } from '@/types';

export interface AutoRequestSettings {
  enabled: boolean;
  tvBingeEnabled: boolean;
  moviePrefetchEnabled: boolean;
  tvEpisodeThreshold: number;
  tvNextSeasonLead: number;
  maxMoviesPerDay: number;
  maxAutoManagedMovies: number;
  maxAutoManagedSeasons: number;
  storageBudgetGb: number;
  movieStorageBudgetGb: number;
  minFreeSpaceGb: number;
  minMovieRating: number;
  maxConcurrentDownloads: number;
  maxIncompleteGb: number;
  staggerMinutes: number;
  watchedMovieRetentionDays: number;
  watchedSeasonRetentionDays: number;
  staleMovieRetentionDays: number;
  movieRotationDays: number;
  dryRun: boolean;
}

export const DEFAULT_AUTO_REQUEST_SETTINGS: AutoRequestSettings = {
  enabled: true,
  tvBingeEnabled: true,
  moviePrefetchEnabled: true,
  tvEpisodeThreshold: 2,
  tvNextSeasonLead: 2,
  maxMoviesPerDay: 50,
  maxAutoManagedMovies: 50,
  maxAutoManagedSeasons: 10,
  storageBudgetGb: 200,
  movieStorageBudgetGb: 40,
  minFreeSpaceGb: 200,
  minMovieRating: 7.4,
  maxConcurrentDownloads: 2,
  maxIncompleteGb: 80,
  staggerMinutes: 30,
  watchedMovieRetentionDays: 7,
  watchedSeasonRetentionDays: 14,
  staleMovieRetentionDays: 14,
  movieRotationDays: 5,
  dryRun: false,
};

export interface AutoManagedItem {
  mediaKey: string;
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  tvdbId: number | null;
  arrId: number | null;
  seasonNumber: number | null;
  title: string;
  profileId: string;
  reason: string;
  score: number;
  pinned: boolean;
  state: 'requested' | 'available' | 'evicted';
  sizeBytes: number;
  requestedAt: number;
  lastWatchedAt: number;
  evictedAt: number;
}

export interface AutoRequestEvent {
  id: number;
  createdAt: number;
  action: 'request' | 'evict' | 'skip' | 'pin' | 'unpin';
  mediaKey: string;
  title: string;
  reason: string;
  sizeBytes: number;
  dryRun: boolean;
}

export interface StorageSnapshot {
  freeBytes: number;
  totalBytes: number;
  autoManagedBytes: number;
  movieAutoBytes: number;
  tvAutoBytes: number;
  budgetBytes: number;
  movieBudgetBytes: number;
  minFreeBytes: number;
  activeDownloads: number;
  movingDownloads: number;
  incompleteCommittedBytes: number;
  incompleteDownloadedBytes: number;
  incompleteLimitBytes: number;
  incompleteReachable: boolean;
  incompleteHeadroomMeasured:boolean;
  incompleteFreeBytes:number|null;
  incompletePendingBytes:number;
  mountPath: string;
}

export interface AutoRequestDeps {
  radarr?: Pick<RadarrClient, 'isConfigured' | 'getMovieByTmdb' | 'requestMovie' | 'deleteMovie'> & Partial<Pick<RadarrClient,'getMovieByTmdbStrict'>>;
  sonarr?: Pick<SonarrClient, 'isConfigured' | 'getAllSeries' | 'requestSeries' | 'getSeriesById' | 'unmonitorAndDeleteSeasonFiles'> & Partial<Pick<SonarrClient, 'getAllSeriesStrict'>>;
  qbit?: Pick<QBittorrentClient, 'isConfigured' | 'getDownloadingTorrents'> & Partial<Pick<QBittorrentClient, 'getIncompleteVolumeUsage'>>;
  tmdb?: Pick<TmdbClient, 'isConfigured' | 'getTvdbId' | 'getTvDetails'>;
  getDiskSpace?: () => Promise<{ freeBytes: number; totalBytes: number; mountPath: string }>;
  getIncompleteDiskSpace?: () => Promise<{ freeBytes: number; totalBytes: number } | null>;
  nowMs?: number;
}

const GIB = 1024 ** 3;
const TV_INCOMPLETE_RESERVE_BYTES = 20 * GIB;
const MOVIE_INCOMPLETE_RESERVE_BYTES = 10 * GIB;

async function readIncompleteUsage(qbit: NonNullable<AutoRequestDeps['qbit']>): Promise<IncompleteVolumeUsage> {
  if (!qbit.isConfigured()) {
    return { ok: true, activeCount: 0, movingCount: 0, downloadedBytes: 0, committedBytes: 0 };
  }
  try {
    if (typeof qbit.getIncompleteVolumeUsage === 'function') {
      return await qbit.getIncompleteVolumeUsage();
    }
    const list = await qbit.getDownloadingTorrents();
    let movingCount = 0;
    let downloadedBytes = 0;
    let committedBytes = 0;
    for (const t of list) {
      if ((t.state || '').toLowerCase() === 'moving') movingCount++;
      const dl = Math.max(0, Number(t.downloaded || 0));
      const sz = Number(t.size && t.size > 0 ? t.size : t.total_size || 0);
      downloadedBytes += dl;
      committedBytes += Math.max(dl, sz);
    }
    return { ok: true, activeCount: list.length, movingCount, downloadedBytes, committedBytes };
  } catch {
    return { ok: false, activeCount: 0, movingCount: 0, downloadedBytes: 0, committedBytes: 0 };
  }
}
const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();

function database() {
  const db = stateDatabase();
  if (!initialized.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS auto_managed_media (
      media_key TEXT PRIMARY KEY,
      media_type TEXT NOT NULL,
      tmdb_id INTEGER NOT NULL,
      tvdb_id INTEGER,
      arr_id INTEGER,
      season_number INTEGER,
      title TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'requested',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      requested_at INTEGER NOT NULL,
      last_watched_at INTEGER NOT NULL DEFAULT 0,
      evicted_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS auto_request_reservations (media_key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_request_cycle_lease (id INTEGER PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_request_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      action TEXT NOT NULL,
      media_key TEXT NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      dry_run INTEGER NOT NULL DEFAULT 0
    );`);
    initialized.add(db);
  }
  return db;
}

/** Pending requests reserve capacity even before Arr/qBittorrent reports their bytes. */
function reservedBytes(item: AutoManagedItem): number {
  return Math.max(item.sizeBytes, item.state === 'requested'
    ? (item.mediaType === 'movie' ? MOVIE_INCOMPLETE_RESERVE_BYTES : TV_INCOMPLETE_RESERVE_BYTES) : 0);
}

async function incompleteDiskSpace(): Promise<{ freeBytes: number; totalBytes: number } | null> {
  // Must refer to the separate incomplete filesystem, never the NAS download destination.
  const path = process.env.HOMESTREAM_INCOMPLETE_VOLUME_PATH;
  const telemetry = process.env.HOMESTREAM_INCOMPLETE_TELEMETRY_FILE;
  try {
    // A host-side collector can report CT109 filesystem AND underlying thin-pool capacity.
    if (telemetry) {
      const raw = JSON.parse(await readFile(telemetry, 'utf8'));
      if (!Number.isFinite(raw.observedAt) || Date.now() - raw.observedAt > 60000 || raw.observedAt > Date.now() + 5000 ||
          !Number.isFinite(raw.freeBytes) || !Number.isFinite(raw.totalBytes) ||
          !Number.isFinite(raw.thinPoolFreeBytes) || raw.thinPoolFreeBytes < 0) return null;
      return { freeBytes: Math.min(raw.freeBytes, raw.thinPoolFreeBytes), totalBytes: raw.totalBytes };
    }
    if (!path) return null;
    const info = await statfs(path);
    return { freeBytes: Number(info.bavail) * Number(info.bsize), totalBytes: Number(info.blocks) * Number(info.bsize) };
  } catch { return null; }
}

const clampNum = (raw: unknown, fallback: number, min: number, max: number, integer = true): number => {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(2));
};

function readSettingsJson(): Partial<AutoRequestSettings> {
  try {
    const row = database().prepare("SELECT value FROM metadata WHERE name='auto_request_settings'").get() as { value?: string } | undefined;
    return row?.value ? JSON.parse(row.value) as Partial<AutoRequestSettings> : {};
  } catch {
    return {};
  }
}

export function getAutoRequestSettings(): AutoRequestSettings {
  const saved = readSettingsJson();
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_AUTO_REQUEST_SETTINGS.enabled,
    tvBingeEnabled: typeof saved.tvBingeEnabled === 'boolean' ? saved.tvBingeEnabled : DEFAULT_AUTO_REQUEST_SETTINGS.tvBingeEnabled,
    moviePrefetchEnabled: typeof saved.moviePrefetchEnabled === 'boolean' ? saved.moviePrefetchEnabled : DEFAULT_AUTO_REQUEST_SETTINGS.moviePrefetchEnabled,
    tvEpisodeThreshold: clampNum(saved.tvEpisodeThreshold, DEFAULT_AUTO_REQUEST_SETTINGS.tvEpisodeThreshold, 1, 10),
    tvNextSeasonLead: clampNum(saved.tvNextSeasonLead, DEFAULT_AUTO_REQUEST_SETTINGS.tvNextSeasonLead, 1, 5),
    maxMoviesPerDay: clampNum(saved.maxMoviesPerDay, DEFAULT_AUTO_REQUEST_SETTINGS.maxMoviesPerDay, 0, 100),
    maxAutoManagedMovies: clampNum(saved.maxAutoManagedMovies, DEFAULT_AUTO_REQUEST_SETTINGS.maxAutoManagedMovies, 0, 100),
    maxAutoManagedSeasons: clampNum(saved.maxAutoManagedSeasons, DEFAULT_AUTO_REQUEST_SETTINGS.maxAutoManagedSeasons, 0, 30),
    storageBudgetGb: clampNum(saved.storageBudgetGb, DEFAULT_AUTO_REQUEST_SETTINGS.storageBudgetGb, 20, 4000),
    movieStorageBudgetGb: clampNum(saved.movieStorageBudgetGb, DEFAULT_AUTO_REQUEST_SETTINGS.movieStorageBudgetGb, 0, 500),
    minFreeSpaceGb: clampNum(saved.minFreeSpaceGb, DEFAULT_AUTO_REQUEST_SETTINGS.minFreeSpaceGb, 20, 2000),
    minMovieRating: clampNum(saved.minMovieRating, DEFAULT_AUTO_REQUEST_SETTINGS.minMovieRating, 5.5, 9.5, false),
    maxConcurrentDownloads: clampNum(saved.maxConcurrentDownloads, DEFAULT_AUTO_REQUEST_SETTINGS.maxConcurrentDownloads, 1, 10),
    maxIncompleteGb: clampNum(saved.maxIncompleteGb, DEFAULT_AUTO_REQUEST_SETTINGS.maxIncompleteGb, 10, 1000),
    staggerMinutes: clampNum(saved.staggerMinutes, DEFAULT_AUTO_REQUEST_SETTINGS.staggerMinutes, 0, 240),
    watchedMovieRetentionDays: clampNum(saved.watchedMovieRetentionDays, DEFAULT_AUTO_REQUEST_SETTINGS.watchedMovieRetentionDays, 1, 90),
    watchedSeasonRetentionDays: clampNum(saved.watchedSeasonRetentionDays, DEFAULT_AUTO_REQUEST_SETTINGS.watchedSeasonRetentionDays, 1, 180),
    staleMovieRetentionDays: clampNum(saved.staleMovieRetentionDays, DEFAULT_AUTO_REQUEST_SETTINGS.staleMovieRetentionDays, 3, 180),
    movieRotationDays: clampNum(saved.movieRotationDays, DEFAULT_AUTO_REQUEST_SETTINGS.movieRotationDays, 0, 90),
    dryRun: typeof saved.dryRun === 'boolean' ? saved.dryRun : DEFAULT_AUTO_REQUEST_SETTINGS.dryRun,
  };
}

export function saveAutoRequestSettings(patch: Partial<AutoRequestSettings>): AutoRequestSettings {
  const current = getAutoRequestSettings();
  const merged: AutoRequestSettings = {
    ...current,
    ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch.tvBingeEnabled === 'boolean' ? { tvBingeEnabled: patch.tvBingeEnabled } : {}),
    ...(typeof patch.moviePrefetchEnabled === 'boolean' ? { moviePrefetchEnabled: patch.moviePrefetchEnabled } : {}),
    ...(patch.tvEpisodeThreshold !== undefined ? { tvEpisodeThreshold: clampNum(patch.tvEpisodeThreshold, current.tvEpisodeThreshold, 1, 10) } : {}),
    ...(patch.tvNextSeasonLead !== undefined ? { tvNextSeasonLead: clampNum(patch.tvNextSeasonLead, current.tvNextSeasonLead, 1, 5) } : {}),
    ...(patch.maxMoviesPerDay !== undefined ? { maxMoviesPerDay: clampNum(patch.maxMoviesPerDay, current.maxMoviesPerDay, 0, 100) } : {}),
    ...(patch.maxAutoManagedMovies !== undefined ? { maxAutoManagedMovies: clampNum(patch.maxAutoManagedMovies, current.maxAutoManagedMovies, 0, 100) } : {}),
    ...(patch.maxAutoManagedSeasons !== undefined ? { maxAutoManagedSeasons: clampNum(patch.maxAutoManagedSeasons, current.maxAutoManagedSeasons, 0, 30) } : {}),
    ...(patch.storageBudgetGb !== undefined ? { storageBudgetGb: clampNum(patch.storageBudgetGb, current.storageBudgetGb, 20, 4000) } : {}),
    ...(patch.movieStorageBudgetGb !== undefined ? { movieStorageBudgetGb: clampNum(patch.movieStorageBudgetGb, current.movieStorageBudgetGb, 0, 500) } : {}),
    ...(patch.minFreeSpaceGb !== undefined ? { minFreeSpaceGb: clampNum(patch.minFreeSpaceGb, current.minFreeSpaceGb, 20, 2000) } : {}),
    ...(patch.minMovieRating !== undefined ? { minMovieRating: clampNum(patch.minMovieRating, current.minMovieRating, 5.5, 9.5, false) } : {}),
    ...(patch.maxConcurrentDownloads !== undefined ? { maxConcurrentDownloads: clampNum(patch.maxConcurrentDownloads, current.maxConcurrentDownloads, 1, 10) } : {}),
    ...(patch.maxIncompleteGb !== undefined ? { maxIncompleteGb: clampNum(patch.maxIncompleteGb, current.maxIncompleteGb, 10, 1000) } : {}),
    ...(patch.staggerMinutes !== undefined ? { staggerMinutes: clampNum(patch.staggerMinutes, current.staggerMinutes, 0, 240) } : {}),
    ...(patch.watchedMovieRetentionDays !== undefined ? { watchedMovieRetentionDays: clampNum(patch.watchedMovieRetentionDays, current.watchedMovieRetentionDays, 1, 90) } : {}),
    ...(patch.watchedSeasonRetentionDays !== undefined ? { watchedSeasonRetentionDays: clampNum(patch.watchedSeasonRetentionDays, current.watchedSeasonRetentionDays, 1, 180) } : {}),
    ...(patch.staleMovieRetentionDays !== undefined ? { staleMovieRetentionDays: clampNum(patch.staleMovieRetentionDays, current.staleMovieRetentionDays, 3, 180) } : {}),
    ...(patch.movieRotationDays !== undefined ? { movieRotationDays: clampNum(patch.movieRotationDays, current.movieRotationDays, 0, 90) } : {}),
    ...(typeof patch.dryRun === 'boolean' ? { dryRun: patch.dryRun } : {}),
  };
  database().prepare("INSERT INTO metadata(name,value) VALUES('auto_request_settings',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(merged));
  return merged;
}

function logEvent(action: AutoRequestEvent['action'], mediaKey: string, title: string, reason: string, sizeBytes = 0, dryRun = false, now = Date.now()) {
  const db = database();
  db.prepare('INSERT INTO auto_request_events(created_at,action,media_key,title,reason,size_bytes,dry_run) VALUES(?,?,?,?,?,?,?)')
    .run(now, action, mediaKey, title, reason, Math.max(0, Math.floor(sizeBytes)), dryRun ? 1 : 0);
  db.prepare('DELETE FROM auto_request_events WHERE id NOT IN (SELECT id FROM auto_request_events ORDER BY id DESC LIMIT 200)').run();
}

export function listAutoManagedMedia(): AutoManagedItem[] {
  const rows = database().prepare('SELECT * FROM auto_managed_media ORDER BY CASE state WHEN \'available\' THEN 0 WHEN \'requested\' THEN 1 ELSE 2 END, requested_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map(r => ({
    mediaKey: String(r.media_key),
    mediaType: r.media_type === 'tv' ? 'tv' : 'movie',
    tmdbId: Number(r.tmdb_id),
    tvdbId: r.tvdb_id ? Number(r.tvdb_id) : null,
    arrId: r.arr_id ? Number(r.arr_id) : null,
    seasonNumber: r.season_number !== null && r.season_number !== undefined ? Number(r.season_number) : null,
    title: String(r.title),
    profileId: String(r.profile_id),
    reason: String(r.reason),
    score: Number(r.score || 0),
    pinned: Boolean(r.pinned),
    state: (r.state === 'available' || r.state === 'evicted' ? r.state : 'requested'),
    sizeBytes: Number(r.size_bytes || 0),
    requestedAt: Number(r.requested_at || 0),
    lastWatchedAt: Number(r.last_watched_at || 0),
    evictedAt: Number(r.evicted_at || 0),
  }));
}

export function listAutoRequestEvents(limit = 40): AutoRequestEvent[] {
  const rows = database().prepare('SELECT * FROM auto_request_events ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
  return rows.map(r => ({
    id: Number(r.id),
    createdAt: Number(r.created_at),
    action: String(r.action) as AutoRequestEvent['action'],
    mediaKey: String(r.media_key),
    title: String(r.title),
    reason: String(r.reason),
    sizeBytes: Number(r.size_bytes || 0),
    dryRun: Boolean(r.dry_run),
  }));
}

export function setAutoManagedPinned(mediaKey: string, pinned: boolean): boolean {
  const db = database();
  const row = db.prepare('SELECT title FROM auto_managed_media WHERE media_key=?').get(mediaKey) as { title: string } | undefined;
  if (!row) return false;
  db.prepare('UPDATE auto_managed_media SET pinned=? WHERE media_key=?').run(pinned ? 1 : 0, mediaKey);
  logEvent(pinned ? 'pin' : 'unpin', mediaKey, row.title, pinned ? 'Protected from automatic cleanup' : 'Eligible for automatic cleanup');
  return true;
}

export async function measureMediaDiskSpace(): Promise<{ freeBytes: number; totalBytes: number; mountPath: string }> {
  const mediaCandidates = ['/movies', '/tv', process.env.DOWNLOADS_PATH || '/downloads'].filter(Boolean);
  const existingMedia = mediaCandidates.filter(dir => existsSync(dir));
  const candidates = existingMedia.length > 0 ? existingMedia : [process.env.DATA_DIR || '/app/data'].filter(Boolean);
  let lowestFree = Infinity;
  let matchingTotal = 0;
  let chosen = candidates[0] || '/';
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try {
      const info = await statfs(dir);
      const free = Number(info.bavail) * Number(info.bsize);
      const total = Number(info.blocks) * Number(info.bsize);
      if (Number.isFinite(free) && free < lowestFree) {
        lowestFree = free;
        matchingTotal = total;
        chosen = dir;
      }
    } catch { /* ignore unavailable mount */ }
  }
  return { freeBytes: Number.isFinite(lowestFree) ? lowestFree : 0, totalBytes: matchingTotal, mountPath: chosen };
}

/** Find a ready local downloaded media file matching a TMDB movie or TV episode (for seamless mid-stream swap-over). */
export function findDownloadedNativeFile(
  tmdbId: number,
  type: 'movie' | 'tv',
  seasonNumber?: number,
  episodeNumber?: number,
): { fileId: string; itemId: string; filePath: string; durationSeconds: number } | null {
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  try {
    ensureNativeMediaTables();
    const db = stateDatabase();
    if (type === 'movie') {
      const row = db.prepare(`
        SELECT f.id AS file_id, m.id AS item_id, f.file_path, f.duration_ticks
        FROM native_media_items m
        JOIN native_media_files f ON f.item_id = m.id
        WHERE m.tmdb_id = ? AND lower(m.type) = 'movie'
        ORDER BY f.file_size DESC LIMIT 1
      `).get(tmdbId) as { file_id: string; item_id: string; file_path: string; duration_ticks?: number } | undefined;
      if (row && existsSync(row.file_path)) {
        return { fileId: row.file_id, itemId: row.item_id, filePath: row.file_path, durationSeconds: Math.round((row.duration_ticks || 0) / 10_000_000) };
      }
      return null;
    }
    const season = Number(seasonNumber || 1);
    const episode = Number(episodeNumber || 1);
    const row = db.prepare(`
      SELECT f.id AS file_id, e.id AS item_id, f.file_path, f.duration_ticks
      FROM native_media_items m
      JOIN native_media_episodes e ON e.series_id = m.id
      JOIN native_media_files f ON f.episode_id = e.id
      WHERE m.tmdb_id = ? AND lower(m.type) = 'series' AND e.season_number = ? AND e.episode_number = ?
      ORDER BY f.file_size DESC LIMIT 1
    `).get(tmdbId, season, episode) as { file_id: string; item_id: string; file_path: string; duration_ticks?: number } | undefined;
    if (row && existsSync(row.file_path)) {
      return { fileId: row.file_id, itemId: row.item_id, filePath: row.file_path, durationSeconds: Math.round((row.duration_ticks || 0) / 10_000_000) };
    }
    return null;
  } catch {
    return null;
  }
}

function tableExists(name: string): boolean {
  return Boolean(stateDatabase().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function isManuallyRequested(mediaType: 'movie' | 'tv', tmdbId: number): boolean {
  ensureUserRequestsTable();
  return Boolean(stateDatabase().prepare('SELECT 1 FROM user_requests WHERE media_type=? AND media_id=? LIMIT 1').get(mediaType, tmdbId));
}

function hasNativeMovie(tmdbId: number): boolean {
  ensureNativeMediaTables();
  return Boolean(stateDatabase().prepare("SELECT 1 FROM native_media_items WHERE tmdb_id=? AND lower(type)='movie' LIMIT 1").get(tmdbId));
}

function nativeSeasonEpisodeCount(tmdbId: number, seasonNumber: number): number {
  ensureNativeMediaTables();
  const row = stateDatabase().prepare(`
    SELECT COUNT(DISTINCT e.id) AS n
    FROM native_media_items m
    JOIN native_media_episodes e ON e.series_id = m.id
    JOIN native_media_files f ON f.episode_id = e.id
    WHERE m.tmdb_id = ? AND lower(m.type) = 'series' AND e.season_number = ?
  `).get(tmdbId, seasonNumber) as { n: number } | undefined;
  return Number(row?.n || 0);
}

/** Refresh actual disk sizes and availability states from Radarr/Sonarr for all active auto-managed items. */
async function syncAutoManagedSizes(deps: AutoRequestDeps) {
  const db = database();
  const active = listAutoManagedMedia().filter(i => i.state !== 'evicted');
  if (!active.length) return;
  const radarr = deps.radarr || new RadarrClient();
  const sonarr = deps.sonarr || new SonarrClient();
  const allSeries = sonarr.isConfigured() ? await sonarr.getAllSeries().catch(() => []) : [];

  for (const item of active) {
    if (item.mediaType === 'movie' && radarr.isConfigured()) {
      const movie = await radarr.getMovieByTmdb(item.tmdbId);
      if (movie) {
        const size = Number(movie.sizeOnDisk || 0);
        const state = movie.hasFile || size > 0 ? 'available' : item.state;
        db.prepare('UPDATE auto_managed_media SET arr_id=?, size_bytes=?, state=? WHERE media_key=?')
          .run(movie.id, size, state, item.mediaKey);
      }
    } else if (item.mediaType === 'tv' && sonarr.isConfigured()) {
      const series = allSeries.find(s => (item.arrId && s.id === item.arrId) || (item.tvdbId && s.tvdbId === item.tvdbId));
      if (series) {
        const season = series.seasons?.find(s => s.seasonNumber === item.seasonNumber);
        const size = Number(season?.statistics?.sizeOnDisk || 0);
        const state = (season?.statistics?.episodeFileCount || 0) > 0 || size > 0 ? 'available' : item.state;
        db.prepare('UPDATE auto_managed_media SET arr_id=?, size_bytes=?, state=? WHERE media_key=?')
          .run(series.id, size, state, item.mediaKey);
      }
    }
  }
}

/** Inspect watch state across ALL profiles to determine whether an auto-managed item is watched or actively in Continue Watching. */
function inspectItemWatchStatus(item: AutoManagedItem): { watched: boolean; inProgress: boolean; lastWatchedAt: number } {
  const db = stateDatabase();
  let watched = false;
  let inProgress = false;
  let lastWatchedAt = item.lastWatchedAt || 0;

  try {
    ensureNativeMediaTables();
    if (item.mediaType === 'movie') {
      const nativeRows = db.prepare(`
        SELECT h.played, h.position_ticks, h.duration_ticks, h.updated_at_ms
        FROM native_watch_history h
        JOIN native_media_items m ON m.id = h.item_id
        WHERE m.tmdb_id = ? AND lower(m.type) = 'movie'
      `).all(item.tmdbId) as Array<{ played: number; position_ticks: number; duration_ticks: number; updated_at_ms: number }>;
      for (const r of nativeRows) {
        if (r.updated_at_ms > lastWatchedAt) lastWatchedAt = r.updated_at_ms;
        if (r.played) watched = true;
        else if (r.position_ticks > 0 && (!r.duration_ticks || r.position_ticks < r.duration_ticks * 0.95)) inProgress = true;
      }
      if (tableExists('stream_progress')) {
        const sp = db.prepare('SELECT position_ticks, updated_at FROM stream_progress WHERE item_id=?').all(`tmdb-movie-${item.tmdbId}`) as Array<{ position_ticks: number; updated_at: number }>;
        for (const r of sp) {
          if (r.updated_at > lastWatchedAt) lastWatchedAt = r.updated_at;
          if (r.position_ticks > 0) inProgress = true;
        }
      }
    } else if (item.seasonNumber != null) {
      const nativeEps = db.prepare(`
        SELECT e.id, h.played, h.position_ticks, h.duration_ticks, h.updated_at_ms
        FROM native_media_items m
        JOIN native_media_episodes e ON e.series_id = m.id
        LEFT JOIN native_watch_history h ON h.item_id = e.id
        WHERE m.tmdb_id = ? AND lower(m.type) = 'series' AND e.season_number = ?
      `).all(item.tmdbId, item.seasonNumber) as Array<{ id: string; played: number | null; position_ticks: number | null; duration_ticks: number | null; updated_at_ms: number | null }>;
      const epIds = new Set(nativeEps.map(r => r.id));
      const playedEps = new Set<string>();
      for (const r of nativeEps) {
        if ((r.updated_at_ms || 0) > lastWatchedAt) lastWatchedAt = r.updated_at_ms || 0;
        if (r.played) playedEps.add(r.id);
        else if ((r.position_ticks || 0) > 0) inProgress = true;
      }
      if (epIds.size > 0 && playedEps.size === epIds.size) watched = true;
      else if (playedEps.size > 0) inProgress = true;

      if (tableExists('stream_progress')) {
        const sp = db.prepare('SELECT item_id, position_ticks, updated_at FROM stream_progress WHERE item_id LIKE ?')
          .all(`tmdb-ep-${item.tmdbId}-${item.seasonNumber}-%`) as Array<{ item_id: string; position_ticks: number; updated_at: number }>;
        for (const r of sp) {
          if (r.updated_at > lastWatchedAt) lastWatchedAt = r.updated_at;
          if (r.position_ticks > 0) inProgress = true;
        }
      }
    }
  } catch { /* conservative fallback: treat as not watched */ }

  if (lastWatchedAt > item.lastWatchedAt) {
    database().prepare('UPDATE auto_managed_media SET last_watched_at=? WHERE media_key=?').run(lastWatchedAt, item.mediaKey);
  }
  return { watched, inProgress, lastWatchedAt };
}

export async function evictAutoManagedItem(
  mediaKey: string,
  reason: string,
  deps: AutoRequestDeps = {},
  dryRun = false,
): Promise<boolean> {
  const db = database();
  const item = listAutoManagedMedia().find(i => i.mediaKey === mediaKey && i.state !== 'evicted');
  if (!item || item.pinned || isManuallyRequested(item.mediaType,item.tmdbId)) return false;
  const now = deps.nowMs ?? Date.now();
  if (dryRun) {
    logEvent('evict', item.mediaKey, item.title, `${reason} (dry run)`, item.sizeBytes, true, now);
    return true;
  }

  let deleted = false;
  if (item.mediaType === 'movie') {
    const radarr = deps.radarr || new RadarrClient();
    const movie = item.arrId ? { id: item.arrId } : await radarr.getMovieByTmdb(item.tmdbId);
    deleted = movie?.id ? await radarr.deleteMovie(movie.id, true) : true;
  } else if (item.seasonNumber != null) {
    const sonarr = deps.sonarr || new SonarrClient();
    let seriesId = item.arrId;
    if (!seriesId && item.tvdbId && sonarr.isConfigured()) {
      const all = await sonarr.getAllSeries();
      seriesId = all.find(s => s.tvdbId === item.tvdbId)?.id || null;
    }
    deleted = seriesId ? (await sonarr.unmonitorAndDeleteSeasonFiles(seriesId, item.seasonNumber)).success : true;
  }

  if (deleted) {
    db.prepare("UPDATE auto_managed_media SET state='evicted', evicted_at=?, size_bytes=0 WHERE media_key=?").run(now, item.mediaKey);
    logEvent('evict', item.mediaKey, item.title, reason, item.sizeBytes, false, now);
  }
  return deleted;
}

/**
 * Self-maintaining storage cleanup: ONLY touches unpinned `auto_managed_media` rows.
 * Never deletes manually requested or pre-existing library titles.
 */
export async function runAutoStorageCleanup(
  settings = getAutoRequestSettings(),
  deps: AutoRequestDeps = {},
): Promise<{ evicted: string[]; freedBytes: number }> {
  const now = deps.nowMs ?? Date.now();
  await syncAutoManagedSizes(deps);
  const disk = await (deps.getDiskSpace || measureMediaDiskSpace)();
  const active = listAutoManagedMedia().filter(i => i.state !== 'evicted');
  let totalAutoBytes = active.reduce((sum, i) => sum + reservedBytes(i), 0);
  let movieAutoBytes = active.filter(i => i.mediaType === 'movie').reduce((sum, i) => sum + reservedBytes(i), 0);
  let freeBytes = disk.freeBytes;

  const budgetBytes = settings.storageBudgetGb * GIB;
  const movieBudgetBytes = settings.movieStorageBudgetGb * GIB;
  const minFreeBytes = settings.minFreeSpaceGb * GIB;

  const evicted: string[] = [];
  let freedBytes = 0;

  const enriched = active.filter(item => !item.pinned).map(item => ({ item, status: inspectItemWatchStatus(item) }));

  // Pass 1: Time-based retention cleanup (watched movies, watched seasons, stale untouched movies).
  for (const { item, status } of enriched) {
    const idleAnchor = Math.max(status.lastWatchedAt, item.requestedAt);
    const idleDays = (now - idleAnchor) / 86_400_000;
    const requestedDays = (now - item.requestedAt) / 86_400_000;

    let reason = '';
    if (item.mediaType === 'movie' && status.watched && idleDays >= settings.watchedMovieRetentionDays) {
      reason = `Watched movie older than ${settings.watchedMovieRetentionDays}d`;
    } else if (item.mediaType === 'tv' && status.watched && idleDays >= settings.watchedSeasonRetentionDays) {
      reason = `Completed season older than ${settings.watchedSeasonRetentionDays}d`;
    } else if (item.mediaType === 'movie' && !status.watched && !status.inProgress && requestedDays >= settings.staleMovieRetentionDays) {
      reason = `Unwatched auto-fetched movie idle for ${settings.staleMovieRetentionDays}d`;
    }

    if (reason && await evictAutoManagedItem(item.mediaKey, reason, deps, settings.dryRun)) {
      evicted.push(item.mediaKey);
      freedBytes += item.sizeBytes;
      totalAutoBytes = Math.max(0, totalAutoBytes - item.sizeBytes);
      if (item.mediaType === 'movie') movieAutoBytes = Math.max(0, movieAutoBytes - item.sizeBytes);
      freeBytes += item.sizeBytes;
    }
  }

  // Pass 2: Hard pressure cleanup (disk free space below floor OR total/movie auto budget exceeded).
  const remaining = enriched
    .filter(({ item }) => !evicted.includes(item.mediaKey))
    .sort((a, b) => {
      // Evict watched first, then non-in-progress, then oldest requested; protect active Continue Watching (<45d) last.
      const aProtected = a.status.inProgress && (now - Math.max(a.status.lastWatchedAt, a.item.requestedAt)) < 45 * 86_400_000 ? 1 : 0;
      const bProtected = b.status.inProgress && (now - Math.max(b.status.lastWatchedAt, b.item.requestedAt)) < 45 * 86_400_000 ? 1 : 0;
      if (aProtected !== bProtected) return aProtected - bProtected;
      const aRank = a.status.watched ? 0 : 1;
      const bRank = b.status.watched ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
      return a.item.requestedAt - b.item.requestedAt;
    });

  for (const { item, status } of remaining) {
    const overMovieBudget = item.mediaType === 'movie' && movieAutoBytes > movieBudgetBytes;
    const overTotalBudget = totalAutoBytes > budgetBytes;
    const lowFreeSpace = disk.totalBytes > 0 && freeBytes < minFreeBytes;
    if (!overMovieBudget && !overTotalBudget && !lowFreeSpace) break;
    // Never evict an actively watched show (<45d idle) just for soft budget unless free disk is critically low.
    if (status.inProgress && !lowFreeSpace && (now - Math.max(status.lastWatchedAt, item.requestedAt)) < 45 * 86_400_000) continue;

    const reason = lowFreeSpace
      ? `Free disk below ${settings.minFreeSpaceGb} GB floor`
      : overMovieBudget
        ? `Auto-managed movies above ${settings.movieStorageBudgetGb} GB cap`
        : `Auto-managed media above ${settings.storageBudgetGb} GB budget`;

    if (await evictAutoManagedItem(item.mediaKey, reason, deps, settings.dryRun)) {
      evicted.push(item.mediaKey);
      freedBytes += item.sizeBytes;
      totalAutoBytes = Math.max(0, totalAutoBytes - item.sizeBytes);
      if (item.mediaType === 'movie') movieAutoBytes = Math.max(0, movieAutoBytes - item.sizeBytes);
      freeBytes += item.sizeBytes;
    }
  }

  return { evicted, freedBytes };
}

async function reconcileAutoRequestReservations(
  db: ReturnType<typeof stateDatabase>,
  tmdb: NonNullable<AutoRequestDeps['tmdb']>,
  sonarr: NonNullable<AutoRequestDeps['sonarr']>,
  radarr: NonNullable<AutoRequestDeps['radarr']>,
  now: number,
  ownsLease: () => boolean,
): Promise<Array<{ media_key: string; bytes: number; created: number }>> {
  const rows = db.prepare('SELECT media_key, bytes, created FROM auto_request_reservations').all() as Array<{
    media_key: string; bytes: number; created: number;
  }>;
  if (!rows.length) return [];
  let sonarrSeries: Awaited<ReturnType<SonarrClient['getAllSeriesStrict']>> | null | undefined;
  const remaining: Array<{ media_key: string; bytes: number; created: number }> = [];
  for (const row of rows) {
    if (!ownsLease()) {
      remaining.push(row);
      continue;
    }
    const movieMatch = /^movie:(\d+)$/.exec(row.media_key);
    if (movieMatch) {
      const tmdbId = Number(movieMatch[1]);
      if (!radarr.isConfigured() || typeof radarr.getMovieByTmdbStrict !== 'function') {
        remaining.push(row);
        continue;
      }
      const movie = await radarr.getMovieByTmdbStrict(tmdbId).catch(() => undefined);
      if (movie === undefined) {
        remaining.push(row);
        continue;
      }
      if (movie === null) {
        db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(row.media_key);
        continue;
      }
      stateTransaction(db, () => {
        if (!isManuallyRequested('movie', tmdbId)) {
          db.prepare(`INSERT OR IGNORE INTO auto_managed_media
            (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
            VALUES(?,?,?,NULL,?,NULL,?,?,?,?,0,'requested',0,?,0,0)`)
            .run(row.media_key, 'movie', tmdbId, movie.id || null, movie.title || `Movie ${tmdbId}`, 'default', 'Reconciled from pending auto-request reservation', 0, row.created || now);
        }
        db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(row.media_key);
      });
      continue;
    }
    const tvMatch = /^tv:(\d+):s(\d+)$/.exec(row.media_key);
    if (tvMatch) {
      const tmdbId = Number(tvMatch[1]);
      const season = Number(tvMatch[2]);
      if (!sonarr.isConfigured() || !tmdb.isConfigured() || typeof sonarr.getAllSeriesStrict !== 'function') {
        remaining.push(row);
        continue;
      }
      if (sonarrSeries === undefined) {
        sonarrSeries = await sonarr.getAllSeriesStrict().catch(() => null);
      }
      if (!sonarrSeries) {
        remaining.push(row);
        continue;
      }
      const tvdbId = await tmdb.getTvdbId(tmdbId).catch(() => null);
      if (typeof tvdbId !== 'number' || tvdbId <= 0) {
        remaining.push(row);
        continue;
      }
      const existing = sonarrSeries.find(s => s.tvdbId === tvdbId);
      const monitored = Boolean(existing?.monitored && existing.seasons?.some(s => s.seasonNumber === season && s.monitored));
      if (!monitored) {
        db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(row.media_key);
        continue;
      }
      stateTransaction(db, () => {
        if (!isManuallyRequested('tv', tmdbId)) {
          db.prepare(`INSERT OR IGNORE INTO auto_managed_media
            (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,0,'requested',0,?,0,0)`)
            .run(row.media_key, 'tv', tmdbId, tvdbId, existing?.id ?? null, season, `${existing?.title || `Series ${tmdbId}`} — Season ${season}`, 'default', 'Reconciled from pending auto-request reservation', 0, row.created || now);
        }
        db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(row.media_key);
      });
      continue;
    }
    remaining.push(row);
  }
  return remaining;
}

/**
 * Run one full intelligent auto-requesting + self-maintaining storage cycle.
 * 1) Runs storage cleanup first so space is freed before requesting anything new.
 * 2) Detects TV binges (>= threshold streamed episodes in HomeStream) and requests the rest of the season / next season via Sonarr.
 * 3) Requests strictly capped high-confidence recommended movies via Radarr (respecting daily & total movie limits + movie GB cap).
 */
export async function runAutoRequestCycle(deps: AutoRequestDeps = {}): Promise<{
  requested: string[];
  evicted: string[];
  skippedReason?: string;
}> {
  const started = performance.now();
  const settings = getAutoRequestSettings();
  const now = deps.nowMs ?? Date.now();
  const requested: string[] = [];
  const leaseDb = database();
  const token = randomUUID();
  const claim = leaseDb.prepare(`INSERT INTO auto_request_cycle_lease VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET token=excluded.token, expires=excluded.expires
    WHERE expires<?`).run(token, Date.now() + 120000, Date.now());
  if (!claim.changes) return { requested, evicted: [], skippedReason: 'Another auto-request cycle is running' };
  let leaseLost=false;
  const ownsLease=()=>!leaseLost&&Boolean(leaseDb.prepare('SELECT 1 FROM auto_request_cycle_lease WHERE id=1 AND token=? AND expires>?').get(token,Date.now()));
  const heartbeat = setInterval(() => {
    try{if(!leaseDb.prepare('UPDATE auto_request_cycle_lease SET expires=? WHERE id=1 AND token=?')
      .run(Date.now()+120000,token).changes)leaseLost=true;}catch{leaseLost=true;}
  },30000);
  heartbeat.unref();

  try {
    const cleanup = await runAutoStorageCleanup(settings, deps);
    if (!settings.enabled) {
      return { requested, evicted: cleanup.evicted, skippedReason: 'Auto-requesting is disabled' };
    }

    const db = database();
    const tmdb = deps.tmdb || new TmdbClient();
    const sonarr = deps.sonarr || new SonarrClient();
    const radarr = deps.radarr || new RadarrClient();

    const unconfirmed = await reconcileAutoRequestReservations(db, tmdb, sonarr, radarr, now, ownsLease);
    const disk = await (deps.getDiskSpace || measureMediaDiskSpace)();
    const active = listAutoManagedMedia().filter(i => i.state !== 'evicted');
    const unconfirmedBytes = unconfirmed.reduce((sum, r) => sum + r.bytes, 0);
    let totalAutoBytes = active.reduce((sum, i) => sum + reservedBytes(i), 0) + unconfirmedBytes;
    let movieAutoBytes = active
      .filter(i => i.mediaType === 'movie')
      .reduce((sum, i) => sum + reservedBytes(i), 0) + unconfirmed.filter(r => r.media_key.startsWith('movie:')).reduce((sum, r) => sum + r.bytes, 0);

    if (disk.totalBytes > 0 && disk.freeBytes < settings.minFreeSpaceGb * GIB) {
      observeRecommendation('auto-request', 'disk-floor', performance.now() - started);
      return { requested, evicted: cleanup.evicted, skippedReason: `Free space below ${settings.minFreeSpaceGb} GB floor` };
    }
    if (totalAutoBytes >= settings.storageBudgetGb * GIB) {
      observeRecommendation('auto-request', 'budget-full', performance.now() - started);
      return { requested, evicted: cleanup.evicted, skippedReason: `Auto-managed storage reached ${settings.storageBudgetGb} GB budget` };
    }

    // Staggering & separate /incomplete LVM-thin volume guardrails:
    // Keep ample headroom on qBittorrent's /incomplete disk for user requests, torrent streaming, and other downloads.
    const qbit = deps.qbit || new QBittorrentClient();
    const incomplete = await readIncompleteUsage(qbit);
    const incompleteLimitBytes = settings.maxIncompleteGb * GIB;
    if (qbit.isConfigured() && !incomplete.ok) {
      observeRecommendation('auto-request', 'qbit-unreachable', performance.now() - started);
      return {
        requested,
        evicted: cleanup.evicted,
        skippedReason: 'Paused: qBittorrent unreachable (protecting /incomplete volume)',
      };
    }
    if (incomplete.activeCount >= settings.maxConcurrentDownloads) {
      observeRecommendation('auto-request', 'queue-busy', performance.now() - started);
      return {
        requested,
        evicted: cleanup.evicted,
        skippedReason: `Paused while ${incomplete.activeCount} incomplete/moving download${incomplete.activeCount === 1 ? '' : 's'} active (limit ${settings.maxConcurrentDownloads})`,
      };
    }
    if (incomplete.committedBytes >= incompleteLimitBytes) {
      observeRecommendation('auto-request', 'incomplete-full', performance.now() - started);
      return {
        requested,
        evicted: cleanup.evicted,
        skippedReason: `Paused: /incomplete has ${(incomplete.committedBytes / GIB).toFixed(1)} GB committed (cap ${settings.maxIncompleteGb} GB — keeping headroom for user requests & other downloads)`,
      };
    }
    const physical = await (deps.getIncompleteDiskSpace || incompleteDiskSpace)();
    if (!physical || !Number.isFinite(physical.freeBytes) || !Number.isFinite(physical.totalBytes) || physical.totalBytes <= 0) {
      return { requested, evicted: cleanup.evicted, skippedReason: 'Paused: separate /incomplete filesystem headroom is unavailable' };
    }
    const pendingBytes = active.filter(i => i.state === 'requested').reduce((sum, i) => sum + reservedBytes(i), 0) + unconfirmedBytes;
    // Conservatively double-count requests already visible to qBittorrent until import completes.
    const protectedBytes = Math.max(0, physical.totalBytes - incompleteLimitBytes);
    const canFitIncomplete = (reserveBytes: number) =>
      incomplete.committedBytes + pendingBytes + reserveBytes <= incompleteLimitBytes &&
      physical.freeBytes - pendingBytes - reserveBytes >= protectedBytes &&
      totalAutoBytes + reserveBytes <= settings.storageBudgetGb * GIB;
    let incompleteSkippedReason: string | undefined;

    if (settings.staggerMinutes > 0) {
      const lastReq = db.prepare("SELECT MAX(requested_at) AS ts FROM auto_managed_media WHERE state!='evicted'").get() as { ts?: number | null } | undefined;
      const elapsedMs = lastReq?.ts ? now - Number(lastReq.ts) : Infinity;
      if (elapsedMs < settings.staggerMinutes * 60_000) {
        const waitMin = Math.ceil((settings.staggerMinutes * 60_000 - elapsedMs) / 60_000);
        observeRecommendation('auto-request', 'staggered', performance.now() - started);
        return {
          requested,
          evicted: cleanup.evicted,
          skippedReason: `Stagger cooldown active (${waitMin}m remaining before next auto-request)`,
        };
      }
    }

    // Request at most 1 item per cycle so each download can finish & import cleanly before the next starts.
    const perCycleCap = 1;
    const recentlyEvicted = new Set(
      (db.prepare("SELECT media_key FROM auto_managed_media WHERE state='evicted' AND evicted_at>?").all(now - 30 * 86_400_000) as Array<{ media_key: string }>).map(r => r.media_key)
    );
    const activeKeys = new Set(active.map(i => i.mediaKey));
    const reservedInCycle = new Set(unconfirmed.map(r => r.media_key));

    // --- 1. TV Binge Auto-Requesting (real HomeStream streams, NOT bulk Netflix CSV history) ---
    if (settings.tvBingeEnabled && sonarr.isConfigured() && tableExists('recommendation_playback_sessions')) {
      if (!canFitIncomplete(TV_INCOMPLETE_RESERVE_BYTES)) {
        incompleteSkippedReason = `Paused TV season auto-request: /incomplete has ${(incomplete.committedBytes / GIB).toFixed(1)} GB committed (needs 20 GB headroom under ${settings.maxIncompleteGb} GB cap)`;
      } else {
      const activeSeasons = active.filter(i => i.mediaType === 'tv').length;
      let seasonsAdded = 0;

      const sessionRows = db.prepare(`
        SELECT profile_id, playable_id, metadata_json, watch_seconds, completed, last_at
        FROM recommendation_playback_sessions
        WHERE session_id NOT LIKE 'manual-%'
          AND playable_id LIKE 'tmdb-ep-%'
          AND (watch_seconds >= 300 OR completed = 1)
          AND last_at >= ?
        ORDER BY last_at DESC
      `).all(now - 14 * 86_400_000) as Array<{
        profile_id: string; playable_id: string; metadata_json: string; watch_seconds: number; completed: number; last_at: number;
      }>;

      const showMap = new Map<string, {
        profileId: string; tmdbId: number; title: string;
        episodes: Set<string>; seasons: Map<number, Set<number>>; lastAt: number;
      }>();

      for (const row of sessionRows) {
        const m = /^tmdb-ep-(\d+)-(\d+)-(\d+)$/.exec(row.playable_id);
        if (!m) continue;
        const tmdbId = Number(m[1]), season = Number(m[2]), episode = Number(m[3]);
        const key = `${row.profile_id}:${tmdbId}`;
        let title = `Series ${tmdbId}`;
        try {
          const parsed = JSON.parse(row.metadata_json) as { seriesName?: string; title?: string };
          title = parsed.seriesName || parsed.title || title;
        } catch {}
        const entry = showMap.get(key) || {
          profileId: row.profile_id, tmdbId, title,
          episodes: new Set<string>(), seasons: new Map<number, Set<number>>(), lastAt: row.last_at,
        };
        entry.episodes.add(`${season}:${episode}`);
        const sSet = entry.seasons.get(season) || new Set<number>();
        sSet.add(episode);
        entry.seasons.set(season, sSet);
        if (row.last_at > entry.lastAt) entry.lastAt = row.last_at;
        showMap.set(key, entry);
      }

      const allSonarrSeries = await sonarr.getAllSeries().catch(() => []);
      for (const show of showMap.values()) {
        if (activeSeasons + seasonsAdded >= settings.maxAutoManagedSeasons) break;
        if (show.episodes.size < settings.tvEpisodeThreshold) continue;
        if (isManuallyRequested('tv', show.tmdbId)) continue;

        const latestSeason = Math.max(...show.seasons.keys());
        const watchedInSeason = show.seasons.get(latestSeason)!;
        const maxEpInSeason = Math.max(...watchedInSeason);

        const seasonsToRequest: Array<{ season: number; reason: string }> = [];
        const currentKey = `tv:${show.tmdbId}:s${latestSeason}`;
        if (!activeKeys.has(currentKey) && !recentlyEvicted.has(currentKey)) {
          seasonsToRequest.push({ season: latestSeason, reason: `Streamed ${show.episodes.size} episodes (binge trigger)` });
        }

        // Check if near end of current season -> also consider next released season
        if (tmdb.isConfigured()) {
          const details = await tmdb.getTvDetails(show.tmdbId).catch(() => null);
          const curSeasonInfo = details?.seasons?.find(s => s.seasonNumber === latestSeason);
          const nextSeasonInfo = details?.seasons?.find(s => s.seasonNumber === latestSeason + 1);
          const curEpCount = curSeasonInfo?.episodes?.length || curSeasonInfo?.episodeCount || 0;
          const nextKey = `tv:${show.tmdbId}:s${latestSeason + 1}`;
          const todayIso = new Date(now).toISOString().slice(0, 10);
          const nextHasReleased = nextSeasonInfo?.episodes?.some(e => !e.airDate || e.airDate <= todayIso);
          if (curEpCount > 0 && maxEpInSeason >= curEpCount - settings.tvNextSeasonLead && nextSeasonInfo && nextHasReleased && !activeKeys.has(nextKey) && !recentlyEvicted.has(nextKey)) {
            seasonsToRequest.push({ season: latestSeason + 1, reason: `Near end of Season ${latestSeason} (ep ${maxEpInSeason}/${curEpCount})` });
          }
        }

        const tvdbId = tmdb.isConfigured() ? await tmdb.getTvdbId(show.tmdbId).catch(() => null) : null;
        const existingSonarr = tvdbId ? allSonarrSeries.find(s => s.tvdbId === tvdbId) : undefined;

        for (const target of seasonsToRequest) {
          if (requested.length >= perCycleCap || activeSeasons + seasonsAdded >= settings.maxAutoManagedSeasons) break;
          const mediaKey = `tv:${show.tmdbId}:s${target.season}`;
          if (nativeSeasonEpisodeCount(show.tmdbId, target.season) >= 2) continue;
          const alreadyMonitored = existingSonarr?.monitored && existingSonarr.seasons?.some(s => s.seasonNumber === target.season && s.monitored);
          if (alreadyMonitored) continue;

          if (settings.dryRun) {
            logEvent('request', mediaKey, `${show.title} S${target.season}`, `${target.reason} (dry run)`, 0, true, now);
            requested.push(mediaKey);
            seasonsAdded++;
            continue;
          }

          if(!ownsLease())return {requested,evicted:cleanup.evicted,skippedReason:'Auto-request lease lost'};
          if (reservedInCycle.has(mediaKey)) continue;
          db.prepare('INSERT INTO auto_request_reservations VALUES(?,?,?)').run(mediaKey, TV_INCOMPLETE_RESERVE_BYTES, now);
          reservedInCycle.add(mediaKey);
          totalAutoBytes += TV_INCOMPLETE_RESERVE_BYTES;
          let res: Awaited<ReturnType<SonarrClient['requestSeries']>>;
          try {
            res = await sonarr.requestSeries(tvdbId || show.title, [target.season], getServerConfig().sonarrQualityProfileId);
          } catch {
            continue;
          }
          if (res.success) {
            stateTransaction(db, () => {
              db.prepare(`INSERT OR REPLACE INTO auto_managed_media
                (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,0,'requested',0,?,?,0)`)
                .run(mediaKey, 'tv', show.tmdbId, tvdbId ?? null, res.series?.id ?? null, target.season, `${show.title} — Season ${target.season}`, show.profileId, target.reason, show.episodes.size, now, show.lastAt);
              db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(mediaKey);
            });
            reservedInCycle.delete(mediaKey);
            logEvent('request', mediaKey, `${show.title} — Season ${target.season}`, target.reason, 0, false, now);
            activeKeys.add(mediaKey);
            requested.push(mediaKey);
            seasonsAdded++;
          }
        }
      }
      }
    }

    // --- 2. High-Confidence Movie Pre-Fetching + Rotation (strictly capped by daily count, total movie count, movie GB sub-cap, /incomplete headroom, and 1-per-cycle stagger) ---
    if (
      requested.length < perCycleCap &&
      settings.moviePrefetchEnabled &&
      settings.maxMoviesPerDay > 0 &&
      settings.maxAutoManagedMovies > 0 &&
      settings.movieStorageBudgetGb > 0 &&
      radarr.isConfigured()
    ) {
      if (!canFitIncomplete(MOVIE_INCOMPLETE_RESERVE_BYTES)) {
        incompleteSkippedReason = incompleteSkippedReason || `Paused movie auto-request: /incomplete has ${(incomplete.committedBytes / GIB).toFixed(1)} GB committed (needs 10 GB headroom under ${settings.maxIncompleteGb} GB cap)`;
      } else {
      const activeMovieItems = active.filter(i => i.mediaType === 'movie');
      const activeMovies = activeMovieItems.length;
      const startOfUtcDay = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
      const requestedToday = Number((db.prepare(
        "SELECT COUNT(*) n FROM auto_managed_media WHERE media_type='movie' AND requested_at>=?"
      ).get(startOfUtcDay) as { n: number } | undefined)?.n || 0);

      const dailyAllowance = Math.max(0, settings.maxMoviesPerDay - requestedToday);
      const needsRotation = activeMovies >= settings.maxAutoManagedMovies || movieAutoBytes + MOVIE_INCOMPLETE_RESERVE_BYTES > settings.movieStorageBudgetGb * GIB;
      const rotatableMovies = needsRotation && settings.movieRotationDays > 0
        ? activeMovieItems
          .filter(item => !item.pinned)
          .map(item => ({ item, status: inspectItemWatchStatus(item) }))
          .filter(({ item, status }) => {
            if (status.inProgress) return false;
            const ageDays = (now - item.requestedAt) / 86_400_000;
            return status.watched || ageDays >= settings.movieRotationDays;
          })
          .sort((a, b) => {
            const aRank = a.status.watched ? 0 : 1;
            const bRank = b.status.watched ? 0 : 1;
            if (aRank !== bRank) return aRank - bRank;
            return a.item.requestedAt - b.item.requestedAt;
          })
        : [];

      let moviesRemaining = needsRotation
        ? (rotatableMovies.length > 0 ? Math.min(dailyAllowance, 1) : 0)
        : Math.min(dailyAllowance, Math.max(0, settings.maxAutoManagedMovies - activeMovies));

      if (moviesRemaining > 0 && tableExists('recommendation_jobs')) {
        const profiles = readState<UserProfile[]>('profiles', []).filter(p => !isKids(p));
        const profileIds = profiles.length ? profiles.map(p => p.historyUserId||p.id) : ['default'];
        const nativeTmdbIds = new Set(listNativeLibraryItems({ type: 'Movie', limit: 5000 }).map(m => m.tmdbId).filter(Boolean));
        const movieCandidates: Array<{ item: MediaItem; profileId: string; confidence: number }> = [];

        for (const pid of profileIds) {
          const job = db.prepare("SELECT result FROM recommendation_jobs WHERE profile=? AND state='done' AND result IS NOT NULL ORDER BY created DESC LIMIT 1")
            .get(pid) as { result?: string } | undefined;
          if (!job?.result) continue;
          let feed: HomeResponse | null = null;
          try { feed = JSON.parse(job.result) as HomeResponse; } catch { continue; }
          const signals = recommendationSignals(pid);
          const topRows = (feed.sections || []).filter(s => s.id === 'recommended-for-you' || s.id === 'recommended-movies');
          for (const row of topRows) {
            for (const [idx, item] of row.items.slice(0, 12).entries()) {
              if (item.type !== 'Movie' || !item.tmdbId || item.source === 'native') continue;
              if (nativeTmdbIds.has(item.tmdbId) || hasNativeMovie(item.tmdbId)) continue;
              const cKey = contentKey(item);
              if (signals.blocked.has(cKey) || signals.failed.has(cKey)) continue;
              if (signals.recentItems.some(r => contentKey(r) === cKey)) continue;
              const rating = item.communityRating || 0;
              if (rating < settings.minMovieRating) continue;
              const evScore = evidenceBoost(evidenceFor(cKey), item, signals);
              const rankBonus = Math.max(0, 1 - idx * 0.08);
              const confidence = rankBonus + (rating - 7) * 0.4 + evScore;
              if (confidence < 1.15) continue;
              systemRecommender.recordPolicyCandidate(pid,item,confidence);
              movieCandidates.push({ item, profileId: pid, confidence });
            }
          }
        }

        movieCandidates.sort((a, b) => b.confidence - a.confidence);
        const seenMovie = new Set<number>();

        for (const cand of movieCandidates) {
          if (moviesRemaining <= 0 || requested.length >= perCycleCap) break;
          const tmdbId = cand.item.tmdbId!;
          if (seenMovie.has(tmdbId)) continue;
          seenMovie.add(tmdbId);
          const mediaKey = `movie:${tmdbId}`;
          if (activeKeys.has(mediaKey) || recentlyEvicted.has(mediaKey)) continue;
          if (isManuallyRequested('movie', tmdbId)) continue;
          const existingRadarr = await (radarr.getMovieByTmdbStrict?.(tmdbId) || radarr.getMovieByTmdb(tmdbId)).catch(() => undefined);
          if (existingRadarr !== null) continue;

          if (needsRotation) {
            // Free enough capacity, rather than assuming replacing one file always fits.
            let projected = movieAutoBytes;
            for (const entry of rotatableMovies) projected -= reservedBytes(entry.item);
            if (projected + MOVIE_INCOMPLETE_RESERVE_BYTES > settings.movieStorageBudgetGb * GIB) break;
          }
          const reason = `Top recommendation (rating ${(cand.item.communityRating || 0).toFixed(1)}, score ${cand.confidence.toFixed(2)})`;
          if (settings.dryRun) {
            if (needsRotation) {
              let remainingBytes = movieAutoBytes;
              while (rotatableMovies.length && (remainingBytes + MOVIE_INCOMPLETE_RESERVE_BYTES > settings.movieStorageBudgetGb * GIB || activeMovies >= settings.maxAutoManagedMovies && remainingBytes === movieAutoBytes)) {
                const toRotate = rotatableMovies.shift()!;
                const ageDays = Math.max(1, Math.floor((now - toRotate.item.requestedAt) / 86_400_000));
                const rotReason = toRotate.status.watched
                  ? `Rotated out watched movie to bring in fresher pick: ${cand.item.title}`
                  : `Rotated out after ${ageDays}d to bring in fresher pick: ${cand.item.title}`;
                await evictAutoManagedItem(toRotate.item.mediaKey, rotReason, deps, true);
                cleanup.evicted.push(toRotate.item.mediaKey);
                remainingBytes -= reservedBytes(toRotate.item);
              }
            }
            logEvent('request', mediaKey, cand.item.title, `${reason} (dry run)`, 0, true, now);
            requested.push(mediaKey);
            moviesRemaining--;
            continue;
          }

          if(!ownsLease())return {requested,evicted:cleanup.evicted,skippedReason:'Auto-request lease lost'};
          if (reservedInCycle.has(mediaKey)) continue;
          db.prepare('INSERT INTO auto_request_reservations VALUES(?,?,?)').run(mediaKey, MOVIE_INCOMPLETE_RESERVE_BYTES, now);
          reservedInCycle.add(mediaKey);
          totalAutoBytes += MOVIE_INCOMPLETE_RESERVE_BYTES;
          movieAutoBytes += MOVIE_INCOMPLETE_RESERVE_BYTES;
          let res: Awaited<ReturnType<RadarrClient['requestMovie']>>;
          try {
            res = await radarr.requestMovie(tmdbId, getServerConfig().radarrQualityProfileId, true);
          } catch {
            continue;
          }
          if (res.success) {
            stateTransaction(db, () => {
              db.prepare(`INSERT OR REPLACE INTO auto_managed_media
                (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
                VALUES(?,?,?,NULL,?,NULL,?,?,?,?,0,'requested',0,?,0,0)`)
                .run(mediaKey, 'movie', tmdbId, res.movie?.id || null, cand.item.title, cand.profileId, reason, cand.confidence, now);
              db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(mediaKey);
            });
            reservedInCycle.delete(mediaKey);
            logEvent('request', mediaKey, cand.item.title, reason, 0, false, now);
            activeKeys.add(mediaKey);
            requested.push(mediaKey);
            moviesRemaining--;
            if (needsRotation) {
              const initialMovieBytes = movieAutoBytes - MOVIE_INCOMPLETE_RESERVE_BYTES;
              let remainingBytes = initialMovieBytes;
              while (rotatableMovies.length && (remainingBytes + MOVIE_INCOMPLETE_RESERVE_BYTES > settings.movieStorageBudgetGb * GIB || (activeMovies >= settings.maxAutoManagedMovies && remainingBytes === initialMovieBytes))) {
                const toRotate = rotatableMovies.shift()!;
                const ageDays = Math.max(1, Math.floor((now - toRotate.item.requestedAt) / 86_400_000));
                const rotReason = toRotate.status.watched
                  ? `Rotated out watched movie to bring in fresher pick: ${cand.item.title}`
                  : `Rotated out after ${ageDays}d to bring in fresher pick: ${cand.item.title}`;
                const evictedOk = await evictAutoManagedItem(toRotate.item.mediaKey, rotReason, deps, false);
                if (!evictedOk) break;
                cleanup.evicted.push(toRotate.item.mediaKey);
                remainingBytes -= reservedBytes(toRotate.item);
                movieAutoBytes = Math.max(0, movieAutoBytes - reservedBytes(toRotate.item));
                totalAutoBytes = Math.max(0, totalAutoBytes - reservedBytes(toRotate.item));
              }
            }
          } else if (res.error === 'Movie already exists in Radarr; ownership remains manual') {
            db.prepare('DELETE FROM auto_request_reservations WHERE media_key=?').run(mediaKey);
            reservedInCycle.delete(mediaKey);
            totalAutoBytes = Math.max(0, totalAutoBytes - MOVIE_INCOMPLETE_RESERVE_BYTES);
            movieAutoBytes = Math.max(0, movieAutoBytes - MOVIE_INCOMPLETE_RESERVE_BYTES);
          }
        }
      }
      }
    }

    observeRecommendation('auto-request', requested.length || cleanup.evicted.length ? 'active' : 'idle', performance.now() - started);
    return {
      requested,
      evicted: cleanup.evicted,
      ...(requested.length === 0 && incompleteSkippedReason ? { skippedReason: incompleteSkippedReason } : {}),
    };
  } catch (err) {
    observeRecommendation('auto-request', 'failed', performance.now() - started);
    throw err;
  } finally {
    clearInterval(heartbeat);
    leaseDb.prepare('DELETE FROM auto_request_cycle_lease WHERE id=1 AND token=?').run(token);
  }
}

export async function autoRequestStatus(deps: AutoRequestDeps = {}) {
  const settings = getAutoRequestSettings();
  await syncAutoManagedSizes(deps).catch(() => {});
  const disk = await (deps.getDiskSpace || measureMediaDiskSpace)();
  const items = listAutoManagedMedia();
  const active = items.filter(i => i.state !== 'evicted');
  const autoManagedBytes = active.reduce((sum, i) => sum + reservedBytes(i), 0);
  const movieAutoBytes = active.filter(i => i.mediaType === 'movie').reduce((sum, i) => sum + reservedBytes(i), 0);
  const tvAutoBytes = active.filter(i => i.mediaType === 'tv').reduce((sum, i) => sum + i.sizeBytes, 0);
  const qbit = deps.qbit || new QBittorrentClient();
  const incomplete = await readIncompleteUsage(qbit);
  const physical=await (deps.getIncompleteDiskSpace||incompleteDiskSpace)();
  const reservations=database().prepare('SELECT media_key,bytes,created FROM auto_request_reservations').all() as Array<{media_key:string;bytes:number;created:number}>;
  const pending=active.filter(i=>i.state==='requested').reduce((sum,i)=>sum+reservedBytes(i),0)+reservations.reduce((sum,r)=>sum+r.bytes,0);
  const storage: StorageSnapshot = {
    freeBytes: disk.freeBytes,
    totalBytes: disk.totalBytes,
    autoManagedBytes,
    movieAutoBytes,
    tvAutoBytes,
    budgetBytes: settings.storageBudgetGb * GIB,
    movieBudgetBytes: settings.movieStorageBudgetGb * GIB,
    minFreeBytes: settings.minFreeSpaceGb * GIB,
    activeDownloads: incomplete.activeCount,
    movingDownloads: incomplete.movingCount,
    incompleteCommittedBytes: incomplete.committedBytes,
    incompleteDownloadedBytes: incomplete.downloadedBytes,
    incompleteLimitBytes: settings.maxIncompleteGb * GIB,
    incompleteReachable: incomplete.ok,
    incompleteHeadroomMeasured:physical!==null,
    incompleteFreeBytes:physical?.freeBytes??null,
    incompletePendingBytes:pending,
    mountPath: disk.mountPath,
  };
  return {
    pendingReservations:reservations,
    settings,
    storage,
    items,
    events: listAutoRequestEvents(40),
  };
}
