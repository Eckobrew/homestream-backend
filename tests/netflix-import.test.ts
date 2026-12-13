import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseNetflixCsv, parseNetflixTitle, importNetflixWatchHistory } from '@/lib/netflix-import';
import { closeStateDatabases, stateDatabase } from '@/state/database';
import { ensureNativeMediaTables } from '@/lib/native-media';

test('parseNetflixCsv parses NetflixViewingHistory.csv with quoted titles', () => {
  const csv = [
    'Title,Date',
    '"Stranger Things: Season 1: Chapter One: The Vanishing of Will Byers","11/28/24"',
    '"Inception","2024-10-15"',
    '"Movie, With Comma","01/05/25"',
  ].join('\n');

  const res = parseNetflixCsv(csv);
  assert.equal(res.totalRows, 3);
  assert.equal(res.entries.length, 3);
  assert.equal(res.entries[0].rawTitle, 'Stranger Things: Season 1: Chapter One: The Vanishing of Will Byers');
  assert.equal(res.entries[2].rawTitle, 'Movie, With Comma');
});

test('parseNetflixCsv skips supplemental trailers in ViewingActivity.csv', () => {
  const csv = [
    'Profile Name,Start Time,Duration,Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country',
    'User,2024-11-28 20:00:00,00:01:30,,Inception (Trailer),HOOK,Smart TV,00:01:00,00:01:00,US',
    'User,2024-11-28 20:05:00,02:28:00,,Inception,,Smart TV,02:28:00,02:28:00,US',
  ].join('\n');

  const res = parseNetflixCsv(csv);
  assert.equal(res.totalRows, 2);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].rawTitle, 'Inception');
});

test('parseNetflixTitle distinguishes episodes and movies', () => {
  const ep = parseNetflixTitle('Stranger Things: Season 2: Chapter One: MADMAX');
  assert.equal(ep.kind, 'episode');
  assert.equal(ep.seriesTitle, 'Stranger Things');
  assert.equal(ep.seasonNumber, 2);
  assert.equal(ep.episodeTitle, 'Chapter One: MADMAX');

  const limited = parseNetflixTitle("The Queen's Gambit: Limited Series: Openings");
  assert.equal(limited.kind, 'episode');
  assert.equal(limited.seriesTitle, "The Queen's Gambit");
  assert.equal(limited.seasonNumber, 1);
  assert.equal(limited.episodeTitle, 'Openings');

  const movie = parseNetflixTitle('Spider-Man: Into the Spider-Verse');
  assert.equal(movie.kind, 'movie');
  assert.equal(movie.title, 'Spider-Man: Into the Spider-Verse');
});

test('importNetflixWatchHistory matches native movies and episodes and records watch history', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-netflix-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;

  try {
    ensureNativeMediaTables();
    const db = stateDatabase();
    const now = Date.now();

    db.prepare('DELETE FROM native_watch_history WHERE profile_id = ?').run('test-profile');

    db.prepare(`
      INSERT OR REPLACE INTO native_media_items (id, library_id, type, title, created_at, updated_at)
      VALUES (?, 'lib-1', 'Movie', ?, ?, ?)
    `).run('nat-mov-1', 'Inception', now, now);

    db.prepare(`
      INSERT OR REPLACE INTO native_media_items (id, library_id, type, title, created_at, updated_at)
      VALUES (?, 'lib-1', 'Series', ?, ?, ?)
    `).run('nat-ser-1', 'Stranger Things', now, now);

    db.prepare(`
      INSERT OR REPLACE INTO native_media_episodes (id, series_id, season_number, episode_number, name, runtime_seconds)
      VALUES (?, ?, 1, 1, ?, ?)
    `).run('nat-ep-1', 'nat-ser-1', 'Chapter One: The Vanishing of Will Byers', 3000);

    const csv = [
      'Title,Date',
      '"Inception","2024-11-01"',
      '"Stranger Things: Season 1: Chapter One: The Vanishing of Will Byers","2024-11-02"',
      '"Unknown Movie","2024-11-03"',
    ].join('\n');

    const dryRes = importNetflixWatchHistory('test-profile', csv, { dryRun: true });
    assert.equal(dryRes.matched, 2);
    assert.equal(dryRes.imported, 0);
    assert.equal(dryRes.unmatched.length, 1);

    const res = importNetflixWatchHistory('test-profile', csv);
    assert.equal(res.totalRows, 3);
    assert.equal(res.matched, 2);
    assert.equal(res.imported, 2);
    assert.equal(res.unmatched.length, 1);
    assert.equal(res.unmatched[0].title, 'Unknown Movie');

    const history = db
      .prepare('SELECT item_id, played FROM native_watch_history WHERE profile_id = ? ORDER BY item_id')
      .all('test-profile') as Array<{ item_id: string; played: number }>;

    assert.equal(history.length, 2);
    assert.deepEqual(history.map((h) => [h.item_id, h.played]), [
      ['nat-ep-1', 1],
      ['nat-mov-1', 1],
    ]);
  } finally {
    closeStateDatabases();
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('catalog import preserves non-library history, rejects ambiguous matches and remains idempotent and profile scoped', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-netflix-catalog-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  const { importNetflixCatalogHistory } = await import('@/lib/netflix-import');
  const { recommendationSignals, resetRecommendations } = await import('@/lib/recommendation-signals');
  const series = { id: 'tmdb-tv-101', tmdbId: 101, title: 'Fixture Show', type: 'Series', genres: ['Mystery'], posterUrl: '', backdropUrl: '', overview: '' } as import('@/types').MediaItem;
  const movie = { ...series, id: 'tmdb-movie-102', tmdbId: 102, title: 'Ambiguous', type: 'Movie' } as import('@/types').MediaItem;
  const search = async (q: string) => q === series.title ? [series] : q === movie.title ? [movie, { ...movie, id: 'tmdb-movie-103', tmdbId: 103 }] : [];
  const csv = 'Title,Date\n"Fixture Show: Season 1: Pilot","12/12/26"\n"Fixture Show: Season 1: Second","12/11/26"\n"Ambiguous","12/10/26"\n"Unknown","12/9/26"\n"Fixture Show: Third episode","12/8/26"\n" ","12/8/26"';
  try {
    const dry = await importNetflixCatalogHistory('nathan', csv, { dryRun: true, search });
    assert.equal(dry.resolvedEntries, 3);
    assert.equal(dry.blankRows, 1);
    assert.equal(stateDatabase().prepare("SELECT name FROM sqlite_master WHERE name='netflix_watch_history'").get(), undefined);
    const result = await importNetflixCatalogHistory('nathan', csv, { search });
    assert.equal(result.stored, 5);
    assert.equal(result.resolvedTitles, 1);
    assert.equal(result.unresolved.length, 2);
    assert.equal((await importNetflixCatalogHistory('nathan', csv, { search })).stored, 0);
    assert.equal(recommendationSignals('nathan').recentItems.length, 1);
    assert.ok(recommendationSignals('nathan').genreWeights.get('mystery')! > 0);
    assert.equal(recommendationSignals('other').recentItems.length, 0);
    assert.equal(stateDatabase().prepare('SELECT count(*) AS n FROM native_watch_history').get()!.n, 0);
    resetRecommendations('nathan');
    assert.equal(recommendationSignals('nathan').recentItems.length, 0);
    assert.equal(stateDatabase().prepare('SELECT count(*) AS n FROM netflix_watch_history').get()!.n, 5);
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reviewed resolutions survive re-import and invalid batches roll back without touching another profile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-netflix-review-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  const { importNetflixCatalogHistory, resolveNetflixHistory } = await import('@/lib/netflix-import');
  const movie = { id: 'tmdb-movie-123', tmdbId: 123, title: 'Alternate Name', type: 'Movie', year: 2000, genres: ['Thriller'], posterUrl: '', backdropUrl: '', overview: '' } as import('@/types').MediaItem;
  const csv = 'Title,Date\n"Export Alias","12/1/26"';
  try {
    await importNetflixCatalogHistory('nathan', csv, { search: async () => [] });
    await importNetflixCatalogHistory('other', csv, { search: async () => [] });
    const choice = { rawTitle: 'Export Alias', item: movie, reviewRequired: true, reason: 'Most likely Netflix version; user authorised tentative resolution' };
    assert.throws(() => resolveNetflixHistory('nathan', [choice, { ...choice, rawTitle: 'Absent title' }]), /absent/);
    assert.equal(stateDatabase().prepare('SELECT metadata_json FROM netflix_watch_history WHERE profile_id=?').get('nathan')!.metadata_json, null);
    assert.equal(resolveNetflixHistory('nathan', [choice]).updatedEntries, 1);
    assert.equal(resolveNetflixHistory('nathan', [choice]).updatedEntries, 0);
    const rerun = await importNetflixCatalogHistory('nathan', csv, { search: async () => { throw new Error('Saved resolution should bypass search'); } });
    assert.equal(rerun.resolvedEntries, 1);
    assert.equal(rerun.stored, 0);
    assert.equal(stateDatabase().prepare('SELECT review_required FROM netflix_title_resolutions WHERE profile_id=?').get('nathan')!.review_required, 1);
    assert.equal(stateDatabase().prepare('SELECT metadata_json FROM netflix_watch_history WHERE profile_id=?').get('other')!.metadata_json, null);
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncNetflixStreamProgress populates watched stream_progress and caps Continue Watching to recent unfinished series', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-netflix-sync-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  const { importNetflixCatalogHistory, syncNetflixStreamProgress } = await import('@/lib/netflix-import');
  const { getStreamProgress, getStreamResumeItems } = await import('@/lib/stream-progress');
  const nowMs = Date.UTC(2026, 11, 13, 22, 0, 0);

  const makeShow = (tmdbId: number, title: string, eps: Array<{ s: number; e: number; name: string; airDate?: string }>): import('@/types').MediaItem => ({
    id: `tmdb-tv-${tmdbId}`, tmdbId, title, type: 'Series', genres: ['Drama'], posterUrl: '', backdropUrl: '', overview: '', source: 'tmdb', status: 'not_requested',
    seasons: [...new Set(eps.map(x => x.s))].map(s => ({
      id: `tmdb-season-${tmdbId}-${s}`, seasonNumber: s, name: `Season ${s}`,
      episodeCount: eps.filter(x => x.s === s).length,
      episodes: eps.filter(x => x.s === s).map(x => ({
        id: `tmdb-ep-${tmdbId}-${x.s}-${x.e}`, name: x.name, episodeNumber: x.e, seasonNumber: x.s,
        overview: '', thumbnailUrl: '', durationMinutes: 45, airDate: x.airDate || '2025-01-01', tmdbId,
      })),
    })),
  });

  const shows = new Map<number, import('@/types').MediaItem>([
    [101, makeShow(101, 'Recent Show A', [{ s: 1, e: 1, name: 'Ep One' }, { s: 1, e: 2, name: 'Ep Two' }])],
    [102, makeShow(102, 'Recent Show B', [{ s: 1, e: 1, name: 'Ep1' }, { s: 1, e: 2, name: 'Ep2' }, { s: 1, e: 3, name: 'Finale' }, { s: 2, e: 1, name: 'Next Season' }])],
    [103, makeShow(103, 'Dropped Trial', [{ s: 1, e: 1, name: 'Start' }, { s: 1, e: 2, name: 'Continue' }])],
    [104, makeShow(104, 'Finished Show', [{ s: 1, e: 1, name: 'Only Ep' }])],
    [105, makeShow(105, 'Old Show', [{ s: 1, e: 1, name: 'Ancient' }, { s: 1, e: 2, name: 'Unwatched' }])],
    [106, makeShow(106, 'Old Loved Binge', [{ s: 1, e: 1, name: 'Part 1' }, { s: 1, e: 2, name: 'Part 2' }, { s: 1, e: 3, name: 'Part 3' }, { s: 1, e: 4, name: 'Part 4' }])],
  ]);
  const movie = { id: 'tmdb-movie-201', tmdbId: 201, title: 'Watched Movie', type: 'Movie', genres: ['Action'], posterUrl: '', backdropUrl: '', overview: '', durationMinutes: 110, source: 'tmdb' } as import('@/types').MediaItem;
  const search = async (q: string) => {
    if (q === movie.title) return [movie];
    for (const s of shows.values()) if (s.title === q) return [s];
    return [];
  };
  const csv = [
    'Title,Date',
    '"Watched Movie","12/13/26"',
    '"Recent Show A: Season 1: Ep One","12/13/26"',
    '"Recent Show B: Season 1: Ep1","12/10/26"',
    '"Recent Show B: Season 1: Ep2","12/11/26"',
    '"Recent Show B: Season 1: Finale","12/12/26"',
    '"Dropped Trial: Season 1: Start","11/20/26"',
    '"Finished Show: Season 1: Only Ep","12/13/26"',
    '"Old Show: Season 1: Ancient","01/01/25"',
    '"Old Loved Binge: Season 1: Part 1","01/01/24"',
    '"Old Loved Binge: Season 1: Part 2","01/02/24"',
    '"Old Loved Binge: Season 1: Part 3","01/03/24"',
  ].join('\n');

  try {
    await importNetflixCatalogHistory('nathan', csv, { search, syncProgress: false });
    const resumeCalls: Array<{ itemId: string; ticks: number; recordedAt: number }> = [];
    const syncRes = await syncNetflixStreamProgress('nathan', {
      continueWatchingLimit: 3,
      continueWatchingMaxAgeDays: 60,
      nowMs,
      getTvDetails: async (id) => shows.get(id) || null,
      saveContinueWatching: async (pid, itemId, ticks, recordedAt) => {
        resumeCalls.push({ itemId, ticks, recordedAt });
        const db = stateDatabase();
        db.prepare('INSERT OR REPLACE INTO stream_progress (profile_id,item_id,position_ticks,updated_at) VALUES (?,?,?,?)').run(pid, itemId, ticks, recordedAt);
        db.prepare('INSERT OR REPLACE INTO stream_resume_metadata (profile_id,item_id,metadata_json,duration_ticks,hidden) VALUES (?,?,?,?,0)')
          .run(pid, itemId, JSON.stringify({ id: itemId, tmdbId: Number(itemId.split('-')[2]), title: itemId, type: 'Episode', genres: [], overview: '', posterUrl: '', backdropUrl: '', source: 'tmdb' }), 45 * 60 * 10_000_000);
      },
    });

    assert.equal(syncRes.moviesMarked, 1);
    assert.equal(syncRes.episodesMarked, 10);
    assert.equal(syncRes.continueWatchingAdded, 3);
    // Binged Recent Show B, Recent Show A, AND Old Loved Binge (strong genre match + 3 eps) qualify;
    // 23-day-old 1-ep Dropped Trial, Finished Show, and 1-ep Old Show stay excluded.
    assert.deepEqual(new Set(resumeCalls.map(c => c.itemId)), new Set(['tmdb-ep-102-2-1', 'tmdb-ep-101-1-2', 'tmdb-ep-106-1-4']));

    // Watched items are recorded in stream_progress, while Continue Watching keeps chronological order
    assert.ok(getStreamProgress('nathan', 'tmdb-movie-201') > 0);
    assert.ok(getStreamProgress('nathan', 'tmdb-ep-103-1-1') > 0);
    assert.ok(getStreamProgress('nathan', 'tmdb-ep-104-1-1') > 0);
    assert.ok(getStreamProgress('nathan', 'tmdb-ep-105-1-1') > 0);
    const resume = await getStreamResumeItems('nathan', 10, false);
    assert.deepEqual(resume.map(r => r.id), ['tmdb-ep-101-1-2', 'tmdb-ep-102-2-1', 'tmdb-ep-106-1-4']);

    // Re-running is idempotent and does not duplicate or overwrite existing active Continue Watching entries
    const rerun = await syncNetflixStreamProgress('nathan', {
      continueWatchingLimit: 3,
      continueWatchingMaxAgeDays: 60,
      nowMs,
      getTvDetails: async (id) => shows.get(id) || null,
      saveContinueWatching: async (_pid, itemId, ticks, recordedAt) => { resumeCalls.push({ itemId, ticks, recordedAt }); },
    });
    assert.equal(rerun.moviesMarked, 0);
    assert.equal(rerun.episodesMarked, 0);
    assert.equal(rerun.continueWatchingAdded, 0); // Existing active series count toward the limit so re-imports never flood Continue Watching
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
