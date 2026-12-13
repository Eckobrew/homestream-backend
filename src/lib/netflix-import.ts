import { TmdbClient } from '@/lib/tmdb';
import type { MediaItem } from '@/types';
import { validLearningItem, bumpLearningRevision, recommendationSignals, contentKey } from '@/lib/recommendation-signals';
import { stateDatabase } from '@/state/database';
import { ensureNativeMediaTables, recordNativeWatchProgress } from '@/lib/native-media';
import { saveCatalogStreamProgress, saveCompletedCatalogProgress } from '@/lib/stream-progress';

export interface NetflixWatchEntry {
  rawTitle: string;
  rawDate: string;
  recordedAtMs: number;
}

export interface ParsedNetflixTitle {
  kind: 'episode' | 'movie';
  title: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeTitle?: string;
}

export interface NetflixImportMatch {
  netflixTitle: string;
  itemId: string;
  matchedTitle: string;
  type: 'movie' | 'episode';
  date: string;
  skippedStale?: boolean;
}

export interface NetflixImportUnmatched {
  title: string;
  date: string;
  reason: string;
}

export interface NetflixImportResult {
  totalRows: number;
  parsedEntries: number;
  matched: number;
  imported: number;
  skippedStale: number;
  dryRun: boolean;
  matches: NetflixImportMatch[];
  unmatched: NetflixImportUnmatched[];
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseNetflixDate(rawDate: string): number {
  const trimmed = rawDate.trim();
  if (!trimmed) return Date.now();

  // ISO or YYYY-MM-DD (or YYYY-MM-DD HH:MM:SS)
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T') + (trimmed.includes(':') ? 'Z' : 'T12:00:00Z'));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  // MM/DD/YY or MM/DD/YYYY (NetflixViewingHistory.csv default US format)
  const slashMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    const first = Number(slashMatch[1]);
    const second = Number(slashMatch[2]);
    let year = Number(slashMatch[3]);
    if (year < 100) year += year >= 70 ? 1900 : 2000;
    // If first > 12, treat as DD/MM/YYYY
    const month = first > 12 ? second : first;
    const day = first > 12 ? first : second;
    const ms = Date.UTC(year, month - 1, day, 12, 0, 0);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  const fallback = Date.parse(trimmed);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : Date.now();
}

export function parseNetflixCsv(csvText: string): { totalRows: number; entries: NetflixWatchEntry[] } {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return { totalRows: 0, entries: [] };
  }

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const titleIdx = header.indexOf('title');
  const dateIdx = header.indexOf('date') !== -1 ? header.indexOf('date') : header.indexOf('start time');
  const supplementalIdx = header.indexOf('supplemental video type');

  if (titleIdx === -1) {
    throw new Error('Invalid Netflix CSV: missing "Title" column');
  }

  const entries: NetflixWatchEntry[] = [];
  let totalRows = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length === 0) continue;
    totalRows++;

    const rawTitle = (cols[titleIdx] || '').trim();
    if (!rawTitle) continue;

    // Skip trailers/hooks/teasers in ViewingActivity.csv
    if (supplementalIdx !== -1 && cols[supplementalIdx] && cols[supplementalIdx].trim() !== '') {
      continue;
    }

    const rawDate = dateIdx !== -1 ? (cols[dateIdx] || '').trim() : '';
    entries.push({
      rawTitle,
      rawDate,
      recordedAtMs: parseNetflixDate(rawDate),
    });
  }

  return { totalRows, entries };
}

export function parseNetflixTitle(rawTitle: string): ParsedNetflixTitle {
  // Match e.g. "Stranger Things: Season 1: Chapter One: The Vanishing of Will Byers"
  const numberedSeason = rawTitle.match(/^(.+?):\s*(?:Season|Series|Part|Book|Volume|Collection)\s+(\d+)\s*:\s*(.+)$/i);
  if (numberedSeason) {
    return {
      kind: 'episode',
      title: rawTitle,
      seriesTitle: numberedSeason[1].trim(),
      seasonNumber: Number(numberedSeason[2]),
      episodeTitle: numberedSeason[3].trim(),
    };
  }

  // Match e.g. "The Queen's Gambit: Limited Series: Openings"
  const limitedSeries = rawTitle.match(/^(.+?):\s*Limited Series\s*:\s*(.+)$/i);
  if (limitedSeries) {
    return {
      kind: 'episode',
      title: rawTitle,
      seriesTitle: limitedSeries[1].trim(),
      seasonNumber: 1,
      episodeTitle: limitedSeries[2].trim(),
    };
  }

  return {
    kind: 'movie',
    title: rawTitle.trim(),
  };
}

function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function importNetflixWatchHistory(
  profileId: string,
  csvText: string,
  options: { dryRun?: boolean } = {}
): NetflixImportResult {
  const dryRun = Boolean(options.dryRun);
  const { totalRows, entries } = parseNetflixCsv(csvText);

  ensureNativeMediaTables();
  const db = stateDatabase();

  const movieRows = db
    .prepare("SELECT id, title FROM native_media_items WHERE lower(type) = 'movie'")
    .all() as Array<{ id: string; title: string }>;

  const seriesRows = db
    .prepare("SELECT id, title FROM native_media_items WHERE lower(type) = 'series'")
    .all() as Array<{ id: string; title: string }>;

  const episodeRows = db
    .prepare('SELECT id, series_id, season_number, name, runtime_seconds FROM native_media_episodes')
    .all() as Array<{
      id: string;
      series_id: string;
      season_number: number | null;
      name: string;
      runtime_seconds: number | null;
    }>;

  const moviesByNorm = new Map<string, { id: string; title: string; durationTicks: number }>();
  for (const m of movieRows) {
    const norm = normalizeTitle(m.title);
    if (norm && !moviesByNorm.has(norm)) {
      moviesByNorm.set(norm, { id: m.id, title: m.title, durationTicks: 0 });
    }
  }

  const seriesByNorm = new Map<string, { id: string; title: string }>();
  for (const s of seriesRows) {
    const norm = normalizeTitle(s.title);
    if (norm && !seriesByNorm.has(norm)) {
      seriesByNorm.set(norm, { id: s.id, title: s.title });
    }
  }

  const episodesBySeries = new Map<string, Array<{ id: string; seasonNumber: number | null; title: string; normTitle: string; durationTicks: number }>>();
  for (const ep of episodeRows) {
    const list = episodesBySeries.get(ep.series_id) || [];
    list.push({
      id: ep.id,
      seasonNumber: ep.season_number,
      title: ep.name,
      normTitle: normalizeTitle(ep.name),
      durationTicks: Number(ep.runtime_seconds || 0) * 10_000_000,
    });
    episodesBySeries.set(ep.series_id, list);
  }

  const matches: NetflixImportMatch[] = [];
  const unmatched: NetflixImportUnmatched[] = [];
  let imported = 0;
  let skippedStale = 0;

  for (const entry of entries) {
    const parsed = parseNetflixTitle(entry.rawTitle);

    if (parsed.kind === 'episode' && parsed.seriesTitle && parsed.episodeTitle) {
      const series = seriesByNorm.get(normalizeTitle(parsed.seriesTitle));
      if (series) {
        const eps = episodesBySeries.get(series.id) || [];
        const normEp = normalizeTitle(parsed.episodeTitle);
        const epMatch =
          eps.find((e) => e.normTitle === normEp && (parsed.seasonNumber == null || e.seasonNumber === parsed.seasonNumber)) ||
          eps.find((e) => e.normTitle === normEp);

        if (epMatch) {
          let isStale = false;
          if (!dryRun) {
            const res = recordNativeWatchProgress(
              profileId,
              epMatch.id,
              0,
              epMatch.durationTicks,
              true,
              series.id,
              0,
              entry.recordedAtMs
            );
            if (res.skippedStale) {
              skippedStale++;
              isStale = true;
            } else {
              imported++;
            }
          }
          matches.push({
            netflixTitle: entry.rawTitle,
            itemId: epMatch.id,
            matchedTitle: `${series.title} - ${epMatch.title}`,
            type: 'episode',
            date: entry.rawDate,
            ...(isStale ? { skippedStale: true } : {}),
          });
          continue;
        }
      }
    }

    // Movie match (also serves as fallback if a movie title had ": Season/Part X:" in it)
    const movie = moviesByNorm.get(normalizeTitle(entry.rawTitle));
    if (movie) {
      let isStale = false;
      if (!dryRun) {
        const res = recordNativeWatchProgress(
          profileId,
          movie.id,
          0,
          movie.durationTicks,
          true,
          undefined,
          0,
          entry.recordedAtMs
        );
        if (res.skippedStale) {
          skippedStale++;
          isStale = true;
        } else {
          imported++;
        }
      }
      matches.push({
        netflixTitle: entry.rawTitle,
        itemId: movie.id,
        matchedTitle: movie.title,
        type: 'movie',
        date: entry.rawDate,
        ...(isStale ? { skippedStale: true } : {}),
      });
      continue;
    }

    unmatched.push({
      title: entry.rawTitle,
      date: entry.rawDate,
      reason: parsed.kind === 'episode' ? 'Series or episode not found in native library' : 'Movie not found in native library',
    });
  }

  return {
    totalRows,
    parsedEntries: entries.length,
    matched: matches.length,
    imported,
    skippedStale,
    dryRun,
    matches,
    unmatched,
  };
}

/** Retain external history independently of downloaded files and playback telemetry. */
export async function importNetflixCatalogHistory(
  profileId: string, csvText: string,
  options: {
    dryRun?: boolean;
    search?: (query: string) => Promise<MediaItem[]>;
    syncProgress?: boolean;
    continueWatchingLimit?: number;
    continueWatchingMaxAgeDays?: number;
    getTvDetails?: (tmdbId: number) => Promise<MediaItem | null>;
  } = {},
) {
  const native = importNetflixWatchHistory(profileId, csvText, { dryRun: true });
  const { entries } = parseNetflixCsv(csvText);
  const client = new TmdbClient();
  const search = options.search || ((query: string) => client.search(query));
  const seeds = new Map<string, { title: string; type: 'Movie' | 'Series' }>();
  const seedKey = (title: string, type: string) => `${type}:${normalizeTitle(title)}`;
  for (const entry of entries) {
    const parsed = parseNetflixTitle(entry.rawTitle);
    const title = parsed.seriesTitle || parsed.title;
    const type = parsed.kind === 'episode' ? 'Series' : 'Movie';
    seeds.set(seedKey(title, type), { title, type });
  }
  const resolved = new Map<string, MediaItem>();
  const database = stateDatabase();
  if (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='netflix_title_resolutions'").get()) {
    const saved = database.prepare('SELECT raw_title,metadata_json FROM netflix_title_resolutions WHERE profile_id=?').all(profileId) as Array<{ raw_title: string; metadata_json: string }>;
    for (const row of saved) {
      const parsed = parseNetflixTitle(row.raw_title);
      resolved.set(seedKey(parsed.seriesTitle || parsed.title, parsed.kind === 'episode' ? 'Series' : 'Movie'), JSON.parse(row.metadata_json));
    }
  }
  const ambiguous: string[] = [];
  const searches = new Map<string, MediaItem[]>();
  const lookup = async (title: string) => {
    if (searches.has(title)) return searches.get(title)!;
    let items: MediaItem[];
    try { items = await search(title); } catch { items = []; }
    searches.set(title, items);
    return items;
  };
  // Sequential, deduplicated requests keep imports from competing with playback.
  for (const [key, seed] of seeds) {
    if (resolved.has(key)) continue;
    const candidates = await lookup(seed.title);
    const year = /\((\d{4})\)/.exec(seed.title)?.[1];
    const exact = candidates.filter(item => (seed.type !== 'Series' || item.type === 'Series')
      && normalizeTitle(item.title) === normalizeTitle(seed.title) && (!year || item.year === Number(year)));
    let unique = [...new Map(exact.map(item => [item.id, item])).values()];
    // Netflix also exports episodes as "Series title: Episode title", without a season.
    // Only resolve an exact, unique series prefix; never infer series completion.
    if (!unique.length && seed.type === 'Movie' && seed.title.includes(':')) {
      const parts = seed.title.split(':');
      while (parts.length > 1 && !unique.length) {
        parts.pop();
        const prefix = parts.join(':').trim();
        if (!prefix) break;
        const series = (await lookup(prefix)).filter(item => item.type === 'Series' && normalizeTitle(item.title) === normalizeTitle(prefix));
        unique = [...new Map(series.map(item => [item.id, item])).values()];
      }
    }
    if (unique.length === 1) resolved.set(key, unique[0]);
    else ambiguous.push(seed.title);
  }
  let stored = 0;
  let resolvedEntries = 0;
  const unresolved: NetflixImportUnmatched[] = [];
  const db = stateDatabase();
  if (!options.dryRun) db.exec('BEGIN IMMEDIATE');
  try {
    if (!options.dryRun) {
      db.exec(`CREATE TABLE IF NOT EXISTS netflix_watch_history (
        profile_id TEXT NOT NULL, raw_title TEXT NOT NULL, raw_date TEXT NOT NULL,
        watched_at INTEGER NOT NULL, metadata_json TEXT, imported_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id,raw_title,raw_date))`);
    }
    for (const entry of entries) {
      const parsed = parseNetflixTitle(entry.rawTitle);
      const item = resolved.get(seedKey(parsed.seriesTitle || parsed.title, parsed.kind === 'episode' ? 'Series' : 'Movie'));
      if (item) resolvedEntries++;
      else unresolved.push({ title: entry.rawTitle, date: entry.rawDate, reason: 'No unique exact catalogue match; retained for later resolution' });
      if (!options.dryRun) {
        const result = db.prepare(`INSERT INTO netflix_watch_history(profile_id,raw_title,raw_date,watched_at,metadata_json,imported_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id,raw_title,raw_date) DO UPDATE SET
          metadata_json=excluded.metadata_json WHERE netflix_watch_history.metadata_json IS NULL AND excluded.metadata_json IS NOT NULL`)
          .run(profileId, entry.rawTitle, entry.rawDate, entry.recordedAtMs, item ? JSON.stringify(item) : null, Date.now());
        stored += Number(result.changes);
      }
    }
    const result = options.dryRun ? native : importNetflixWatchHistory(profileId, csvText);
    if (stored) bumpLearningRevision(profileId);
    if (!options.dryRun) db.exec('COMMIT');
    const streamSync = !options.dryRun && options.syncProgress !== false
      ? await syncNetflixStreamProgress(profileId, {
          continueWatchingLimit: options.continueWatchingLimit,
          continueWatchingMaxAgeDays: options.continueWatchingMaxAgeDays,
          getTvDetails: options.getTvDetails,
        }).catch(() => ({ moviesMarked: 0, episodesMarked: 0, continueWatchingAdded: 0, continueWatchingSeries: [] as string[] }))
      : { moviesMarked: 0, episodesMarked: 0, continueWatchingAdded: 0, continueWatchingSeries: [] as string[] };
    return { ...result, stored, resolvedEntries, resolvedTitles: new Set([...resolved.values()].map(item => item.id)).size, distinctTitles: seeds.size,
      blankRows: native.totalRows - entries.length, unresolvedTitles: ambiguous, unresolved, ...streamSync };
  } catch (error) { if (!options.dryRun) db.exec('ROLLBACK'); throw error; }
}

export interface NetflixStreamSyncOptions {
  /** Max recent/high-affinity unfinished Netflix series to add to Continue Watching (default 20). */
  continueWatchingLimit?: number;
  /** Only add series watched within this many days to Continue Watching (default 365). */
  continueWatchingMaxAgeDays?: number;
  /** Optional custom TV details loader (defaults to TmdbClient.getTvDetails). */
  getTvDetails?: (tmdbId: number) => Promise<MediaItem | null>;
  /** Optional custom Continue Watching saver (defaults to saveCatalogStreamProgress). */
  saveContinueWatching?: (profileId: string, itemId: string, positionTicks: number, recordedAt: number) => Promise<void>;
  /** Override current timestamp (for deterministic testing). */
  nowMs?: number;
}

export interface NetflixStreamSyncResult {
  moviesMarked: number;
  episodesMarked: number;
  continueWatchingAdded: number;
  continueWatchingSeries: string[];
}

/**
 * Sync resolved Netflix history into stream_progress (watched state) and add up to
 * `continueWatchingLimit` recently watched, unfinished series to Continue Watching
 * without overwriting newer playback progress or flooding the row.
 */
export async function syncNetflixStreamProgress(
  profileId: string,
  options: NetflixStreamSyncOptions = {},
): Promise<NetflixStreamSyncResult> {
  const pid = (profileId || 'default').trim() || 'default';
  const db = stateDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='netflix_watch_history'").get()) {
    return { moviesMarked: 0, episodesMarked: 0, continueWatchingAdded: 0, continueWatchingSeries: [] };
  }

  const limit = Number.isInteger(options.continueWatchingLimit) && options.continueWatchingLimit! >= 0
    ? Math.min(40, options.continueWatchingLimit!)
    : 20;
  const maxAgeDays = Number.isFinite(options.continueWatchingMaxAgeDays) && options.continueWatchingMaxAgeDays! > 0
    ? options.continueWatchingMaxAgeDays!
    : 365;
  const now = options.nowMs ?? Date.now();
  const cutoffMs = now - maxAgeDays * 86_400_000;
  const todayIso = new Date(now).toISOString().slice(0, 10);

  const rows = db.prepare(
    'SELECT raw_title, watched_at, metadata_json FROM netflix_watch_history WHERE profile_id=? AND metadata_json IS NOT NULL ORDER BY watched_at DESC'
  ).all(pid) as Array<{ raw_title: string; watched_at: number; metadata_json: string }>;

  let moviesMarked = 0;
  let episodesMarked = 0;
  const seenMovies = new Set<number>();
  const seriesGroups = new Map<number, {
    tmdbId: number;
    title: string;
    latestWatchedAt: number;
    entries: Array<{ rawTitle: string; watchedAt: number }>;
  }>();

  for (const row of rows) {
    let item: MediaItem | null = null;
    try { item = JSON.parse(row.metadata_json) as MediaItem; } catch { continue; }
    const tmdbId = Number(item?.tmdbId || 0);
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) continue;

    if (item.type === 'Movie') {
      if (seenMovies.has(tmdbId)) continue;
      seenMovies.add(tmdbId);
      const durationTicks = item.totalDurationTicks || ((item.durationMinutes || 120) * 60 * 10_000_000);
      if (saveCompletedCatalogProgress(pid, `tmdb-movie-${tmdbId}`, durationTicks, row.watched_at)) {
        moviesMarked++;
      }
    } else if (item.type === 'Series') {
      const group = seriesGroups.get(tmdbId) || {
        tmdbId,
        title: item.title || '',
        latestWatchedAt: row.watched_at,
        entries: [],
      };
      if (row.watched_at > group.latestWatchedAt) group.latestWatchedAt = row.watched_at;
      group.entries.push({ rawTitle: row.raw_title, watchedAt: row.watched_at });
      seriesGroups.set(tmdbId, group);
    }
  }

  const client = new TmdbClient();
  const fetchTv = options.getTvDetails || (client.isConfigured() ? (id: number) => client.getTvDetails(id) : null);
  const saveResume = options.saveContinueWatching || saveCatalogStreamProgress;

  const sortedSeries = [...seriesGroups.values()].sort((a, b) => b.latestWatchedAt - a.latestWatchedAt);
  const signals = recommendationSignals(pid);
  const maxGenreWeight = Math.max(1, ...signals.genreWeights.values());
  let continueWatchingAdded = 0;
  let continueWatchingCount = 0;
  const continueWatchingSeries: string[] = [];
  const candidates: Array<{
    tmdbId: number;
    title: string;
    nextId: string;
    nextSeason: number;
    nextEpisode: number;
    latestWatchedAt: number;
    score: number;
  }> = [];

  if (fetchTv) {
    for (const group of sortedSeries) {
      let details: MediaItem | null = null;
      try { details = await fetchTv(group.tmdbId); } catch { details = null; }
      if (!details?.seasons?.length) continue;

      const allEpisodes: Array<{
        seasonNumber: number;
        episodeNumber: number;
        normName: string;
        durationTicks: number;
        airDate?: string;
      }> = [];

      for (const season of details.seasons) {
        if (!season.seasonNumber || season.seasonNumber <= 0) continue;
        for (const ep of season.episodes || []) {
          if (!ep.episodeNumber || ep.episodeNumber <= 0) continue;
          allEpisodes.push({
            seasonNumber: season.seasonNumber,
            episodeNumber: ep.episodeNumber,
            normName: normalizeTitle(ep.name || ''),
            durationTicks: ep.totalDurationTicks || ((ep.durationMinutes || details.durationMinutes || 45) * 60 * 10_000_000),
            airDate: ep.airDate,
          });
        }
      }
      if (!allEpisodes.length) continue;
      allEpisodes.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);

      let maxWatchedIdx = -1;
      const matchedEpIndices = new Set<number>();
      for (const entry of group.entries) {
        const parsed = parseNetflixTitle(entry.rawTitle);
        let epTitle = parsed.episodeTitle;
        let seasonNum = parsed.seasonNumber;
        if (!epTitle && entry.rawTitle.includes(':')) {
          epTitle = entry.rawTitle.slice(entry.rawTitle.indexOf(':') + 1).trim();
        }
        if (!epTitle) continue;
        const normEp = normalizeTitle(epTitle);
        if (!normEp) continue;

        let matchedIdx = -1;
        if (seasonNum != null) {
          matchedIdx = allEpisodes.findIndex(e => e.seasonNumber === seasonNum && e.normName === normEp);
        }
        if (matchedIdx === -1) {
          const byName = allEpisodes
            .map((e, idx) => ({ e, idx }))
            .filter(({ e }) => e.normName === normEp);
          if (byName.length === 1) matchedIdx = byName[0].idx;
        }
        if (matchedIdx === -1) continue;

        const ep = allEpisodes[matchedIdx];
        matchedEpIndices.add(matchedIdx);
        if (matchedIdx > maxWatchedIdx) maxWatchedIdx = matchedIdx;
        const epId = `tmdb-ep-${group.tmdbId}-${ep.seasonNumber}-${ep.episodeNumber}`;
        if (saveCompletedCatalogProgress(pid, epId, ep.durationTicks, entry.watchedAt)) {
          episodesMarked++;
        }
      }

      // Check existing stream_progress for this series so we never downgrade newer watches
      // or duplicate an active Continue Watching entry.
      const existingRows = db.prepare(`
        SELECT p.item_id, p.position_ticks, COALESCE(m.duration_ticks, 0) AS duration_ticks, COALESCE(m.hidden, 0) AS hidden
        FROM stream_progress p LEFT JOIN stream_resume_metadata m USING(profile_id, item_id)
        WHERE p.profile_id=? AND p.item_id LIKE ? AND p.position_ticks > 0
      `).all(pid, `tmdb-ep-${group.tmdbId}-%`) as Array<{ item_id: string; position_ticks: number; duration_ticks: number; hidden: number }>;

      let hasActiveResume = false;
      for (const existing of existingRows) {
        const m = /^tmdb-ep-\d+-(\d+)-(\d+)$/.exec(existing.item_id);
        if (!m) continue;
        const s = Number(m[1]), e = Number(m[2]);
        const idx = allEpisodes.findIndex(ep => ep.seasonNumber === s && ep.episodeNumber === e);
        const dur = existing.duration_ticks || (idx >= 0 ? allEpisodes[idx].durationTicks : 0);
        const isCompleted = dur > 0 && existing.position_ticks >= dur * 0.95;
        if (!existing.hidden && !isCompleted) hasActiveResume = true;
        if (isCompleted && idx > maxWatchedIdx) { maxWatchedIdx = idx; matchedEpIndices.add(idx); }
      }

      if (hasActiveResume) {
        continueWatchingCount++;
        continue;
      }

      const ageDays = Math.max(0, (now - group.latestWatchedAt) / 86_400_000);
      const watchedCount = matchedEpIndices.size;
      const seriesKey = contentKey({ id: `tmdb-tv-${group.tmdbId}`, tmdbId: group.tmdbId, type: 'Series', title: details.title || group.title } as MediaItem);
      const blocked = signals.blocked.has(seriesKey);
      // Skip single-episode trials older than 14 days (likely abandoned) and blocked/disliked series.
      const likelyDropped = ageDays > 14 && watchedCount < 2;
      const genres = details.genres || [];
      const genreScore = genres.length
        ? genres.reduce((sum, g) => sum + Math.max(0, (signals.genreWeights.get(g.toLowerCase()) || 0) / maxGenreWeight), 0) / genres.length
        : 0;
      const explicitBonus = Math.min(0.6, Math.max(0, signals.boosts.get(seriesKey) || 0) * 0.25);
      const isRecent = group.latestWatchedAt >= cutoffMs;
      const isStronglyRecommended = watchedCount >= 3 && (genreScore >= 0.45 || explicitBonus > 0);

      if (
        !blocked &&
        !likelyDropped &&
        limit > 0 &&
        (isRecent || isStronglyRecommended) &&
        maxWatchedIdx >= 0 &&
        maxWatchedIdx + 1 < allEpisodes.length
      ) {
        const nextEp = allEpisodes[maxWatchedIdx + 1];
        if (!nextEp.airDate || nextEp.airDate <= todayIso) {
          // Score combines recency decay, binge depth, and personal genre/rating affinity.
          const recencyScore = Math.exp(-ageDays / 45); // gradual decay across recent months
          const depthScore = Math.min(1, Math.log2(1 + watchedCount) / 3); // 1 ep=0.33, 3 ep=0.67, 7+ ep=1.0
          const score = recencyScore * 1.4 + depthScore * 1.2 + genreScore * 1.0 + explicitBonus;
          candidates.push({
            tmdbId: group.tmdbId,
            title: details.title || group.title,
            nextId: `tmdb-ep-${group.tmdbId}-${nextEp.seasonNumber}-${nextEp.episodeNumber}`,
            nextSeason: nextEp.seasonNumber,
            nextEpisode: nextEp.episodeNumber,
            latestWatchedAt: group.latestWatchedAt,
            score,
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score || b.latestWatchedAt - a.latestWatchedAt);
    for (const candidate of candidates) {
      if (continueWatchingCount >= limit) break;
      await saveResume(pid, candidate.nextId, 10_000_000, candidate.latestWatchedAt);
      continueWatchingAdded++;
      continueWatchingCount++;
      continueWatchingSeries.push(`${candidate.title} S${candidate.nextSeason}E${candidate.nextEpisode}`);
    }
  }

  return { moviesMarked, episodesMarked, continueWatchingAdded, continueWatchingSeries };
}

export interface NetflixTitleResolution {
  rawTitle: string;
  item: MediaItem;
  reviewRequired: boolean;
  reason: string;
}

/** Apply auditable, profile-specific corrections without inventing playback events. */
export function resolveNetflixHistory(profileId: string, resolutions: NetflixTitleResolution[]) {
  const validated = resolutions.map(resolution => {
    const item = validLearningItem(resolution.item);
    if (!item || item.type === 'Episode' || !resolution.rawTitle.trim() || !resolution.reason.trim()) {
      throw new Error('A resolution requires a valid movie or series, original title and reason');
    }
    return { ...resolution, item };
  });
  const db = stateDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS netflix_title_resolutions (
      profile_id TEXT NOT NULL,raw_title TEXT NOT NULL,metadata_json TEXT NOT NULL,
      review_required INTEGER NOT NULL,reason TEXT NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,raw_title))`);
    let updatedEntries = 0;
    for (const resolution of validated) {
      if (!db.prepare('SELECT 1 FROM netflix_watch_history WHERE profile_id=? AND raw_title=?').get(profileId, resolution.rawTitle)) {
        throw new Error('Resolution title is absent from this profile history');
      }
      const metadata = JSON.stringify(resolution.item);
      db.prepare(`INSERT INTO netflix_title_resolutions VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id,raw_title)
        DO UPDATE SET metadata_json=excluded.metadata_json,review_required=excluded.review_required,reason=excluded.reason,updated_at=excluded.updated_at`)
        .run(profileId, resolution.rawTitle, metadata, Number(resolution.reviewRequired), resolution.reason, Date.now());
      updatedEntries += Number(db.prepare(`UPDATE netflix_watch_history SET metadata_json=? WHERE profile_id=? AND raw_title=? AND metadata_json IS NOT ?`)
        .run(metadata, profileId, resolution.rawTitle, metadata).changes);
    }
    if (updatedEntries) bumpLearningRevision(profileId);
    db.exec('COMMIT');
    return { updatedEntries, resolvedTitles: validated.length, reviewRequired: validated.filter(row => row.reviewRequired).length };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
