import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeStateDatabases, stateDatabase, writeState } from '../src/state/database';
import { indexCatalogItems } from '../src/recommender/retrieval';
import {
  getKidsWarnedKeys,
  getTitleVibes,
  isRemoteLlmAvailable,
  isRemoteLlmUrl,
  llmCriticStatus,
  llmGenerateJson,
  resetRemoteLlmBackoffForTests,
  warmLlmVibeStep,
} from '../src/recommender/llm-critic';
import { buildDynamicMicroRows } from '../src/recommender/slate';
import { recommendationSignals } from '../src/lib/recommendation-signals';
import {
  analyzePosterStyleWithVision,
  deterministicDownloadExplanation,
  explainDownloadProblem,
  generateSpoilerSafeSeriesRecap,
  getCachedDownloadExplanation,
  getWatchedEpisodesWatermark,
  looksLikeNaturalLanguageQuery,
  matchBooksToProfileWatchMood,
  parseMessyFilenameWithAi,
  parseNaturalLanguageSearch,
  profilePosterStyleAffinities,
  searchCatalogByAiIntent,
  selectTracksForMoodPrompt,
  summarizeYouTubeVideo,
  warmBookVibesStep,
  warmMusicVibesStep,
} from '../src/lib/ai-features';
import { personalisedArtwork } from '../src/lib/recommendation-artwork';
import { mergeMediaItem } from '../src/lib/recommendation-fusion';
import { backfillMissingArtworkFromTmdb } from '../src/lib/recommendations';
import { recordRecommendationEvent, viewingContext } from '../src/lib/recommendation-signals';
import { TmdbClient } from '../src/lib/tmdb';
import type { BookItem, MediaItem } from '../src/types';

let dir = '';
const origEnv = { ...process.env };

function mkMovie(tmdbId: number, title: string, genres: string[], extra: Partial<MediaItem> = {}): MediaItem {
  return {
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie',
    title,
    year: 2018,
    genres,
    overview: 'A detailed overview that exceeds forty characters so catalog indexing and vibe tagging include this title.',
    communityRating: 8.1,
    durationMinutes: 98,
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'not_requested',
    ...extra,
  };
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'homestream-ai-features-'));
  process.env.DATA_DIR = dir;
  process.env.HOMESTREAM_HOST_TELEMETRY_FILE = join(dir, 'missing-telemetry.json');
  resetRemoteLlmBackoffForTests();
});

after(() => {
  closeStateDatabases();
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
  resetRemoteLlmBackoffForTests();
});

test('remote LAN LLM URL bypasses Proxmox host-guard and backs off gracefully when unreachable', async () => {
  assert.equal(isRemoteLlmUrl('http://127.0.0.1:11434'), false);
  assert.equal(isRemoteLlmUrl('http://localhost:11434'), false);
  assert.equal(isRemoteLlmUrl('http://[::1]:11434'), false);
  assert.equal(isRemoteLlmUrl('http://192.0.2.50:11434'), true);

  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  resetRemoteLlmBackoffForTests();

  let capturedBody: { options?: { num_thread?: number } } | undefined;
  const okFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(JSON.stringify({ response: '{"ok":true}' }), { status: 200 });
  };
  const ok = await llmGenerateJson('hi', { fetchFn: okFetch as typeof fetch, nowMs: 1_000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.remote, true);
  assert.equal((capturedBody as { options?: { num_thread?: number } } | undefined)?.options?.num_thread, undefined, 'remote GPU should not cap num_thread');

  // Unreachable triggers 60s backoff
  const failFetch = async () => { throw new Error('ECONNREFUSED'); };
  const fail = await llmGenerateJson('hi', { fetchFn: failFetch as typeof fetch, nowMs: 10_000 });
  assert.equal(fail.ok, false);
  assert.equal(isRemoteLlmAvailable(20_000), false);
  assert.equal(isRemoteLlmAvailable(71_000), true);

  // Subsequent call during backoff must not invoke fetch
  let calledDuringBackoff = false;
  const skip = await llmGenerateJson('hi', {
    fetchFn: (async () => { calledDuringBackoff = true; return new Response('{}'); }) as typeof fetch,
    nowMs: 25_000,
  });
  assert.equal(skip.ok, false);
  assert.equal(calledDuringBackoff, false);
  assert.equal(llmCriticStatus(25_000).remoteHost, true);
  resetRemoteLlmBackoffForTests();
});

test('upgraded vibe tagger strips generic genres, stores kids_warning, and drives dynamic vibe micro-rows', async () => {
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  resetRemoteLlmBackoffForTests();

  const movies = [
    mkMovie(101, 'Neon Shadow', ['Thriller', 'Mystery']),
    mkMovie(102, 'Rainy Harbor', ['Thriller', 'Crime']),
    mkMovie(103, 'Glass Corridor', ['Mystery', 'Sci-Fi']),
    mkMovie(104, 'Hollow Signal', ['Sci-Fi', 'Thriller']),
    mkMovie(105, 'Midnight Ferry', ['Mystery', 'Drama']),
    mkMovie(106, 'Bright Meadow', ['Animation', 'Family']),
  ];
  indexCatalogItems(movies);

  const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const isBright = String(body.prompt).includes('Bright Meadow');
    return new Response(JSON.stringify({
      response: JSON.stringify(
        isBright
          ? { vibes: ['animation', 'gentle', 'whimsical', 'heartwarming'], pacing: 'measured', mood: 'cozy', kids_warning: false }
          : { vibes: ['thriller', 'rainy neon', 'paranoia', 'cerebral'], pacing: 'slow-burn', mood: 'tense', kids_warning: true },
      ),
    }), { status: 200 });
  };

  const res = await warmLlmVibeStep(6, { fetchFn: mockFetch as typeof fetch });
  assert.equal(res.tagged, 6);
  const vibes = getTitleVibes(['Movie:101', 'Movie:106']);
  assert.ok(!vibes.get('Movie:101')?.vibes.includes('thriller'), 'generic genre repeat must be stripped');
  assert.equal(vibes.get('Movie:101')?.kidsWarning, true);
  assert.equal(vibes.get('Movie:106')?.kidsWarning, false);
  assert.equal(getKidsWarnedKeys().has('Movie:101'), true);
  assert.equal(getKidsWarnedKeys().has('Movie:106'), false);

  const profile = 'vibe-row-profile';
  writeState('profiles', [{ id: profile, name: 'Vibe Viewer' }]);
  const sig = recommendationSignals(profile);
  sig.recentItems = [movies[0]];
  const adultRows = buildDynamicMicroRows(movies, sig, { isKids: false });
  assert.ok(adultRows.some(r => r.id.startsWith('recommended-narrow-vibe-mood-')));
  assert.ok(adultRows.some(r => r.id.startsWith('recommended-narrow-vibe-tag-')));

  const kidsRows = buildDynamicMicroRows(movies, sig, { isKids: true });
  assert.ok(!kidsRows.some(r => r.id.startsWith('recommended-narrow-vibe-mood-')), 'kids_warning items must be excluded from kids vibe rows');
});

test('natural-language search parses intents, filters catalog with kids safety, and caches results', async () => {
  assert.equal(looksLikeNaturalLanguageQuery('Inception'), false);
  assert.equal(looksLikeNaturalLanguageQuery('funny 90s sci-fi under 100 minutes'), true);

  indexCatalogItems([
    mkMovie(201, 'Space Quip 95', ['Comedy', 'Science Fiction'], { year: 1995, durationMinutes: 92 }),
    mkMovie(202, 'Epic Bore 2022', ['Drama'], { year: 2022, durationMinutes: 170 }),
  ]);

  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      response: JSON.stringify({
        isNaturalLanguage: true,
        mediaType: 'movie',
        genres: ['comedy', 'science fiction'],
        vibes: ['quirky'],
        decade: 1990,
        maxRuntimeMinutes: 100,
        keywords: ['space'],
        interpreted: 'Funny 90s sci-fi movies under 100 minutes',
      }),
    }), { status: 200 });
  };

  const p1 = await parseNaturalLanguageSearch('funny 90s sci-fi under 100 minutes', { fetchFn: mockFetch as typeof fetch });
  const p2 = await parseNaturalLanguageSearch('funny 90s sci-fi under 100 minutes', { fetchFn: mockFetch as typeof fetch });
  assert.equal(calls, 1, 'identical NL queries must hit SQLite cache');
  assert.equal(p1?.decade, 1990);
  assert.equal(p2?.maxRuntimeMinutes, 100);

  const hits = searchCatalogByAiIntent(p1!, { isKids: false, limit: 10 });
  assert.ok(hits.some(h => h.tmdbId === 201));
  assert.ok(!hits.some(h => h.tmdbId === 202));
});

test('spoiler-safe series recap only sends watched episodes and caches by watermark', async () => {
  const series: MediaItem = {
    id: 'tmdb-tv-301',
    tmdbId: 301,
    type: 'Series',
    title: 'Signal Zero',
    genres: ['Sci-Fi'],
    overview: 'A mystery series.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'available',
    seasons: [{
      id: 's1',
      seasonNumber: 1,
      name: 'Season 1',
      episodeCount: 3,
      episodes: [
        { id: 'e1', seasonNumber: 1, episodeNumber: 1, name: 'Pilot', overview: 'Mira hears a radio tone.', durationMinutes: 45, thumbnailUrl: '', played: true },
        { id: 'e2', seasonNumber: 1, episodeNumber: 2, name: 'Static', overview: 'The tower goes dark.', durationMinutes: 45, thumbnailUrl: '', played: true },
        { id: 'e3', seasonNumber: 1, episodeNumber: 3, name: 'Finale Twist', overview: 'SECRET_UNWATCHED_SPOILER', durationMinutes: 45, thumbnailUrl: '', played: false },
      ],
    }],
  };

  const wm = getWatchedEpisodesWatermark(series);
  assert.equal(wm?.upToKey, 'S1E2');

  let sentPrompt = '';
  let callCount = 0;
  const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    callCount++;
    sentPrompt = JSON.parse(String(init?.body || '{}')).prompt;
    return new Response(JSON.stringify({ response: JSON.stringify({ summary: 'Mira heard a mysterious tone before the tower went dark.' }) }), { status: 200 });
  };

  const r1 = await generateSpoilerSafeSeriesRecap(series, wm!, { fetchFn: mockFetch as typeof fetch });
  const r2 = await generateSpoilerSafeSeriesRecap(series, wm!, { fetchFn: mockFetch as typeof fetch });
  assert.equal(callCount, 1);
  assert.equal(r1?.upToLabel, 'Through S1E2');
  assert.equal(r2?.summary, r1?.summary);
  assert.ok(!sentPrompt.includes('SECRET_UNWATCHED_SPOILER'), 'unwatched episode must NEVER be sent to LLM');
});

test('music moods, AI mood playlist selection, book watch-mood matching, YouTube TL;DR, and download explanations work end-to-end', async () => {
  const db = stateDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS music_albums (id TEXT PRIMARY KEY, title TEXT, artist TEXT, year INTEGER, in_library INTEGER, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS music_tracks (id TEXT PRIMARY KEY, album_id TEXT, title TEXT, artist TEXT, album TEXT, track_number INTEGER, disc_number INTEGER, duration_seconds REAL);
    CREATE TABLE IF NOT EXISTS profile_music_albums (profile_id TEXT, album_id TEXT, added_at TEXT, PRIMARY KEY(profile_id, album_id));
    CREATE TABLE IF NOT EXISTS books_catalog (book_id INTEGER PRIMARY KEY, foreign_book_id TEXT, title TEXT, author TEXT, file_path TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS native_media_items (id TEXT PRIMARY KEY, type TEXT, title TEXT, tmdb_id INTEGER);
    CREATE TABLE IF NOT EXISTS native_watch_history (profile_id TEXT, item_id TEXT, series_id TEXT, last_played_at TEXT);
  `);
  db.prepare('INSERT OR REPLACE INTO music_albums VALUES (?,?,?,?,?,?)').run('alb1', 'Night Drive', 'Synthwave Co', 2020, 1, '2026-01-01');
  db.prepare('INSERT OR REPLACE INTO music_tracks VALUES (?,?,?,?,?,?,?,?)').run('tr1', 'alb1', 'Neon Rain', 'Synthwave Co', 'Night Drive', 1, 1, 210);
  db.prepare('INSERT OR REPLACE INTO profile_music_albums VALUES (?,?,?)').run('p1', 'alb1', '2026-01-01');
  db.prepare('INSERT OR REPLACE INTO books_catalog VALUES (?,?,?,?,?,?)').run(77, 'fb77', 'Orbital Silence', 'A. Author', '/books/orbital.epub', '2026-01-01');
  db.prepare('INSERT OR REPLACE INTO native_media_items VALUES (?,?,?,?)').run('nat-1', 'Movie', 'Neon Shadow', 101);
  db.prepare('INSERT OR REPLACE INTO native_watch_history VALUES (?,?,?,?)').run('p1', 'nat-1', null, '2026-12-27T00:00:00Z');

  const musicFetch = async () => new Response(JSON.stringify({ response: JSON.stringify({ moods: ['chill', 'late-night'], energy: 'low', activity: 'driving' }) }), { status: 200 });
  assert.equal((await warmMusicVibesStep(2, { fetchFn: musicFetch as typeof fetch })).tagged, 1);

  const pickOffline = await selectTracksForMoodPrompt('p1', 'late-night chill', {
    fetchFn: (async () => { throw new Error('offline'); }) as typeof fetch,
  });
  assert.equal(pickOffline.length, 1);
  assert.equal(pickOffline[0].id, 'tr1');
  resetRemoteLlmBackoffForTests();

  const bookFetch = async () => new Response(JSON.stringify({ response: JSON.stringify({ moods: ['tense', 'cerebral'], pacing: 'slow-burn', themes: ['paranoia'] }) }), { status: 200 });
  assert.equal((await warmBookVibesStep(2, { fetchFn: bookFetch as typeof fetch })).tagged, 1);

  const books: BookItem[] = [{
    id: '77', foreignBookId: 'fb77', title: 'Orbital Silence', author: 'A. Author',
    overview: 'A slow-burn orbital thriller.', series: '', pageCount: 320, rating: 4.5,
    coverUrl: '', inLibrary: true, onShelf: true, formats: ['epub'], readable: true,
  }];
  const matchedBooks = matchBooksToProfileWatchMood(books, 'p1');
  assert.equal(matchedBooks.length, 1);
  assert.ok(matchedBooks[0].moodMatchReason?.includes('Matches your recent'));

  const ytFetch = async () => new Response(JSON.stringify({ response: JSON.stringify({ oneLiner: 'Deep dive into rocket engines.', bullets: ['Point 1', 'Point 2', 'Point 3'] }) }), { status: 200 });
  const yt = await summarizeYouTubeVideo({ videoId: 'dQw4w9WgXcQ', title: 'Rocket Engines 101' }, { fetchFn: ytFetch as typeof fetch });
  assert.equal(yt?.bullets.length, 3);

  const det = deterministicDownloadExplanation({ source: 'qbittorrent', title: 'Linux ISO', state: 'stalledDL', seeds: 0 });
  assert.ok(det.explanation.toLowerCase().includes('seeder'));

  const dlFetch = async () => new Response(JSON.stringify({ response: JSON.stringify({ explanation: 'No peers currently have the complete file.', suggestion: 'Try a better-seeded release.' }) }), { status: 200 });
  const exp = await explainDownloadProblem({ source: 'qbittorrent', title: 'Linux ISO', state: 'stalledDL', seeds: 0 }, { fetchFn: dlFetch as typeof fetch });
  assert.equal(exp.explanation, 'No peers currently have the complete file.');
  assert.equal(getCachedDownloadExplanation({ source: 'qbittorrent', title: 'Linux ISO', state: 'stalledDL', seeds: 0 })?.suggestion, 'Try a better-seeded release.');
});

test('messy filename AI cleaner parses anime/release tags, caches results, and falls back to null offline', async () => {
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  resetRemoteLlmBackoffForTests();

  const filePath = '/media/anime/[SubsPlease] Frieren - Beyond Journeys End - 04 (1080p) [A1B2C3D4].mkv';
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      response: JSON.stringify({
        cleanTitle: "Frieren: Beyond Journey's End",
        year: 2023,
        mediaType: 'tv',
        seasonNumber: 1,
        episodeNumber: 4,
        isSpecial: false,
      }),
    }), { status: 200 });
  };

  const p1 = await parseMessyFilenameWithAi(filePath, 'tv', { fetchFn: mockFetch as typeof fetch });
  const p2 = await parseMessyFilenameWithAi(filePath, 'tv', { fetchFn: mockFetch as typeof fetch });
  assert.equal(calls, 1, 'identical filename parse must hit SQLite cache');
  assert.equal(p1?.cleanTitle, "Frieren: Beyond Journey's End");
  assert.equal(p1?.episodeNumber, 4);
  assert.equal(p2?.seasonNumber, 1);

  const offline = await parseMessyFilenameWithAi('/media/movies/Weird.Release.XYZ.mkv', 'movie', {
    fetchFn: (async () => { throw new Error('offline'); }) as typeof fetch,
  });
  assert.equal(offline, null);
  resetRemoteLlmBackoffForTests();
});

test('visual AI poster picker learns profile style affinities and boosts preferred artwork while keeping fatigue rotation', async () => {
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_VISION_MODEL = 'moondream';
  resetRemoteLlmBackoffForTests();

  const visionFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const img = body.images?.[0] || '';
    const isMinimal = img === 'MINIMAL';
    return new Response(JSON.stringify({
      response: JSON.stringify(
        isMinimal
          ? { styles: ['moody', 'noir', 'atmospheric'], palette: 'dark', composition: 'minimalist' }
          : { styles: ['explosive', 'loud', 'glossy'], palette: 'vibrant', composition: 'action' },
      ),
    }), { status: 200 });
  };

  const s1 = await analyzePosterStyleWithVision('/dark1.jpg', { imageBase64: 'MINIMAL', fetchFn: visionFetch as typeof fetch });
  const s2 = await analyzePosterStyleWithVision('/dark2.jpg', { imageBase64: 'MINIMAL', fetchFn: visionFetch as typeof fetch });
  const s3 = await analyzePosterStyleWithVision('/loud1.jpg', { imageBase64: 'LOUD', fetchFn: visionFetch as typeof fetch });
  const s4 = await analyzePosterStyleWithVision('/loud2.jpg', { imageBase64: 'LOUD', fetchFn: visionFetch as typeof fetch });
  assert.equal(s1?.palette, 'dark');
  assert.equal(s2?.composition, 'minimalist');
  assert.equal(s3?.palette, 'vibrant');
  assert.equal(s4?.composition, 'action');

  const profile = 'poster-style-user';
  const prevMovie = mkMovie(801, 'Past Film', ['Thriller']);
  const nextMovie = mkMovie(802, 'Next Film', ['Thriller']);
  recordRecommendationEvent(profile, prevMovie, 'impression', viewingContext(), 'recommended-for-you', '/dark1.jpg');
  recordRecommendationEvent(profile, prevMovie, 'play', viewingContext(), 'recommended-for-you', '/dark1.jpg');
  for (let i = 0; i < 4; i++) {
    recordRecommendationEvent(profile, prevMovie, 'impression', viewingContext(), 'recommended-for-you', '/loud1.jpg');
  }

  const affinities = profilePosterStyleAffinities(profile);
  assert.ok((affinities.get('palette:dark') || 0) > 0);
  assert.ok((affinities.get('palette:vibrant') || 0) < 0);

  const origVariants = TmdbClient.prototype.getArtworkVariants;
  TmdbClient.prototype.getArtworkVariants = async () => ({
    posters: [
      { file_path: '/loud2.jpg', vote_average: 9.0 },
      { file_path: '/dark2.jpg', vote_average: 8.8 },
    ],
    backdrops: [],
  });
  try {
    const picked = await personalisedArtwork(profile, nextMovie, viewingContext(), new TmdbClient('fixture-key'));
    assert.equal(picked?.posterArtwork, '/dark2.jpg', 'must prefer dark minimalist artwork matching learned visual taste');
  } finally {
    TmdbClient.prototype.getArtworkVariants = origVariants;
    delete process.env.RECOMMENDER_VISION_MODEL;
  }
});

test('mergeMediaItem preserves TMDB artwork alongside AI catalog fields and backfillMissingArtworkFromTmdb persists to recommender_catalog', async () => {
  const aiEntry: MediaItem = {
    id: 'tmdb-movie-10830',
    tmdbId: 10830,
    type: 'Movie',
    title: 'Matilda',
    year: 1996,
    genres: ['Comedy', 'Family', 'Fantasy'],
    overview: 'Short',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'not_requested',
    vibes: ['whimsical', 'heartwarming'],
    mood: 'playful',
    pacing: 'brisk',
    aiReason: 'Matches your whimsical 90s comedy streak',
    cognitiveLoad: 'light',
    endingType: 'standalone',
    aiHook: 'A brilliant kid turns telekinesis on her terrible headmistress.',
  };
  const discoveryEntry: MediaItem = {
    id: 'tmdb-movie-10830',
    tmdbId: 10830,
    type: 'Movie',
    title: 'Matilda',
    year: 1996,
    genres: ['Comedy', 'Family'],
    overview: 'A young girl discovers she has extraordinary telekinetic powers.',
    posterUrl: 'https://image.tmdb.org/t/p/w500/matilda-poster.jpg',
    backdropUrl: 'https://image.tmdb.org/t/p/w1280/matilda-backdrop.jpg',
    source: 'tmdb',
    status: 'not_requested',
  };

  const merged = mergeMediaItem(aiEntry, discoveryEntry);
  assert.equal(merged.posterUrl, 'https://image.tmdb.org/t/p/w500/matilda-poster.jpg');
  assert.equal(merged.backdropUrl, 'https://image.tmdb.org/t/p/w1280/matilda-backdrop.jpg');
  assert.equal(merged.overview, discoveryEntry.overview);
  assert.deepEqual(merged.vibes, ['whimsical', 'heartwarming']);
  assert.equal(merged.mood, 'playful');
  assert.equal(merged.pacing, 'brisk');
  assert.equal(merged.aiReason, 'Matches your whimsical 90s comedy streak');
  assert.equal(merged.cognitiveLoad, 'light');
  assert.equal(merged.endingType, 'standalone');
  assert.equal(merged.aiHook, 'A brilliant kid turns telekinesis on her terrible headmistress.');

  // Seed recommender_catalog row with missing artwork
  indexCatalogItems([{
    ...aiEntry,
    posterUrl: '',
    backdropUrl: '',
    overview: 'Short',
  }]);
  const db = stateDatabase();
  db.prepare('UPDATE recommender_catalog SET poster_url = NULL, backdrop_url = NULL WHERE content_key = ?').run('Movie:10830');

  const origGetMovieDetails = TmdbClient.prototype.getMovieDetails;
  TmdbClient.prototype.getMovieDetails = async (id: number) => {
    if (id !== 10830) return null;
    return {
      ...discoveryEntry,
      posterUrl: 'https://image.tmdb.org/t/p/w500/matilda-hydrated.jpg',
      backdropUrl: 'https://image.tmdb.org/t/p/w1280/matilda-hydrated-bg.jpg',
    };
  };
  try {
    const hydrated = await backfillMissingArtworkFromTmdb(new TmdbClient('fixture-key'), [aiEntry], 8);
    assert.equal(hydrated[0]?.posterUrl, 'https://image.tmdb.org/t/p/w500/matilda-hydrated.jpg');
    assert.equal(hydrated[0]?.backdropUrl, 'https://image.tmdb.org/t/p/w1280/matilda-hydrated-bg.jpg');
    const persisted = db.prepare('SELECT poster_url, backdrop_url, overview FROM recommender_catalog WHERE content_key = ?')
      .get('Movie:10830') as { poster_url: string | null; backdrop_url: string | null; overview: string };
    assert.equal(persisted.poster_url, 'https://image.tmdb.org/t/p/w500/matilda-hydrated.jpg');
    assert.equal(persisted.backdrop_url, 'https://image.tmdb.org/t/p/w1280/matilda-hydrated-bg.jpg');
    assert.equal(persisted.overview, discoveryEntry.overview);
  } finally {
    TmdbClient.prototype.getMovieDetails = origGetMovieDetails;
  }
});
