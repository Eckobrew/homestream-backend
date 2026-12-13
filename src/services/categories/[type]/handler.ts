import { contextFromHeaders } from '@/lib/recommendation-signals';
import { log } from '@/log';
import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { TmdbClient } from '@/lib/tmdb';
import { resolveProfileId } from '@/lib/profiles';
import { SmartRecommendationEngine } from '@/lib/recommendations';
import { getNativeCategoryRows, listNativeLibraryItems } from '@/lib/native-media';
import { MediaItem, MediaRowSection } from '@/types';

export const revalidate = 120;

interface CategoryDef {
  id: string;
  title: string;
  tmdbGenreId: number;
}

const MOVIE_CATEGORIES: CategoryDef[] = [
  { id: 'cat-action', title: 'Action', tmdbGenreId: 28 },
  { id: 'cat-adventure', title: 'Adventure', tmdbGenreId: 12 },
  { id: 'cat-animation', title: 'Animation', tmdbGenreId: 16 },
  { id: 'cat-comedy', title: 'Comedy', tmdbGenreId: 35 },
  { id: 'cat-crime', title: 'Crime', tmdbGenreId: 80 },
  { id: 'cat-documentary', title: 'Documentaries', tmdbGenreId: 99 },
  { id: 'cat-drama', title: 'Drama', tmdbGenreId: 18 },
  { id: 'cat-family', title: 'Family', tmdbGenreId: 10751 },
  { id: 'cat-fantasy', title: 'Fantasy', tmdbGenreId: 14 },
  { id: 'cat-history', title: 'History & Period Films', tmdbGenreId: 36 },
  { id: 'cat-horror', title: 'Horror', tmdbGenreId: 27 },
  { id: 'cat-music', title: 'Music & Musicals', tmdbGenreId: 10402 },
  { id: 'cat-mystery', title: 'Mystery', tmdbGenreId: 9648 },
  { id: 'cat-romance', title: 'Romance', tmdbGenreId: 10749 },
  { id: 'cat-scifi', title: 'Science Fiction', tmdbGenreId: 878 },
  { id: 'cat-tv-movie', title: 'TV Movies', tmdbGenreId: 10770 },
  { id: 'cat-thriller', title: 'Thrillers', tmdbGenreId: 53 },
  { id: 'cat-war', title: 'War', tmdbGenreId: 10752 },
  { id: 'cat-western', title: 'Westerns', tmdbGenreId: 37 },
];

const TV_CATEGORIES: CategoryDef[] = [
  { id: 'cat-tv-action', title: 'Action & Adventure', tmdbGenreId: 10759 },
  { id: 'cat-tv-animation', title: 'Animation & Anime', tmdbGenreId: 16 },
  { id: 'cat-tv-comedy', title: 'Comedy & Sitcoms', tmdbGenreId: 35 },
  { id: 'cat-tv-crime', title: 'Crime', tmdbGenreId: 80 },
  { id: 'cat-tv-docu', title: 'Documentaries', tmdbGenreId: 99 },
  { id: 'cat-tv-drama', title: 'Drama', tmdbGenreId: 18 },
  { id: 'cat-tv-family', title: 'Family', tmdbGenreId: 10751 },
  { id: 'cat-tv-kids', title: 'Kids', tmdbGenreId: 10762 },
  { id: 'cat-tv-mystery', title: 'Mystery', tmdbGenreId: 9648 },
  { id: 'cat-tv-news', title: 'News & Current Affairs', tmdbGenreId: 10763 },
  { id: 'cat-tv-reality', title: 'Reality & Competition', tmdbGenreId: 10764 },
  { id: 'cat-tv-scifi', title: 'Sci-Fi & Fantasy', tmdbGenreId: 10765 },
  { id: 'cat-tv-soap', title: 'Soaps', tmdbGenreId: 10766 },
  { id: 'cat-tv-talk', title: 'Talk Shows', tmdbGenreId: 10767 },
  { id: 'cat-tv-war', title: 'War & Politics', tmdbGenreId: 10768 },
  { id: 'cat-tv-western', title: 'Westerns', tmdbGenreId: 37 },
];

const CATEGORY_ROW_LIMIT = 25;

const REQUEST_CATEGORIES = (() => {
  const movieCats = MOVIE_CATEGORIES.map((category) => ({
    ...category,
    id: `request-${category.id}`,
    title: `Movies · ${category.title}`,
    mediaType: 'movie' as const,
  }));
  const tvCats = TV_CATEGORIES.map((category) => ({
    ...category,
    id: `request-${category.id}`,
    title: `TV · ${category.title}`,
    mediaType: 'tv' as const,
  }));
  const interleaved: Array<CategoryDef & { mediaType: 'movie' | 'tv' }> = [];
  const maxLen = Math.max(movieCats.length, tvCats.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < movieCats.length) interleaved.push(movieCats[i]);
    if (i < tvCats.length) interleaved.push(tvCats[i]);
  }
  return interleaved;
})();

async function limitedMap<T, R>(values: T[], map: (value: T) => Promise<R>, concurrency = 6): Promise<R[]> {
  const result: R[] = [];
  for (let index = 0; index < values.length; index += concurrency) {
    result.push(...await Promise.all(values.slice(index, index + concurrency).map(map)));
  }
  return result;
}

async function discoverCategoryItems(
  tmdb: TmdbClient,
  mediaType: 'movie' | 'tv',
  genreId: number,
  targetCount = CATEGORY_ROW_LIMIT
): Promise<MediaItem[]> {
  const [page1, page2] = await Promise.all([
    tmdb.discover({ type: mediaType, withGenres: [genreId], page: 1 }),
    targetCount > 20 ? tmdb.discover({ type: mediaType, withGenres: [genreId], page: 2 }) : Promise.resolve([]),
  ]);
  const seen = new Set<string>();
  const merged: MediaItem[] = [];
  for (const item of [...page1, ...page2]) {
    const key = String(item.tmdbId || item.id);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= targetCount) break;
  }
  return merged;
}

async function handleGET(
  request: HttpRequest,
  { params }: { params: Promise<{ type: string }> }
) {
  const typeParam = ((await params).type || '').toLowerCase();
  const isMovies = typeParam === 'movies' || typeParam === 'movie';
  const isTv = typeParam === 'tv' || typeParam === 'series' || typeParam === 'shows';
  const isRequests = typeParam === 'requests' || typeParam === 'request';

  if (!isMovies && !isTv && !isRequests) {
    return HttpResponse.json(
      { error: 'Invalid type. Use "movies", "series", or "requests"' },
      { status: 400 }
    );
  }

  const tmdb = new TmdbClient();

  if (isRequests) {
    if (!tmdb.isConfigured()) {
      return HttpResponse.json({ type: 'requests', sections: [] });
    }

    try {
      const discoveryDeadline = Date.now() + 15000;
      const sections: MediaRowSection[] = await limitedMap(REQUEST_CATEGORIES, async (cat) => {
        try {
          if (Date.now() >= discoveryDeadline) return { id: cat.id, title: cat.title, items: [] };
          const items = await discoverCategoryItems(tmdb, cat.mediaType, cat.tmdbGenreId, CATEGORY_ROW_LIMIT);
          return {
            id: cat.id,
            title: cat.title,
            items,
          };
        } catch (e) {
          log.warn(`Error fetching request category ${cat.title}:`, e);
          return { id: cat.id, title: cat.title, items: [] };
        }
      });

      return HttpResponse.json({
        type: 'requests',
        sections: sections.filter((s) => s.items.length > 0),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return HttpResponse.json({ error: message }, { status: 500 });
    }
  }

  const profileId =
    request.nextUrl?.searchParams.get('userId') ||
    request.cookies?.get('homeflix_profile_id')?.value;
  const targetUserId = await resolveProfileId(profileId);
  const allItems = listNativeLibraryItems({ type: isMovies ? 'Movie' : 'Series' });
  const recentYear = new Date().getFullYear() - 3;
  let dynamicRecSections: MediaRowSection[] = [];
  try {
    const engine = new SmartRecommendationEngine(tmdb);
    const dyn = await Promise.race([
      engine.getDynamicSections(targetUserId, contextFromHeaders(request.headers)),
      new Promise<null>((r) => setTimeout(() => r(null), 5000)),
    ]);
    if (dyn) {
      const type = isMovies ? 'Movie' : 'Series';
      dynamicRecSections = dyn.map(row => ({ ...row, items: row.items.filter(item => item.type === type) }))
        .filter(row => row.items.length >= (row.id === 'recommended-for-you' || row.id === 'recommended-movies' || row.id === 'recommended-tv-shows' ? 1 : 3));
      if (dynamicRecSections.length) {
        return HttpResponse.json({ type: isMovies ? 'movies' : 'series', sections: dynamicRecSections });
      }
    }
  } catch (err) {
    log.warn('Failed loading dynamic category recommendations:', err);
  }
  const curated: MediaRowSection[] = [
    ...dynamicRecSections,
    {
      id: 'cat-recent',
      title: isMovies ? 'Recent Movie Releases in Your Library' : 'Newer Series in Your Library',
      items: allItems.filter(item => (item.year || 0) >= recentYear).sort((a, b) => (b.year || 0) - (a.year || 0)).slice(0, 20),
    },
    {
      id: 'cat-rated',
      title: 'Highly Rated in Your Library',
      items: allItems.filter(item => (item.communityRating || 0) >= 7.5).sort((a, b) => (b.communityRating || 0) - (a.communityRating || 0)).slice(0, 20),
    },
    {
      id: 'cat-unwatched',
      title: 'Unwatched in Your Library',
      items: allItems.filter(item => !item.played).slice(0, 20),
    },
    ...(isMovies
      ? [{ id: 'cat-short', title: 'Under 100 Minutes', items: allItems.filter(item => (item.durationMinutes || 0) > 0 && (item.durationMinutes || 0) <= 100).slice(0, 20) }]
      : []),
  ];
  let genreRows: MediaRowSection[] = [];
  if (tmdb.isConfigured()) {
    const libraryByTmdb = new Map<number, MediaItem>();
    const libraryByTitle = new Map<string, MediaItem>();
    for (const item of allItems) {
      if (item.tmdbId) libraryByTmdb.set(item.tmdbId, item);
      libraryByTitle.set(item.title.toLowerCase().trim(), item);
    }
    const defs = isMovies ? MOVIE_CATEGORIES : TV_CATEGORIES;
    const mediaType = isMovies ? 'movie' : 'tv';
    const deadline = Date.now() + 12000;
    genreRows = await limitedMap(defs, async (cat) => {
      try {
        if (Date.now() >= deadline) return { id: cat.id, title: cat.title, items: [] };
        const tmdbItems = await discoverCategoryItems(tmdb, mediaType, cat.tmdbGenreId, CATEGORY_ROW_LIMIT);
        const resolved = tmdbItems.map((item) => {
          const local =
            (item.tmdbId ? libraryByTmdb.get(item.tmdbId) : undefined) ||
            libraryByTitle.get(item.title.toLowerCase().trim());
          return local || item;
        });
        return { id: cat.id, title: cat.title, items: resolved };
      } catch (e) {
        log.warn(`Error fetching ${mediaType} category ${cat.title}:`, e);
        return { id: cat.id, title: cat.title, items: [] };
      }
    });
    genreRows = genreRows.filter((s) => s.items.length > 0);
  }
  if (genreRows.length === 0) {
    genreRows = getNativeCategoryRows(isMovies ? 'movies' : 'series');
  }
  return HttpResponse.json({
    type: isMovies ? 'movies' : 'series',
    sections: [...curated, ...genreRows].filter((s) => s.items.length > 0),
  });
}

export const GET = withParentalControls(handleGET);
