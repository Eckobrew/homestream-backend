import {observeRecommendation} from '@/lib/recommendation-observability';
import { createHash } from 'node:crypto';
import { cachedPlaybackAvailability } from '@/lib/playback-availability';
import { homeFeedPage, FeedCursorError } from '@/lib/home-feed';
import { enqueueFeedBuild, readFeedBuild, latestFeedBuild } from '@/lib/recommendation-jobs';
import type { HomeResponse } from '@/public-api';
import { contentKey, popularHouseholdKeys, recommendationSignals, contextFromHeaders } from '@/lib/recommendation-signals';
import { upstreamFailures } from '@/upstream';
import { getServerConfig } from '@/lib/config';
import { getStreamResumeItems } from '@/lib/stream-progress';
function mergeResumeItems(nativeItems: MediaItem[], streamItems: MediaItem[]): MediaItem[] {
  const seen = new Set<string>();
  const keyFor = (item: MediaItem) => item.tmdbId
    ? `${item.type === 'Movie' ? 'movie' : 'tv'}:${item.tmdbId}:${item.seasonNumber || 0}:${item.episodeNumber || 0}`
    : item.id;
  const out: MediaItem[] = [];
  for (const item of [...nativeItems, ...streamItems]) {
    const key = keyFor(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
import { log } from '@/log';
import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { TmdbClient } from '@/lib/tmdb';
import { SmartRecommendationEngine } from '@/lib/recommendations';
import { selectPersonalizedHero } from '@/recommender/slate';
import { getNativeUserRequests } from '@/lib/user-requests';
import { resolveProfileId } from '@/lib/profiles';
import { getNativeResumeItems, listNativeLibraryItems } from '@/lib/native-media';
import {
  MOCK_HERO_ITEM,
  MOCK_CONTINUE_WATCHING,
  MOCK_RECENT_MOVIES,
  MOCK_RECENT_SERIES,
  MOCK_TOP_10,
} from '@/lib/mock-data';
import { MediaItem, MediaRowSection } from '@/types';

export const revalidate = 0;

function isReleasedItem(item: MediaItem): boolean {
  if (item.status === 'available' || item.source === 'native') return true;
  if (item.releaseDate) {
    const parsed = Date.parse(item.releaseDate);
    if (!Number.isNaN(parsed)) return parsed <= Date.now();
  }
  if (item.year && item.year > new Date().getFullYear()) return false;
  return true;
}

export async function buildHome(request: HttpRequest) {
  const profileId =
    request.nextUrl.searchParams.get('userId') ||
    request.cookies.get('homeflix_profile_id')?.value;

  const targetUserId = await resolveProfileId(profileId);
  const tmdb = new TmdbClient();

  try {
    const resumeItems = mergeResumeItems(getNativeResumeItems(targetUserId || 'default', 15), await getStreamResumeItems(targetUserId || 'default', 25, false));
    const latestMovies = listNativeLibraryItems({ type: 'Movie', sort: 'recent', limit: 15 });
    const latestSeries = listNativeLibraryItems({ type: 'Series', sort: 'recent', limit: 15 });
    const topRated = listNativeLibraryItems({ sort: 'rating', limit: 15 });

    const hasLibraryMedia =
      resumeItems.length > 0 || latestMovies.length > 0 || latestSeries.length > 0 || topRated.length > 0;
    const serverConfig = getServerConfig();

    if (!hasLibraryMedia && !serverConfig.isConfigured) {
      if (process.env.HOMESTREAM_DEMO_MODE !== 'true') {
        return HttpResponse.json(
          { error: 'Add media libraries or configure TMDB to browse HomeStream.', setupRequired: true, isDemoMode: false },
          { status: 503 }
        );
      }
      const mockHeroItems = [
        MOCK_HERO_ITEM,
        MOCK_CONTINUE_WATCHING[0],
        MOCK_CONTINUE_WATCHING[1],
        MOCK_RECENT_MOVIES[0],
        MOCK_RECENT_SERIES[0],
      ];

      const sections: MediaRowSection[] = [
        { id: 'continue-watching', title: 'Continue Watching', items: MOCK_CONTINUE_WATCHING },
        { id: 'top-10', title: `Top 10 on ${getServerConfig().appName} Today`, items: MOCK_TOP_10, isTop10: true },
        { id: 'recent-movies', title: 'Recently Added Movies', items: MOCK_RECENT_MOVIES },
        { id: 'recent-series', title: 'Recently Added TV Shows', items: MOCK_RECENT_SERIES },
        { id: 'trending-tmdb', title: 'Popular on Streaming', items: [...MOCK_RECENT_MOVIES].reverse() },
      ];

      const demoRequestSections: MediaRowSection[] = [
        { id: 'requests-recommended', title: 'Recommended for You', items: MOCK_CONTINUE_WATCHING },
        { id: 'requests-popular', title: 'Popular Titles', items: [...MOCK_RECENT_MOVIES, ...MOCK_RECENT_SERIES] },
        { id: 'requests-top-movies', title: 'Top Movies', items: MOCK_RECENT_MOVIES },
        { id: 'requests-top-tv', title: 'Top TV Shows', items: MOCK_RECENT_SERIES },
      ];

      return HttpResponse.json({
        hero: MOCK_HERO_ITEM,
        heroItems: mockHeroItems,
        sections,
        requestSections: demoRequestSections,
        isDemoMode: true,
      });
    }

    const allCandidates: MediaItem[] = [
      ...topRated,
      ...latestMovies,
      ...latestSeries,
      ...resumeItems,
    ];

    const uniqueCandidatesMap = new Map<string, MediaItem>();
    allCandidates.forEach((item) => {
      if (item.backdropUrl && item.overview && item.overview.length > 20) {
        if (!uniqueCandidatesMap.has(item.id)) {
          uniqueCandidatesMap.set(item.id, item);
        }
      }
    });

    let heroCandidates = Array.from(uniqueCandidatesMap.values());
    if (heroCandidates.length < 5) {
      allCandidates.forEach((item) => {
        if (!uniqueCandidatesMap.has(item.id)) {
          uniqueCandidatesMap.set(item.id, item);
        }
      });
      heroCandidates = Array.from(uniqueCandidatesMap.values());
    }

    let featuredHeroItems = heroCandidates.slice(0, 5);
    let heroCandidate = featuredHeroItems[0] || resumeItems[0] || latestMovies[0] || null;

    const sections: MediaRowSection[] = [];
    const nativeRequestsPromise = getNativeUserRequests(targetUserId);

    const safeResume = resumeItems.filter((i) => i.source !== 'youtube');
    if (safeResume.length > 0) {
      sections.push({
        id: 'continue-watching',
        title: 'Continue Watching',
        items: safeResume,
      });
    }

    const recommendationEngine = new SmartRecommendationEngine(tmdb);
    const recommendationTask = recommendationEngine.getDynamicSections(targetUserId, contextFromHeaders(request.headers));
    const dynamicRecSections = await (process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND === '1' ? recommendationTask : Promise.race([
      recommendationTask,
      new Promise<MediaRowSection[]>((r) => setTimeout(() => r([]), 5000)),
    ])).catch(() => [] as MediaRowSection[]);
    for (const recSection of dynamicRecSections) {
      sections.push(recSection);
    }

    const signals = recommendationSignals(targetUserId || 'default', contextFromHeaders(request.headers));
    const permitted = (item: MediaItem) => item.source !== 'youtube' && isReleasedItem(item)
      && !signals.blocked.has(contentKey(item)) && !signals.failed.has(contentKey(item)) && !['unavailable', 'temporary_failure'].includes(cachedPlaybackAvailability(item).state);
    const candidates = [...dynamicRecSections.flatMap(row => row.items), ...allCandidates].filter(permitted);
    const byKey = new Map(candidates.map(item => [contentKey(item), item]));
    const popular = popularHouseholdKeys().map(key => byKey.get(key)).filter((item): item is MediaItem => Boolean(item)).slice(0, 10);
    if (popular.length >= 3) sections.push({ id: 'top-10', title: 'Popular in Your Household This Week', items: popular, isTop10: true });
    else {
      const rated = topRated.filter(permitted);
      if (rated.length) sections.push({ id: 'highly-rated-library', title: 'Highly Rated in Your Library', items: rated.slice(0, 10) });
    }
    const rankedHero = selectPersonalizedHero(candidates, {
      profileId: targetUserId || 'default',
      signals,
    });
    featuredHeroItems = rankedHero;
    heroCandidate = rankedHero[0] || null;
    const safeMovies = latestMovies.filter(permitted);
    if (safeMovies.length > 0) {
      sections.push({
        id: 'recent-movies',
        title: 'Recently Added Movies',
        items: safeMovies,
      });
    }

    const safeSeries = latestSeries.filter(permitted);
    if (safeSeries.length > 0) {
      sections.push({
        id: 'recent-series',
        title: 'Recently Added TV Shows',
        items: safeSeries,
      });
    }

    const requestSections: MediaRowSection[] = [];

    if (tmdb.isConfigured()) {
      try {
        const tmdbTimeout = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
          Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), 2500))]);
        const [
          nativeRequests,
          personalizedSections,
          trending,
          popularMovies,
          popularTv,
        ] = await Promise.all([
          nativeRequestsPromise,
          Promise.resolve(dynamicRecSections),
          tmdbTimeout(tmdb.getTrending(), []),
          tmdbTimeout(tmdb.getPopularMovies(), []),
          tmdbTimeout(tmdb.getPopularTv(), []),
        ]);

        const releasedTrending = trending.filter(permitted);
        if (releasedTrending.length > 0) {
          sections.push({
            id: 'trending-tmdb',
            title: 'Trending This Week',
            items: releasedTrending,
          });
        }

        requestSections.push(...personalizedSections);

        if (trending.length > 0) {
          requestSections.push({
            id: 'requests-popular',
            title: 'Popular Titles',
            items: trending.filter(permitted),
          });
        }

        if (popularMovies.length > 0) {
          requestSections.push({
            id: 'requests-top-movies',
            title: 'Top Movies',
            items: popularMovies.filter(permitted),
          });
        }

        if (popularTv.length > 0) {
          requestSections.push({
            id: 'requests-top-tv',
            title: 'Top TV Shows',
            items: popularTv.filter(permitted),
          });
        }

        if (nativeRequests.length > 0) {
          requestSections.push({
            id: 'my-requests',
            title: '⚡ Your Requested Media (Auto-Approved & In-Progress)',
            items: nativeRequests,
          });
        }
      } catch (e) {
        log.error('Failed fetching TMDB discovery rows:', e);
      }
    }

    if (!hasLibraryMedia && upstreamFailures()) {
      return HttpResponse.json({ error: 'A media service is temporarily unavailable. Please try again.', isDemoMode: false }, { status: 503 });
    }

    return HttpResponse.json({
      hero: heroCandidate,
      heroItems: featuredHeroItems.length > 0 ? featuredHeroItems : heroCandidate ? [heroCandidate] : [],
      sections,
      requestSections,
      isDemoMode: false,
    });
  } catch (err: unknown) {
    log.error('Error building home feed:', err);
    return HttpResponse.json({ error: 'HomeStream library is temporarily unavailable. Please try again.', isDemoMode: false }, { status: 503 });
  }
}

async function preparedHome(request: HttpRequest, profile: string, coldFallback?: () => Promise<HomeResponse>): Promise<HomeResponse> {
  const ctx = contextFromHeaders(request.headers);
  const config = getServerConfig();
  const headers: Record<string, string> = {
    'x-homestream-context': JSON.stringify(ctx),
    'accept-language': ctx.language,
    'x-homestream-provider-revision': createHash('sha256').update(JSON.stringify([config.tmdbApiKey, config.traktClientId, config.traktEnabled])).digest('hex'),
    'x-homestream-build-version': '2',
  };
  const fresh = latestFeedBuild(profile, headers, 5 * 60000);
  if (fresh) return fresh;
  const previous = latestFeedBuild(profile, headers);
  const id = enqueueFeedBuild(profile, headers);
  if (previous) return previous;
  if (coldFallback) return coldFallback();
  for (let attempt = 0; attempt < 120; attempt++) {
    if (request.signal.aborted) throw new Error('Request aborted');
    const result = readFeedBuild(id);
    if (result) return result;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { request.signal.removeEventListener('abort', onAbort); resolve(); }, 500);
      const onAbort = () => { clearTimeout(timer); resolve(); };
      request.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  throw new Error('Recommendation worker timed out');
}

async function utilityHome(request: HttpRequest, profile: string) {
  const signals = recommendationSignals(profile, contextFromHeaders(request.headers));
  const library = listNativeLibraryItems({ sort: 'recent', limit: 40 }).filter(item => !signals.blocked.has(contentKey(item)) && !signals.failed.has(contentKey(item)));
  const resume = mergeResumeItems(getNativeResumeItems(profile, 15), await getStreamResumeItems(profile, 25, false)).filter(item => item.source !== 'youtube');
  const feed: HomeResponse = { hero: library[0] || null, heroItems: library.slice(0, 5), sections: [
    ...(resume.length ? [{ id: 'continue-watching', title: 'Continue Watching', items: resume }] : []),
    ...(library.length ? [{ id: 'recent-library', title: 'Recently Added to Your Library', items: library }] : []),
  ], requestSections: [], isDemoMode: false };
  return {feed,resume};
}

async function handleGET(request: HttpRequest) {
  const sizeRaw = request.nextUrl.searchParams.get('pageSize');
  if (!sizeRaw) {
    // Legacy clients still receive the full response, but must not build it in
    // the playback HTTP process when a dedicated worker is configured.
    if (process.env.RECOMMENDATION_WORKER !== 'external') return buildHome(request);
    const profile = await resolveProfileId(request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value) || 'default';
    return HttpResponse.json(await preparedHome(request, profile, async () => ({...(await utilityHome(request,profile)).feed,recommendationsPending:true})), {headers:{'Cache-Control':'no-store'}});
  }
  const size = Number(sizeRaw);
  if (!Number.isInteger(size) || size < 1 || size > 12) return HttpResponse.json({ error: 'pageSize must be between 1 and 12' }, { status: 400 });
  const profile = await resolveProfileId(request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value) || 'default';
  const {feed:fallback,resume} = await utilityHome(request,profile);
  if (request.nextUrl.searchParams.get('utilityOnly') === '1') return HttpResponse.json({ ...fallback, sections: fallback.sections.filter(row => row.id === 'continue-watching') }, {headers:{'Cache-Control':'no-store'}});
  const scope = JSON.stringify([process.env.DATA_DIR || '', profile]);
  try {
    const page = await homeFeedPage(scope, size, async () => {
      if (process.env.RECOMMENDATION_WORKER === 'external') {
        return preparedHome(request, profile);
      }
      const response = await buildHome(request);
      if (!response.ok) throw new Error('Media feed unavailable');
      return await response.json() as HomeResponse;
    }, fallback, request.nextUrl.searchParams.get('cursor') || undefined);
    // Viewing progress changes independently of the frozen recommendation snapshot.
    if (!request.nextUrl.searchParams.get('cursor') || page.sections.some(row => row.id === 'continue-watching')) {
      page.sections = [
        ...(resume.length ? [{ id: 'continue-watching', title: 'Continue Watching', items: resume }] : []),
        ...page.sections.filter(row => row.id !== 'continue-watching'),
      ];
    }
    return HttpResponse.json(page, { headers: { 'Cache-Control': 'no-store', ...(page.recommendationsPending ? { 'Retry-After': '2' } : {}) } });
  } catch (error) {
    return HttpResponse.json({ error: error instanceof Error ? error.message : 'Feed unavailable' }, { status: error instanceof FeedCursorError ? 409 : 503 });
  }
}
export const GET = withParentalControls(async (request:HttpRequest)=>{const start=performance.now();try{const response=await handleGET(request);observeRecommendation('home-feed',response.ok?'success':'failed',performance.now()-start);return response;}catch(error){observeRecommendation('home-feed','failed',performance.now()-start);throw error;}});
