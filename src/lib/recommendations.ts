import { catalogCertification, cachedCatalogCertification } from './parental-ratings';
import { enrichCandidates } from './recommendation-enrichment';
import { semanticShadowScores, semanticSupport } from './recommendation-semantic';
import { rememberOnlineCandidates } from './recommendation-online-ranker';
import { systemRecommender } from '@/recommender/system';
import { retrieveCollaborativeCandidates } from '@/recommender/collaborative';
import { buildDynamicMicroRows } from '@/recommender/slate';
import { getKidsWarnedKeys } from '@/recommender/llm-critic';
import { computeWatchTogetherBlend } from '@/recommender/llm-ultimate';
import { TraktSuggestions } from './trakt';
import { getServerConfig } from './config';
import { fuseCandidates, type CandidateList } from './recommendation-fusion';
import { sourceWeights, rememberCandidateSources } from './recommendation-source-learning';
import { cachedPlaybackAvailability, type PlaybackAvailability } from './playback-availability';
import { TmdbClient } from './tmdb';
import { readState, stateDatabase } from '@/state/database';
import { listNativeLibraryItems, getNativeLibraryRevision } from './native-media';
import { MediaItem, MediaRowSection, UserProfile } from '@/types';

import { contentKey, recommendationSignals, learningRevision, historyCutoff, viewingContext, type RecommendationSignals } from './recommendation-signals';
import { getWatchlist, type WatchlistItem } from './profile-features';
import { buildKidsNarrowRows, buildNarrowRows, selectRecommendationRows, type RecommendationRow } from './recommendation-rows';
import { isKids, type KidsRating } from './parental-store';

const MOVIE_GENRE_NAME_TO_ID: Record<string, number> = {
  action: 28,
  adventure: 12,
  animation: 16,
  comedy: 35,
  crime: 80,
  documentary: 99,
  drama: 18,
  family: 10751,
  fantasy: 14,
  history: 36,
  horror: 27,
  music: 10402,
  mystery: 9648,
  romance: 10749,
  'science fiction': 878,
  'sci-fi': 878,
  scifi: 878,
  thriller: 53,
  war: 10752,
  western: 37,
};

const TV_GENRE_NAME_TO_ID: Record<string, number> = {
  action: 10759,
  adventure: 10759,
  'action & adventure': 10759,
  animation: 16,
  anime: 16,
  comedy: 35,
  crime: 80,
  documentary: 99,
  drama: 18,
  family: 10751,
  fantasy: 10765,
  kids: 10762,
  mystery: 9648,
  'science fiction': 10765,
  'sci-fi': 10765,
  'sci-fi & fantasy': 10765,
  scifi: 10765,
  war: 10768,
  politics: 10768,
  western: 37,
};

function isReleasedItem(item: MediaItem): boolean {
  if (item.status === 'available' || item.source === 'native') return true;
  if (item.releaseDate) {
    const parsed = Date.parse(item.releaseDate);
    if (!Number.isNaN(parsed)) return parsed <= Date.now();
  }
  if (item.year && item.year > new Date().getFullYear()) return false;
  return true;
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function hydrateCatalogMetadata(items: MediaItem[]): MediaItem[] {
  if (!items.length) return items;
  try {
    const db = stateDatabase();
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_catalog'").get()) return items;
    const keys = [...new Set(items.filter(i => !i.posterUrl || !i.backdropUrl || !i.overview).map(contentKey))];
    if (!keys.length) return items;
    const metaByKey = new Map<string, {
      overview: string; runtime_minutes: number | null; community_rating: number | null;
      poster_url: string | null; backdrop_url: string | null;
    }>();
    for (let offset = 0; offset < keys.length; offset += 200) {
      const chunk = keys.slice(offset, offset + 200);
      const rows = db.prepare(
        `SELECT content_key, overview, runtime_minutes, community_rating, poster_url, backdrop_url
         FROM recommender_catalog WHERE content_key IN (${chunk.map(() => '?').join(',')})`,
      ).all(...chunk) as Array<{
        content_key: string; overview: string; runtime_minutes: number | null;
        community_rating: number | null; poster_url: string | null; backdrop_url: string | null;
      }>;
      for (const r of rows) metaByKey.set(r.content_key, r);
    }
    return items.map(item => {
      const meta = metaByKey.get(contentKey(item));
      if (!meta) return item;
      return {
        ...item,
        posterUrl: item.posterUrl || meta.poster_url || '',
        backdropUrl: item.backdropUrl || meta.backdrop_url || '',
        overview: item.overview || meta.overview || '',
        durationMinutes: item.durationMinutes ?? (meta.runtime_minutes ?? undefined),
        communityRating: item.communityRating ?? (meta.community_rating ?? undefined),
      };
    });
  } catch {
    return items;
  }
}

export async function backfillMissingArtworkFromTmdb(tmdb: TmdbClient, items: MediaItem[], maxLookups = 8): Promise<MediaItem[]> {
  if (!tmdb.isConfigured()) return items;
  const targets = [...new Map(
    items.filter(i => i.tmdbId && !i.posterUrl && !i.backdropUrl).map(i => [contentKey(i), i]),
  ).values()].slice(0, maxLookups);
  if (!targets.length) return items;

  const fetched = new Map<string, MediaItem>();
  await Promise.all(targets.map(async item => {
    const details = await withTimeout(
      item.type === 'Series' ? tmdb.getTvDetails(item.tmdbId!) : tmdb.getMovieDetails(item.tmdbId!),
      null,
      2500,
    );
    if (details && (details.posterUrl || details.backdropUrl)) {
      fetched.set(contentKey(item), details);
    }
  }));
  if (!fetched.size) return items;

  try {
    const db = stateDatabase();
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_catalog'").get()) {
      const upd = db.prepare(
        `UPDATE recommender_catalog
         SET poster_url = COALESCE(NULLIF(poster_url, ''), ?),
             backdrop_url = COALESCE(NULLIF(backdrop_url, ''), ?),
             overview = CASE WHEN length(overview) < length(?) THEN ? ELSE overview END
         WHERE content_key = ?`,
      );
      for (const [k, d] of fetched.entries()) {
        const ov = (d.overview || '').slice(0, 4000);
        upd.run(d.posterUrl || null, d.backdropUrl || null, ov, ov, k);
      }
    }
  } catch {
    // Best-effort catalog artwork backfill.
  }

  return items.map(item => {
    const d = fetched.get(contentKey(item));
    if (!d) return item;
    return {
      ...item,
      posterUrl: item.posterUrl || d.posterUrl || '',
      backdropUrl: item.backdropUrl || d.backdropUrl || '',
      overview: item.overview || d.overview || '',
      durationMinutes: item.durationMinutes ?? d.durationMinutes,
      communityRating: item.communityRating ?? d.communityRating,
    };
  });
}

function withTimeout<T>(promise: Promise<T>, fallback: T, ms = 2200): Promise<T> {
  if (process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND === '1') ms = Math.max(ms, 30000);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, () => {
      clearTimeout(timer); resolve(fallback);
    });
  });
}

export class SmartRecommendationEngine {
  private tmdb: TmdbClient;
  private availability = new Map<string, PlaybackAvailability>();

  constructor(tmdb?: TmdbClient) {
    this.tmdb = tmdb || new TmdbClient();
  }

  private getWatchlistSignals(userId?: string): WatchlistItem[] {
    if (!userId) return [];
    const profile = readState<UserProfile[]>('profiles', []).find(p => p.id === userId || p.historyUserId === userId);
    return getWatchlist(profile?.id || userId).slice(0, 12);
  }

  private getTopGenres(userId?: string, mediaFilter?: 'Movie' | 'Series'): string[] {
    const counts = new Map<string, number>();
    const addGenres = (raw: string[], weight: number) => {
      for (const g of raw) {
        const clean = g.trim();
        if (clean) counts.set(clean, (counts.get(clean) || 0) + weight);
      }
    };

    try {
      const db = stateDatabase();
      const rows = db
        .prepare(
          `SELECT m.genres_json, m.type, p.profile_id
           FROM native_watch_history p
           JOIN native_media_items m ON m.id = COALESCE(p.series_id, p.item_id)
           WHERE p.profile_id = ? AND julianday(p.last_played_at) >= julianday(?, 'unixepoch') AND (p.played = 1 OR p.watch_seconds >= 120)
           ${mediaFilter ? 'AND m.type = ?' : ''}
           ORDER BY p.last_played_at DESC
           LIMIT 35`
        )
        .all(userId || '', historyCutoff(userId || '') / 1000, ...(mediaFilter ? [mediaFilter] : [])) as Array<{
          genres_json?: string;
          type?: string;
          profile_id?: string;
        }>;
      for (const [index, row] of rows.entries()) {
        const genres = JSON.parse(row.genres_json || '[]') as unknown;
        if (Array.isArray(genres)) {
          const weight = 4 / (1 + index * 0.15);
          addGenres(genres.filter((g): g is string => typeof g === 'string'), weight);
        }
      }
    } catch {}

    if (counts.size === 0) {
      const library = listNativeLibraryItems({ type: mediaFilter, limit: 40 });
      for (const item of library) {
        addGenres(item.genres || [], 1);
      }
    }

    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([genre]) => genre)
      .slice(0, 6);
  }

  private mapGenreIds(genres: string[], mediaType: 'movie' | 'tv'): number[] {
    const map = mediaType === 'tv' ? TV_GENRE_NAME_TO_ID : MOVIE_GENRE_NAME_TO_ID;
    const ids: number[] = [];
    for (const g of genres) {
      const id = map[g.toLowerCase().trim()];
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  private async getRecentSeeds(
    userId?: string,
    mediaFilter?: 'Movie' | 'Series',
    limit = 3
  ): Promise<Array<{ tmdbId: number; title: string; type: 'movie' | 'tv' }>> {
    const rawSeeds: Array<{ id: string; title: string; type: 'Movie' | 'Series'; tmdbId?: number }> = [];
    const seenIds = new Set<string>();
    try {
      const db = stateDatabase();
      const rows = db
        .prepare(
          `SELECT COALESCE(p.series_id, p.item_id) AS seed_id, m.title, m.type, m.tmdb_id AS tmdbId
           FROM native_watch_history p
           JOIN native_media_items m ON m.id = COALESCE(p.series_id, p.item_id)
           WHERE p.profile_id = ? AND julianday(p.last_played_at) >= julianday(?, 'unixepoch') AND (p.played = 1 OR p.watch_seconds >= 120)
           ${mediaFilter ? 'AND m.type = ?' : ''}
           ORDER BY p.last_played_at DESC
           LIMIT 20`
        )
        .all(userId || '', historyCutoff(userId || '') / 1000, ...(mediaFilter ? [mediaFilter] : [])) as Array<{
          seed_id: string;
          title?: string;
          type?: string;
          tmdbId?: number;
        }>;
      for (const r of rows) {
        if (!r.seed_id || !r.title || seenIds.has(r.seed_id)) continue;
        seenIds.add(r.seed_id);
        rawSeeds.push({
          id: r.seed_id,
          title: r.title,
          type: r.type === 'Series' || r.type === 'Episode' ? 'Series' : 'Movie',
          tmdbId: typeof r.tmdbId === 'number' && r.tmdbId > 0 ? r.tmdbId : undefined,
        });
      }
    } catch {}


    const resolved: Array<{ tmdbId: number; title: string; type: 'movie' | 'tv' }> = [];
    const needSearch = rawSeeds.filter((s) => !s.tmdbId).slice(0, limit);
    for (const s of rawSeeds) {
      if (s.tmdbId) {
        resolved.push({ tmdbId: s.tmdbId, title: s.title, type: s.type === 'Series' ? 'tv' : 'movie' });
      }
    }
    if (resolved.length < limit && needSearch.length > 0 && this.tmdb.isConfigured()) {
      const found = await Promise.all(
        needSearch.map(async (s) => {
          const matches = await withTimeout(this.tmdb.search(s.title), [], 1800);
          const hit = matches.find((m) => m.type === s.type && typeof m.tmdbId === 'number' && m.tmdbId > 0);
          return hit?.tmdbId
            ? { tmdbId: hit.tmdbId, title: s.title, type: (hit.type === 'Series' ? 'tv' : 'movie') as 'movie' | 'tv' }
            : null;
        })
      );
      for (const entry of found) {
        if (entry && !resolved.some((r) => r.tmdbId === entry.tmdbId && r.type === entry.type)) {
          resolved.push(entry);
        }
      }
    }
    return resolved.slice(0, limit);
  }

  private getLibraryContext(userId?: string): {
    byTmdbKey: Map<string, MediaItem>;
    byTitle: Map<string, MediaItem>;
    watchedTmdbKeys: Set<string>;
    watchedItemIds: Set<string>;
    watchedItems: MediaItem[];
    libraryItems: MediaItem[];
  } {
    const libraryItems = listNativeLibraryItems({ limit: 5000 });
    const byTmdbKey = new Map<string, MediaItem>();
    const byTitle = new Map<string, MediaItem>();
    for (const item of libraryItems) {
      const kind = item.type === 'Series' ? 'tv' : 'movie';
      if (item.tmdbId) byTmdbKey.set(`${kind}:${item.tmdbId}`, item);
      byTitle.set(`${kind}:${item.title.toLowerCase().trim()}`, item);
    }
    const watchedTmdbKeys = new Set<string>();
    const watchedItemIds = new Set<string>();
    const watchedItems: MediaItem[] = [];
    const seenWatched = new Set<string>();
    const byId = new Map(libraryItems.map(item => [item.id, item]));
    try {
      const db = stateDatabase();
      const rows = db
        .prepare(
          `SELECT COALESCE(p.series_id, p.item_id) AS item_id, p.item_id AS watched_id, p.played, m.type, m.tmdb_id AS tmdbId
           FROM native_watch_history p
           JOIN native_media_items m ON m.id = COALESCE(p.series_id, p.item_id)
           WHERE p.profile_id = ? AND julianday(p.last_played_at) >= julianday(?, 'unixepoch') AND (p.played = 1 OR p.watch_seconds >= 120)
           ORDER BY p.last_played_at DESC
           LIMIT 5000`
        )
        .all(userId || '', historyCutoff(userId || '') / 1000) as Array<{ item_id: string; watched_id: string; played: number; type?: string; tmdbId?: number }>;
      const completedSeries = new Set((db.prepare(`SELECT e.series_id FROM native_media_episodes e
        LEFT JOIN native_watch_history h ON h.item_id=e.id AND h.profile_id=?
        WHERE EXISTS (SELECT 1 FROM native_media_files f WHERE f.episode_id=e.id)
        GROUP BY e.series_id HAVING COUNT(*)>0 AND SUM(CASE WHEN h.played=1 THEN 1 ELSE 0 END)=COUNT(*)`)
        .all(userId || '') as Array<{series_id:string}>).map(row => row.series_id));
      for (const row of rows) {
        const libItem = byId.get(row.item_id);
        if (libItem && !seenWatched.has(libItem.id)) {
          seenWatched.add(libItem.id);
          watchedItems.push(libItem);
        }
        if (row.type === 'Series' && !completedSeries.has(row.item_id) && !(row.watched_id === row.item_id && row.played)) continue;
        watchedItemIds.add(row.item_id);
        const kind = row.type === 'Series' ? 'tv' : 'movie';
        if (row.tmdbId) watchedTmdbKeys.add(`${kind}:${row.tmdbId}`);
      }
    } catch {}
    // Streamed movies share watched exclusions with library movies; series remain discoverable until completed.
    for (const item of recommendationSignals(userId || 'default').recentItems) {
      if (item.type === 'Movie' && item.tmdbId) watchedTmdbKeys.add(`movie:${item.tmdbId}`);
      const wKey = item.tmdbId ? `${item.type}:${item.tmdbId}` : item.id;
      if (!seenWatched.has(wKey)) {
        seenWatched.add(wKey);
        watchedItems.push(item);
      }
    }
    return { byTmdbKey, byTitle, watchedTmdbKeys, watchedItemIds, watchedItems, libraryItems };
  }

  private rankAndMix(
    candidates: MediaItem[],
    preferredGenres: string[],
    ctx: ReturnType<SmartRecommendationEngine['getLibraryContext']>,
    salt: string,
    limit = 40,
    preserveOrder = false,
    allowRewatches = false,
  ): MediaItem[] {
    const prefSet = new Set(preferredGenres.map((g) => g.toLowerCase().trim()));
    // Keep discovery stable throughout the day, with a small exploration component.
    const timeBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
    const dedup = new Map<string, { item: MediaItem; score: number }>();

    for (let idx = 0; idx < candidates.length; idx++) {
      const raw = candidates[idx];
      if (!isReleasedItem(raw)) continue;
      const kind = raw.type === 'Series' ? 'tv' : 'movie';
      const tmdbKey = raw.tmdbId ? `${kind}:${raw.tmdbId}` : '';
      const titleKey = `${kind}:${(raw.title || '').toLowerCase().trim()}`;
      const localMatch = (tmdbKey && ctx.byTmdbKey.get(tmdbKey)) || ctx.byTitle.get(titleKey);
      const item = localMatch || raw;

      const canonicalKey = item.tmdbId ? `${kind}:tmdb:${item.tmdbId}` : `id:${item.id}`;
      if (!allowRewatches && (ctx.watchedItemIds.has(item.id) || (tmdbKey && ctx.watchedTmdbKeys.has(tmdbKey)))) {
        continue;
      }

      const genreHits = (item.genres || []).reduce(
        (acc, g) => acc + (prefSet.has(g.toLowerCase().trim()) ? 1 : 0),
        0
      );
      const ratingScore = (item.communityRating || 6.5) * 4;
      const localBonus = localMatch ? 12 : 0;
      const dynamicJitter = stableHash(`${salt}:${timeBucket}:${canonicalKey}`) * 4;
      let availability = this.availability.get(canonicalKey);
      if (!availability) { availability = cachedPlaybackAvailability(item); this.availability.set(canonicalKey, availability); }
      const readiness = availability.state === 'playable' ? 10 : availability.state === 'release_found' ? 3 : availability.state === 'unavailable' ? -25 : availability.state === 'temporary_failure' ? -15 : 0;
      const score = preserveOrder ? -idx : genreHits * 10 + ratingScore + localBonus + readiness + dynamicJitter - idx * 0.15;

      const existing = dedup.get(canonicalKey);
      if (!existing || score > existing.score) {
        dedup.set(canonicalKey, { item, score });
      }
    }

    return [...dedup.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => entry.item);
  }

  async getDynamicRecommendations(userId?: string): Promise<{
    forYou: MediaItem[]; movies: MediaItem[]; tvShows: MediaItem[];
  }> {
    const sections = await this.getDynamicSections(userId);
    return {
      forYou: sections.find(s => s.id === 'recommended-for-you')?.items || [],
      movies: sections.find(s => s.id === 'recommended-movies')?.items || uniqueItems(sections.flatMap(s => s.items).filter(i => i.type === 'Movie')).slice(0, 40),
      tvShows: sections.find(s => s.id === 'recommended-tv-shows')?.items || uniqueItems(sections.flatMap(s => s.items).filter(i => i.type === 'Series')).slice(0, 40),
    };
  }

  private kidsProfileRating(userId?: string): KidsRating | null {
    if (!userId) return null;
    const profile = readState<UserProfile[]>('profiles', []).find(p => p.id === userId || p.historyUserId === userId);
    return profile && isKids(profile) ? profile.kidsRating : null;
  }

  async getDynamicSections(userId?: string, context = viewingContext()): Promise<MediaRowSection[]> {
    // Include history and library revisions so a completed watch or scan refreshes the feed.
    const kidsRating = this.kidsProfileRating(userId);
    const ctx = this.getLibraryContext(userId);
    const genres = this.getTopGenres(userId);
    const watchlist = this.getWatchlistSignals(userId);
    const signals = recommendationSignals(userId || 'default', context);
    const learnedGenres = [...signals.genreWeights].filter(([, weight]) => weight > 0).sort((a, b) => b[1] - a[1]).map(([genre]) => genre);
    const discoveryGenres = [...new Map([...learnedGenres, ...genres].map(genre => [genre.toLowerCase(), genre])).values()].slice(0, 10);
    const key = JSON.stringify([getServerConfig().traktEnabled, getServerConfig().traktClientId, process.env.DATA_DIR || '', getNativeLibraryRevision(), userId || '', kidsRating || '', this.tmdb.isConfigured(), genres, watchlist, context, learningRevision(userId || 'default'),
      [...ctx.watchedItemIds], ctx.libraryItems.map(i => [i.id, i.tmdbId, i.status])]);
    const cached = recommendationCache.get(key);
    if (cached && cached.expires > Date.now()) return structuredClone(await cached.value);
    const value = this.buildSections(userId, ctx, discoveryGenres, watchlist, signals, kidsRating);
    recommendationCache.set(key, { expires: Date.now() + 5 * 60 * 1000, value });
    // Bound memory across profiles and library revisions.
    while (recommendationCache.size > 32) recommendationCache.delete(recommendationCache.keys().next().value!);
    try { return structuredClone(await value); }
    catch (error) { recommendationCache.delete(key); throw error; }
  }

  private async buildSections(
    userId: string | undefined,
    ctx: ReturnType<SmartRecommendationEngine['getLibraryContext']>,
    genres: string[],
    watchlist: WatchlistItem[],
    signals: RecommendationSignals,
    kidsRating: KidsRating | null = null,
  ): Promise<MediaRowSection[]> {
    const isKidsMode = Boolean(kidsRating);
    const kidsMovieExclude = [27, 80, 53, 10752]; // Horror, Crime, Thriller, War
    const kidsTvExclude = [80, 10768, 10766]; // Crime, War & Politics, Soap
    const kidsAllowedGenres = new Set(['animation', 'family', 'kids', 'adventure', 'comedy', 'fantasy', 'music', 'science fiction', 'action & adventure', 'sci-fi & fantasy']);
    const seedsPromise = (async () => {
      const watchedSeeds = this.tmdb.isConfigured() ? await this.getRecentSeeds(userId, undefined, 8) : [];
      const streamSeeds = signals.recentItems.filter(item => item.tmdbId).map(item => ({
        tmdbId: item.tmdbId!, title: item.title, type: item.type === 'Movie' ? 'movie' as const : 'tv' as const,
      }));
      const seeds = [...new Map([...streamSeeds, ...watchedSeeds].map(seed => [`${seed.type}:${seed.tmdbId}`, seed])).values()].slice(0, 8);
      return seeds;
    })();
    const seedRowsPromise = seedsPromise.then(seeds => Promise.all(seeds.map(async (seed, index) => ({
        purpose: 'similar' as const, seedPriority: index,
        id: `recommended-because-${seed.type}-${seed.tmdbId}`,
        title: `Because You Watched ${seed.title}`,
        items: (await Promise.all([1, 2, 3, 4].map(page =>
          withTimeout(this.tmdb.getRecommendations(seed.tmdbId, seed.type, page), [])))).flat(),
      }))));
    const extraCandidatesPromise = seedsPromise.then(async seeds => {
      const selected = seeds.slice(0, 3);
      const [similar, metadata, trakt] = await Promise.all([
        Promise.all(selected.map(seed => withTimeout(this.tmdb.getSimilar(seed.tmdbId, seed.type), []))),
        Promise.all(selected.map(seed => withTimeout(this.tmdb.getMetadataCandidates(seed.tmdbId, seed.type), { seed: null, items: [] }, 4000))),
        isKidsMode ? Promise.resolve([] as MediaItem[]) : withTimeout(new TraktSuggestions().candidates(selected, this.tmdb), [], 6500),
      ]);
      return { similar: similar.flat(), metadata: metadata.flatMap(result => result.items), seeds: metadata.flatMap(result => result.seed ? [result.seed] : []), trakt };
    });
    const baseGenres = isKidsMode
      ? [...genres.filter(g => kidsAllowedGenres.has(g.toLowerCase().trim())), 'Animation', 'Family', 'Kids', 'Adventure', 'Comedy', 'Fantasy', 'Music', 'Science Fiction']
      : [...genres, 'Action', 'Comedy', 'Drama', 'Crime',
          'Science Fiction', 'Documentary', 'Animation', 'Mystery', 'Family', 'Romance',
          'Horror', 'Thriller', 'Fantasy', 'History', 'War', 'Music', 'Western', 'Adventure'];
    const genreNames = [...new Map(baseGenres.map(genre => [genre.toLowerCase().trim(), genre] as const)).values()].slice(0, isKidsMode ? 10 : 18);
    const genreRowsPromise = this.tmdb.isConfigured() ? Promise.all(genreNames.map(async genre => {
      const items = (await Promise.all((['movie', 'tv'] as const).map(async type => {
        const ids = this.mapGenreIds([genre], type);
        if (!ids.length) return [];
        return (await Promise.all([1, 2].map(page => withTimeout(this.tmdb.discover({
          type,
          withGenres: ids,
          ...(isKidsMode ? {
            withoutGenres: type === 'movie' ? kidsMovieExclude : kidsTvExclude,
            ...(type === 'movie' && kidsRating ? { certificationCountry: 'GB', certificationLte: kidsRating } : {}),
          } : {}),
          page,
          voteAverageGte: 6,
          voteCountGte: isKidsMode ? 20 : 50,
        }), [])))).flat();
      }))).flat();
      return { purpose: 'genre' as const, affinityGenres: [genre], id: `recommended-genre-${genre.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        title: genres.includes(genre) ? `${genre} Picks for You` : `Explore ${genre}`, items };
    })) : genreNames.map(genre => ({
      purpose: 'genre' as const, affinityGenres: [genre],
      id: `recommended-genre-${genre.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title: `${genre} in Your Library`,
      items: ctx.libraryItems.filter(i => i.genres.some(g => g.toLowerCase() === genre.toLowerCase())),
    }));
    const trendingPromise = !this.tmdb.isConfigured()
      ? Promise.resolve([] as MediaItem[])
      : isKidsMode
        ? Promise.all([
            withTimeout(this.tmdb.discover({ type: 'movie', withGenres: [16, 10751], withoutGenres: kidsMovieExclude, certificationCountry: 'GB', certificationLte: kidsRating!, voteAverageGte: 6, voteCountGte: 20 }), []),
            withTimeout(this.tmdb.discover({ type: 'tv', withGenres: [10762], withoutGenres: kidsTvExclude, voteAverageGte: 6, voteCountGte: 10 }), []),
          ]).then(parts => parts.flat())
        : withTimeout(this.tmdb.getTrending('week'), []);
    const watchlistRowsPromise = Promise.all(watchlist.slice(0, 3).map(async (saved, index) => {
      const local = ctx.libraryItems.find(item => item.id === saved.itemId);
      const match = /^tmdb-(?:movie-|tv-)?(\d+)$/.exec(saved.itemId);
      const tmdbId = local?.tmdbId || (match ? Number(match[1]) : undefined);
      const type = saved.type === 'Series' ? 'tv' : 'movie';
      const items = this.tmdb.isConfigured() && tmdbId
        ? await withTimeout(this.tmdb.getRecommendations(tmdbId, type), []) : [];
      return { id: `recommended-watchlist-${saved.itemId}`, title: `More Like ${saved.title}`,
        purpose: 'watchlist' as const, seedPriority: index, items };
    }));
    const likedRowsPromise = Promise.all(signals.ratedItems.slice(0, 3).map(async item => ({
      id: `recommended-liked-${item.id}`, title: `Because You Like ${item.title}`, purpose: 'similar' as const,
      items: this.tmdb.isConfigured() && item.tmdbId ? await withTimeout(this.tmdb.getRecommendations(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv'), []) : [],
    })));
    const [seedRows, genreRows, trending, watchlistRows, likedRows, enriched, extra] = await Promise.all([seedRowsPromise, genreRowsPromise,
      trendingPromise, watchlistRowsPromise, likedRowsPromise,
      Promise.all([...(isKidsMode ? [] : signals.peerItems), ...signals.ratedItems].slice(0, 12).map(async item => {
        const local = ctx.libraryItems.find(candidate => candidate.tmdbId && candidate.tmdbId === item.tmdbId && candidate.type === item.type);
        if (local) return local;
        if (!item.tmdbId || !this.tmdb.isConfigured()) return null;
        return withTimeout(this.tmdb.getRecommendationMetadata(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv'), null);
      })), extraCandidatesPromise,
    ]);
    // Saved titles already present in the candidate pool or library contribute explicit taste signals.
    const savedIds = new Set(watchlist.map(saved => saved.itemId));
    const savedGenres = [...ctx.libraryItems, ...genreRows.flatMap(row => row.items), ...seedRows.flatMap(row => row.items)]
      .filter(item => savedIds.has(item.id)).flatMap(item => item.genres);
    const learnedGenres = [...signals.genreWeights].filter(([, weight]) => weight > 0).sort((a, b) => b[1] - a[1]).map(([genre]) => genre);
    const preferredGenres = [...new Map([...learnedGenres, ...savedGenres, ...genres].map(genre => [genre.toLowerCase(), genre])).values()].slice(0, 10);
    const localTwoTowerItems: MediaItem[] = [];
    if (systemRecommender.getStageConfig().stage !== 'shadow' && systemRecommender.isEligibleForLive(userId || 'default')) {
      try {
        const preview = systemRecommender.previewRetrieval(userId || 'default', 40);
        for (const c of preview.candidates) {
          const tmdbKey = `${c.mediaType}:${c.tmdbId}`;
          const local = ctx.byTmdbKey.get(tmdbKey);
          localTwoTowerItems.push(local || {
            id: `tmdb-${c.mediaType}-${c.tmdbId}`,
            tmdbId: c.tmdbId,
            type: c.mediaType === 'tv' ? 'Series' : 'Movie',
            title: c.title,
            year: c.year ?? undefined,
            genres: c.genres,
            overview: '',
            communityRating: c.communityRating ?? undefined,
            posterUrl: '',
            backdropUrl: '',
            source: c.isLocal ? 'native' : 'tmdb',
            status: c.isLocal ? 'available' : 'not_requested',
          });
        }
      } catch {
        // Live local retrieval failures must never break feed generation.
      }
    }
    const cfMediaItems: MediaItem[] = [];
    try {
      const cfCandidates = retrieveCollaborativeCandidates(signals, { limit: 40, isKids: isKidsMode, profileId: userId || 'default' });
      for (const c of cfCandidates) {
        const tmdbKey = `${c.mediaType}:${c.tmdbId}`;
        const local = ctx.byTmdbKey.get(tmdbKey);
        cfMediaItems.push(local || {
          id: `tmdb-${c.mediaType}-${c.tmdbId}`,
          tmdbId: c.tmdbId,
          type: c.mediaType === 'tv' ? 'Series' : 'Movie',
          title: c.title,
          year: c.year ?? undefined,
          genres: c.genres,
          overview: '',
          communityRating: c.communityRating ?? undefined,
          posterUrl: '',
          backdropUrl: '',
          source: c.isLocal ? 'native' : 'tmdb',
          status: c.isLocal ? 'available' : 'not_requested',
        });
      }
    } catch {
      // Collaborative lookup failures must never break feed generation.
    }
    const hydratedTwoTower = await backfillMissingArtworkFromTmdb(this.tmdb, hydrateCatalogMetadata(localTwoTowerItems), 8);
    const readyTwoTower = hydratedTwoTower.filter(i => i.source === 'native' || i.posterUrl || i.backdropUrl);
    const hydratedCf = await backfillMissingArtworkFromTmdb(this.tmdb, hydrateCatalogMetadata(cfMediaItems), 8);
    const readyCf = hydratedCf.filter(i => i.source === 'native' || i.posterUrl || i.backdropUrl);
    const lists: CandidateList[] = [
      ...[...seedRows, ...watchlistRows, ...likedRows].map(row => ({ source: 'tmdb_recommendations' as const, items: row.items })),
      ...genreRows.map(row => ({ source: this.tmdb.isConfigured() ? 'tmdb_discovery' as const : 'library' as const, items: row.items })),
      { source: 'tmdb_discovery', items: trending }, { source: 'library', items: ctx.libraryItems },
      ...(readyCf.length ? [{ source: 'collaborative_ease' as const, items: readyCf }] : []),
      ...(readyTwoTower.length ? [{ source: 'local_two_tower' as const, items: readyTwoTower }] : []),
      ...(isKidsMode ? [] : [{ source: 'household' as const, items: enriched.filter((item): item is MediaItem => Boolean(item) && signals.peerItems.some(peer => contentKey(peer) === contentKey(item!))) }]),
      { source: 'tmdb_similarity', items: extra.similar }, { source: 'metadata', items: extra.metadata }, { source: 'trakt', items: extra.trakt },
    ];
    const fusion = fuseCandidates(lists, sourceWeights(userId || 'default'), [...extra.seeds, ...signals.ratedItems]);
    const kidsWarned = isKidsMode ? (() => { try { return getKidsWarnedKeys(); } catch { return new Set<string>(); } })() : new Set<string>();
    const safePool = isKidsMode && kidsWarned.size > 0
      ? fusion.items.filter(item => !kidsWarned.has(contentKey(item)))
      : fusion.items;
    const ranked = this.rankAndMix(safePool, preferredGenres, ctx, `${userId}:pool`, 2000, false, isKidsMode);
    const [metadataSupport, semantic] = await Promise.all([enrichCandidates(ranked,this.tmdb,signals).catch(()=>new Map<string,number>()),semanticSupport(ranked,signals,userId||'default').catch(()=>new Map<string,number>())]);
    const support = new Map(ranked.map(item=>[contentKey(item),(metadataSupport.get(contentKey(item))||0)+(semantic.get(contentKey(item))||0)]));
    const year = new Date().getFullYear();
    const activePid = userId || 'default';
    const watchTogetherRows: RecommendationRow[] = (() => {
      try {
        const allProfiles = readState<UserProfile[]>('profiles', []);
        const other = allProfiles.find(p => (p.historyUserId || p.id) !== activePid);
        if (!other) return [];
        const otherPid = other.historyUserId || other.id;
        const blend = computeWatchTogetherBlend(activePid, otherPid, { limit: 15 });
        if (blend.items.length < 5) return [];
        const slug = otherPid.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 24) || 'peer';
        return [{ purpose: 'personal', id: `recommended-narrow-watch-together-${slug}`, title: blend.title, items: blend.items }];
      } catch {
        return [];
      }
    })();
    const proposals: RecommendationRow[] = isKidsMode
      ? [
          { purpose: 'personal', id: 'recommended-for-you', title: 'Recommended for You', items: ranked },
          ...(ctx.watchedItems.length ? [{ purpose: 'library' as const, id: 'recommended-watch-again', title: 'Watch Again', items: ctx.watchedItems }] : []),
          ...seedRows,
          ...watchlistRows,
          ...likedRows,
          { purpose: 'personal', id: 'recommended-movies', title: 'Family Movie Night', items: ranked.filter(i => i.type === 'Movie') },
          { purpose: 'personal', id: 'recommended-tv-shows', title: 'Kids & Family Shows', items: ranked.filter(i => i.type === 'Series') },
          { purpose: 'short', id: 'recommended-short', title: 'Short Cartoons & Episodes', items: ranked.filter(i => (i.durationMinutes || 0) > 0 && i.durationMinutes! <= 35) },
          { purpose: 'recent', id: 'recommended-new', title: 'Newer Kids Releases', items: ranked.filter(i => (i.year || 0) >= year - 3) },
          { purpose: 'rated', id: 'recommended-rated', title: 'Top Rated for Kids', items: ranked.filter(i => (i.communityRating || 0) >= 7.5) },
          { purpose: 'library', id: 'recommended-library', title: 'Discover Your Library', items: ranked.filter(i => i.source === 'native') },
          ...genreRows,
          ...buildKidsNarrowRows(ranked),
          ...buildDynamicMicroRows(ranked, signals, { isKids: true, cfItems: readyCf, profileId: activePid }),
          ...watchTogetherRows,
          { purpose: 'trending', id: 'recommended-trending', title: 'Popular for Kids', items: trending },
        ]
      : [
          { purpose: 'personal', id: 'recommended-for-you', title: 'Recommended for You', items: ranked },
          ...seedRows,
          ...watchlistRows,
          ...likedRows,
          { purpose: 'personal', id: 'recommended-similar-viewers', title: 'Viewers With Similar Taste Enjoyed', items: ranked.filter(item => signals.peerItems.some(peer => contentKey(peer) === contentKey(item))) },
          { purpose: 'genre', id: 'recommended-explore', title: 'Explore Something Different',
            items: ranked.filter(item => !item.genres.some(genre => preferredGenres.slice(0, 3).some(preferred => preferred.toLowerCase() === genre.toLowerCase()))) },
          { purpose: 'personal', id: 'recommended-movies', title: 'Recommended Movies', items: ranked.filter(i => i.type === 'Movie') },
          { purpose: 'personal', id: 'recommended-tv-shows', title: 'Recommended TV Shows', items: ranked.filter(i => i.type === 'Series') },
          { purpose: 'recent', id: 'recommended-new', title: 'Newer Releases for You', items: ranked.filter(i => (i.year || 0) >= year - 2) },
          { purpose: 'rated', id: 'recommended-rated', title: 'Highly Rated Picks', items: ranked.filter(i => (i.communityRating || 0) >= 8) },
          { purpose: 'short', id: 'recommended-short', title: 'Movie Night Under 100 Minutes', items: ranked.filter(i => i.type === 'Movie' && (i.durationMinutes || 0) > 0 && i.durationMinutes! <= 100) },
          { purpose: 'library', id: 'recommended-library', title: 'Discover Your Library', items: ranked.filter(i => i.source === 'native') },
          ...genreRows,
          ...buildNarrowRows(ranked),
          ...buildDynamicMicroRows(ranked, signals, { isKids: false, cfItems: readyCf, profileId: activePid }),
          ...watchTogetherRows,
          { purpose: 'trending', id: 'recommended-trending', title: 'Trending This Week', items: trending },
          { purpose: 'classic', id: 'recommended-classics', title: 'Rediscover the Classics', items: ranked.filter(i => i.year && i.year < year - 20) },
        ];
    const eligibleRows = proposals.map(row => ({ ...row,
      evidence: row.purpose === 'personal' ? fusion.scores : undefined,
      items: this.rankAndMix(row.items, preferredGenres, ctx, `${userId}:${row.id}`, 2000, true, isKidsMode),
    }));
    const rankingAt = Date.now();
    const sections = selectRecommendationRows(eligibleRows, preferredGenres, userId || '', { now: rankingAt, signals, support }).map(row => ({ ...row,
      items: row.items.map(item => ({ ...item, playbackAvailability: cachedPlaybackAvailability(item) })),
    }));
    if(isKidsMode){
      const unique=[...new Map(sections.flatMap(row=>row.items).filter(item=>item.tmdbId&&item.source!=='native').map(item=>[`${item.type}:${item.tmdbId}`,item])).values()].slice(0,96);
      for(let offset=0;offset<unique.length;offset+=4)await Promise.all(unique.slice(offset,offset+4).map(item=>
        cachedCatalogCertification(item.tmdbId!,item.type==='Movie'?'movie':'tv') ? Promise.resolve() :
          catalogCertification(item.tmdbId!,item.type==='Movie'?'movie':'tv')));
    }
    rememberCandidateSources(userId || 'default', sections, fusion.sources);
    rememberOnlineCandidates(userId || 'default', sections, {
      signals,
      fusionScores: fusion.scores,
      metadataSupport,
      semanticScores: semanticShadowScores(userId || 'default'),
    });
    return systemRecommender.scoreRows(userId || 'default', sections, {
      signals,
      fusionScores: fusion.scores,
      fusionSources: fusion.sources,
      metadataSupport,
      watchedItems: ctx.watchedItems,
      libraryItems: ctx.libraryItems,
      isKids: isKidsMode,
      rankingReplay: { rows: eligibleRows, genres: preferredGenres, at: rankingAt, profileKey: userId || '' },
    });
  }

  async getPersonalizedSections(userId?: string): Promise<MediaRowSection[]> {
    return this.getDynamicSections(userId);
  }
}

function uniqueItems(items: MediaItem[]): MediaItem[] {
  return [...new Map(items.map(item => [item.tmdbId ? `${item.type}:${item.tmdbId}` : item.id, item])).values()];
}
const recommendationCache = new Map<string, { expires: number; value: Promise<MediaRowSection[]> }>();
