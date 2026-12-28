import { contextFromHeaders, personaliseSearch, recommendationSignals } from '@/lib/recommendation-signals';
import { resolveProfileId } from '@/lib/profiles';
import { log } from '@/log';
import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { TmdbClient } from '@/lib/tmdb';
import {
  MOCK_DISCOVERY_SEARCH_RESULTS,
  MOCK_RECENT_MOVIES,
  MOCK_RECENT_SERIES,
  MOCK_CONTINUE_WATCHING,
} from '@/lib/mock-data';
import { listNativeLibraryItems, searchNativeMedia } from '@/lib/native-media';
import { looksLikeNaturalLanguageQuery, parseNaturalLanguageSearch, searchCatalogByAiIntent } from '@/lib/ai-features';
import { mergeMediaItem } from '@/lib/recommendation-fusion';
import { backfillMissingArtworkFromTmdb } from '@/lib/recommendations';
import { isKids } from '@/lib/parental-store';
import { readState } from '@/state/database';
import { MediaItem, UserProfile } from '@/types';

const AI_MOVIE_GENRES: Record<string, number> = {
  action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80, documentary: 99,
  drama: 18, family: 10751, fantasy: 14, history: 36, horror: 27, music: 10402,
  mystery: 9648, romance: 10749, 'science fiction': 878, 'sci-fi': 878, scifi: 878,
  thriller: 53, war: 10752, western: 37,
};
const AI_TV_GENRES: Record<string, number> = {
  action: 10759, adventure: 10759, animation: 16, comedy: 35, crime: 80, documentary: 99,
  drama: 18, family: 10751, fantasy: 10765, kids: 10762, mystery: 9648,
  'science fiction': 10765, 'sci-fi': 10765, scifi: 10765, war: 10768, western: 37,
};

async function handleGET(request: HttpRequest) {
  const searchParams = request.nextUrl.searchParams;
  const query = searchParams.get('q') || '';

  if (!query.trim()) {
    return HttpResponse.json({ results: [] });
  }

  const profile = await resolveProfileId(request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value);
  const profileObj = readState<UserProfile[]>('profiles', []).find(p => p.id === profile || p.historyUserId === profile);
  const kidsMode = isKids(profileObj);
  const signals = recommendationSignals(profile || 'default', contextFromHeaders(request.headers));
  const rank = (items: MediaItem[]) => personaliseSearch(items, query, signals);
  const tmdb = new TmdbClient();
  const localResults = searchNativeMedia(query);
  let baseTmdbError: unknown = null;
  const baseTmdbSearch = tmdb.isConfigured()
    ? tmdb.search(query).catch((err: unknown) => { baseTmdbError = err; return null as MediaItem[] | null; })
    : null;
  const deduplicate = (items: MediaItem[]) => {
    const byKey = new Map<string, MediaItem>();
    for (const item of items) {
      const key = `${item.type}:${item.tmdbId || `${item.title.toLowerCase().trim()}|${item.year || ''}`}`;
      const existing = byKey.get(key);
      byKey.set(key, existing ? mergeMediaItem(existing, item) : item);
    }
    return [...byKey.values()];
  };

  let aiParsed: Awaited<ReturnType<typeof parseNaturalLanguageSearch>> = null;
  let aiCatalogResults: MediaItem[] = [];
  if (looksLikeNaturalLanguageQuery(query)) {
    try {
      aiParsed = await parseNaturalLanguageSearch(query);
      if (aiParsed?.isNaturalLanguage) {
        aiCatalogResults = searchCatalogByAiIntent(aiParsed, { isKids: kidsMode, profileId: profile || 'default', limit: 24 });
      }
    } catch {
      aiParsed = null;
    }
  }
  const aiSearchMeta = aiParsed?.isNaturalLanguage
    ? {
        interpreted: aiParsed.interpreted,
        filters: {
          mediaType: aiParsed.mediaType,
          genres: aiParsed.genres,
          vibes: aiParsed.vibes,
          ...(aiParsed.mood ? { mood: aiParsed.mood } : {}),
          ...(aiParsed.decade ? { decade: aiParsed.decade } : {}),
          ...(aiParsed.maxRuntimeMinutes ? { maxRuntimeMinutes: aiParsed.maxRuntimeMinutes } : {}),
          ...(aiParsed.similarTo ? { similarTo: aiParsed.similarTo } : {}),
        },
      }
    : undefined;

  if (!tmdb.isConfigured()) {
    if (localResults.length > 0 || aiCatalogResults.length > 0 || listNativeLibraryItems({ limit: 1 }).length > 0) {
      return HttpResponse.json({
        results: rank(deduplicate([...aiCatalogResults, ...localResults])),
        isDemoMode: false,
        ...(aiSearchMeta ? { aiSearch: aiSearchMeta } : {}),
      });
    }
    if (process.env.HOMESTREAM_DEMO_MODE !== 'true') {
      return HttpResponse.json({ error: 'Configure TMDB or add local media libraries to search.' }, { status: 503 });
    }
    const allMock: MediaItem[] = [
      ...MOCK_DISCOVERY_SEARCH_RESULTS,
      ...MOCK_CONTINUE_WATCHING,
      ...MOCK_RECENT_MOVIES,
      ...MOCK_RECENT_SERIES,
    ];
    const lowerQ = query.toLowerCase();
    const results = allMock.filter((item) =>
      item.title.toLowerCase().includes(lowerQ) ||
      item.overview.toLowerCase().includes(lowerQ) ||
      item.genres.some((g) => g.toLowerCase().includes(lowerQ))
    );
    const uniqueMap = new Map<string, MediaItem>();
    results.forEach((item) => uniqueMap.set(item.title, item));
    return HttpResponse.json({
      results: rank(Array.from(uniqueMap.values())),
      isDemoMode: true,
    });
  }

  try {
    const tasks: Array<Promise<MediaItem[]>> = [
      baseTmdbSearch!.then(res => {
        if (baseTmdbError) throw baseTmdbError;
        return res || [];
      }),
    ];
    if (aiParsed?.isNaturalLanguage) {
      const types: Array<'movie' | 'tv'> = aiParsed.mediaType === 'any' ? ['movie', 'tv'] : [aiParsed.mediaType];
      for (const mediaType of types) {
        const gMap = mediaType === 'tv' ? AI_TV_GENRES : AI_MOVIE_GENRES;
        const genreIds = aiParsed.genres.map(g => gMap[g.toLowerCase()]).filter((n): n is number => Boolean(n));
        if (genreIds.length || aiParsed.decade || aiParsed.maxRuntimeMinutes || aiParsed.minRating) {
          tasks.push(
            tmdb.discover({
              type: mediaType,
              ...(genreIds.length ? { withGenres: genreIds } : {}),
              ...(aiParsed.decade ? { yearGte: aiParsed.decade, yearLte: aiParsed.decade + 9 } : {}),
              ...(aiParsed.maxRuntimeMinutes && mediaType === 'movie' ? { runtimeLte: aiParsed.maxRuntimeMinutes } : {}),
              ...(aiParsed.minRating ? { voteAverageGte: aiParsed.minRating } : { voteAverageGte: 6 }),
              voteCountGte: kidsMode ? 20 : 50,
              ...(kidsMode && mediaType === 'movie' ? { withoutGenres: [27, 80, 53, 10752], certificationCountry: 'GB', certificationLte: profileObj?.kidsRating || 'PG' } : {}),
              ...(kidsMode && mediaType === 'tv' ? { withoutGenres: [80, 10768, 10766] } : {}),
            }).catch(() => []),
          );
        }
      }
      if (aiParsed.similarTo) {
        tasks.push(
          tmdb.search(aiParsed.similarTo)
            .then(async matches => {
              const seed = matches.find(m => m.tmdbId);
              if (!seed?.tmdbId) return [];
              return tmdb.getRecommendations(seed.tmdbId, seed.type === 'Series' ? 'tv' : 'movie');
            })
            .catch(() => []),
        );
      }
    }

    const settled = await Promise.all(tasks);
    const discovery = settled.flat();
    const merged = deduplicate([...localResults, ...aiCatalogResults, ...discovery]);
    const results = await backfillMissingArtworkFromTmdb(tmdb, merged, 12);

    return HttpResponse.json({
      results: aiSearchMeta ? results : rank(results),
      isDemoMode: false,
      ...(aiSearchMeta ? { aiSearch: aiSearchMeta } : {}),
    });
  } catch (err: unknown) {
    log.error('Search error:', err);
    return HttpResponse.json({
      results: rank(deduplicate([...aiCatalogResults, ...localResults])),
      ...(aiSearchMeta ? { aiSearch: aiSearchMeta } : {}),
      error: 'Failed to search media via TMDB',
    }, { status: localResults.length > 0 || aiCatalogResults.length > 0 ? 200 : 500 });
  }
}

export const GET = withParentalControls(handleGET);
