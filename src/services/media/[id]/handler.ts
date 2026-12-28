import { log } from '@/log';
import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { TmdbClient } from '@/lib/tmdb';
import { resolveProfileId } from '@/lib/profiles';
import { getStreamProgressMap, getCatalogStreamDetails } from '@/lib/stream-progress';
import { getNativeItemById, getNativeTmdbIdMap } from '@/lib/native-media';
import { contentKey } from '@/lib/recommendation-signals';
import { getProfileLlmAdjustments, getTitleVibes } from '@/recommender/llm-critic';
import {
  generateSpoilerSafeSeriesRecap,
  getCachedSeriesRecap,
  getWatchedEpisodesWatermark,
} from '@/lib/ai-features';
import {
  MOCK_HERO_ITEM,
  MOCK_CONTINUE_WATCHING,
  MOCK_RECENT_MOVIES,
  MOCK_RECENT_SERIES,
  MOCK_DISCOVERY_SEARCH_RESULTS,
} from '@/lib/mock-data';
import { MediaItem } from '@/types';

export const revalidate = 0;

async function enrichMediaItemWithAi(
  item: MediaItem,
  profileId: string,
  options: { generateRecap: boolean },
): Promise<MediaItem> {
  try {
    const key = contentKey(item);
    const vibe = getTitleVibes([key]).get(key);
    const adj = getProfileLlmAdjustments(profileId, [key]).get(key);
    const next: MediaItem = {
      ...item,
      ...(vibe ? {
        vibes: vibe.vibes,
        pacing: vibe.pacing,
        mood: vibe.mood,
        ...(vibe.cognitiveLoad ? { cognitiveLoad: vibe.cognitiveLoad } : {}),
        ...(vibe.endingType ? { endingType: vibe.endingType } : {}),
        ...(vibe.hook ? { aiHook: vibe.hook } : {}),
      } : {}),
      ...(adj?.reason ? { aiReason: adj.reason } : {}),
    };
    const watermark = getWatchedEpisodesWatermark(item);
    if (watermark) {
      next.hasRecapAvailable = true;
      const cached = getCachedSeriesRecap(key, watermark.upToKey);
      if (cached) {
        next.aiRecap = { upToLabel: watermark.upToLabel, summary: cached };
      } else if (options.generateRecap) {
        const generated = await generateSpoilerSafeSeriesRecap(item, watermark);
        if (generated) next.aiRecap = generated;
      }
    }
    return next;
  } catch {
    return item;
  }
}

async function handleGET(
  request: HttpRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    return HttpResponse.json({ error: 'Invalid media ID' }, { status: 400 });
  }

  const profileId =
    request.nextUrl.searchParams.get('userId') ||
    request.cookies.get('homeflix_profile_id')?.value;
  const effectiveProfile = (await resolveProfileId(profileId)) || 'default';
  const generateRecap = request.nextUrl.searchParams.get('recap') === '1';

  if (id.startsWith('nat-')) {
    const nativeItem = getNativeItemById(id, effectiveProfile);
    if (nativeItem) {
      return HttpResponse.json(
        { item: await enrichMediaItemWithAi(nativeItem, effectiveProfile, { generateRecap }) },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return HttpResponse.json({ error: 'Native media item not found' }, { status: 404 });
  }

  if (/^tmdb-(?:ep|tv)-\d+-\d+-\d+$/.test(id)) {
    const item = await getCatalogStreamDetails(effectiveProfile, id);
    return item ? HttpResponse.json({ item }, { headers: { 'Cache-Control': 'no-store' } })
      : HttpResponse.json({ error: 'Episode not found' }, { status: 404 });
  }

  const tmdb = new TmdbClient();

  if (id.startsWith('dl-')) {
    return HttpResponse.json({ error: 'Download playback has been removed. Open this title from search or the library.' }, { status: 410 });
  }

  if (tmdb.isConfigured() && (id.startsWith('tmdb-') || /^\d+$/.test(id))) {
    let tmdbId = 0;
    let explicitType: 'movie' | 'tv' | null = null;

    if (id.startsWith('tmdb-movie-')) {
      explicitType = 'movie';
      tmdbId = Number(id.replace(/^tmdb-movie-/, ''));
    } else if (id.startsWith('tmdb-tv-')) {
      explicitType = 'tv';
      tmdbId = Number(id.replace(/^tmdb-tv-/, ''));
    } else if (id.startsWith('tmdb-')) {
      tmdbId = Number(id.replace(/^tmdb-/, ''));
    } else {
      tmdbId = Number(id);
    }

    const typeQuery = request.nextUrl.searchParams.get('type')?.toLowerCase();
    if (typeQuery === 'movie') explicitType = 'movie';
    else if (typeQuery === 'tv' || typeQuery === 'series') explicitType = 'tv';

    if (tmdbId > 0) {
      try {
        const attachNativeMatch = (item: MediaItem): MediaItem => {
          const natId = getNativeTmdbIdMap().get(tmdbId);
          if (!natId) return item;
          const nativeDetails = getNativeItemById(natId, effectiveProfile);
          if (!nativeDetails) return item;
          item.nativeId = nativeDetails.id;
          item.playableEpisodeId = nativeDetails.playableEpisodeId;
          item.videoStreamUrl = nativeDetails.videoStreamUrl;
          item.status = 'available';
          item.source = 'native';
          if (nativeDetails.seasons && nativeDetails.seasons.length > 0) {
            const natSeasons = nativeDetails.seasons;
            const seasonsByNumber = new Map(natSeasons.map(season => [season.seasonNumber, season]));
            if (item.seasons && item.seasons.length > 0) {
              item.seasons = item.seasons.map((s) => {
                const natSeason = seasonsByNumber.get(s.seasonNumber);
                if (!natSeason) return s;
                const episodesByNumber = new Map((natSeason.episodes || []).map(episode => [episode.episodeNumber, episode]));
                return {
                  ...s,
                  overview: s.overview || natSeason.overview,
                  posterUrl: s.posterUrl || natSeason.posterUrl,
                  episodes: (s.episodes || []).map((ep) => {
                    const natEp = episodesByNumber.get(ep.episodeNumber);
                    if (natEp) {
                      return {
                        ...ep,
                        id: natEp.id,
                        nativeId: natEp.id,
                        videoStreamUrl: natEp.videoStreamUrl,
                        downloadStreamUrl: natEp.downloadStreamUrl,
                        played: natEp.played,
                        playbackPositionTicks: natEp.playbackPositionTicks,
                        totalDurationTicks: natEp.totalDurationTicks,
                        progressPercent: natEp.progressPercent,
                      };
                    }
                    return ep;
                  }),
                };
              });
            } else {
              item.seasons = nativeDetails.seasons;
            }
          }
          return item;
        };

        const applyProgress = (
          entry: { playbackPositionTicks?: number; totalDurationTicks?: number; durationMinutes?: number; progressPercent?: number; played?: boolean },
          ticks: number
        ) => {
          const duration = entry.totalDurationTicks || (entry.durationMinutes || 0) * 60 * 10_000_000;
          if (duration > 0 && !entry.totalDurationTicks) entry.totalDurationTicks = duration;
          if (!entry.playbackPositionTicks && ticks > 0) entry.playbackPositionTicks = ticks;
          if (duration > 0 && ticks > 0) {
            const pct = Math.min(100, Math.max(1, Math.round((ticks / duration) * 100)));
            if (!entry.progressPercent) entry.progressPercent = pct;
            if (ticks >= duration * 0.95) entry.played = true;
          }
        };

        const hydrateStreamProgress = (target: MediaItem): MediaItem => {
          const ids = [target.id];
          for (const season of target.seasons || []) {
            for (const ep of season.episodes || []) {
              if (ep.id) ids.push(ep.id);
            }
          }
          const progressMap = getStreamProgressMap(effectiveProfile, ids);
          if (progressMap.has(target.id)) {
            applyProgress(target, progressMap.get(target.id)!);
          }
          for (const season of target.seasons || []) {
            for (const ep of season.episodes || []) {
              if (ep.id && progressMap.has(ep.id)) {
                applyProgress(ep, progressMap.get(ep.id)!);
              }
            }
          }
          return target;
        };

        if (explicitType === 'movie') {
          const movieItem = await tmdb.getMovieDetails(tmdbId);
          if (movieItem) {
            return HttpResponse.json(
              { item: await enrichMediaItemWithAi(hydrateStreamProgress(attachNativeMatch(movieItem)), effectiveProfile, { generateRecap }) },
              { headers: { 'Cache-Control': 'no-store' } }
            );
          }
        } else if (explicitType === 'tv') {
          const tvItem = await tmdb.getTvDetails(tmdbId);
          if (tvItem) {
            return HttpResponse.json(
              { item: await enrichMediaItemWithAi(hydrateStreamProgress(attachNativeMatch(tvItem)), effectiveProfile, { generateRecap }) },
              { headers: { 'Cache-Control': 'no-store' } }
            );
          }
        } else {
          const movieItem = await tmdb.getMovieDetails(tmdbId);
          if (movieItem) {
            return HttpResponse.json(
              { item: await enrichMediaItemWithAi(hydrateStreamProgress(attachNativeMatch(movieItem)), effectiveProfile, { generateRecap }) },
              { headers: { 'Cache-Control': 'no-store' } }
            );
          }
          const tvItem = await tmdb.getTvDetails(tmdbId);
          if (tvItem) {
            return HttpResponse.json(
              { item: await enrichMediaItemWithAi(hydrateStreamProgress(attachNativeMatch(tvItem)), effectiveProfile, { generateRecap }) },
              { headers: { 'Cache-Control': 'no-store' } }
            );
          }
        }
      } catch (e) {
        log.error(`Error querying TMDB for media ${id}:`, e);
      }
    }
  }

  if (process.env.HOMESTREAM_DEMO_MODE !== 'true') {
    return HttpResponse.json({ error: 'Media not found' }, { status: 404 });
  }

  const allMock: MediaItem[] = [
    MOCK_HERO_ITEM,
    ...MOCK_CONTINUE_WATCHING,
    ...MOCK_RECENT_MOVIES,
    ...MOCK_RECENT_SERIES,
    ...MOCK_DISCOVERY_SEARCH_RESULTS,
  ];
  const found = allMock.find((m) => m.id === id);
  if (found) {
    return HttpResponse.json({ item: found }, { headers: { 'Cache-Control': 'no-store' } });
  }

  return HttpResponse.json({ error: 'Media not found' }, { status: 404 });
}

export const GET = withParentalControls(handleGET);
