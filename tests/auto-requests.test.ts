import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { createSession } from '@/lib/session';
import { closeStateDatabases, stateDatabase, writeState } from '@/state/database';
import { ensureNativeMediaTables, recordNativeWatchProgress } from '@/lib/native-media';
import { saveUserRequest } from '@/lib/user-requests';
import {
  findDownloadedNativeFile,
  evictAutoManagedItem,
  listAutoManagedMedia,
  runAutoRequestCycle,
  runAutoStorageCleanup,
  saveAutoRequestSettings,
  setAutoManagedPinned,
} from '@/lib/auto-requests';

const dir = mkdtempSync(join(tmpdir(), 'homestream-auto-req-'));
const prevDir = process.env.DATA_DIR;
const prevSecret = process.env.HOMESTREAM_SESSION_SECRET;
process.env.DATA_DIR = dir;
process.env.HOMESTREAM_SESSION_SECRET = 'test-auto-request-session-secret-32-chars';

test.after(() => {
  closeStateDatabases();
  if (prevDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDir;
  if (prevSecret === undefined) delete process.env.HOMESTREAM_SESSION_SECRET;
  else process.env.HOMESTREAM_SESSION_SECRET = prevSecret;
  rmSync(dir, { recursive: true, force: true });
});

const GIB = 1024 ** 3;
const healthyDisk = async () => ({ freeBytes: 800 * GIB, totalBytes: 1200 * GIB, mountPath: '/movies' });
const incompleteDisk = async () => ({ freeBytes: 187 * GIB, totalBytes: 188 * GIB });
const idleQbit = { isConfigured: () => true, getDownloadingTorrents: async () => [] };

test('TV binge trigger requests rest of season, staggers downloads, and pauses when incomplete queue is busy', async () => {
  ensureNativeMediaTables();
  const db = stateDatabase();
  const now = Date.now();
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_playback_sessions (
    profile_id TEXT NOT NULL, session_id TEXT NOT NULL, playable_id TEXT NOT NULL, content_key TEXT NOT NULL,
    metadata_json TEXT NOT NULL, recommendation_id TEXT NOT NULL DEFAULT '', row_id TEXT NOT NULL DEFAULT '',
    artwork TEXT NOT NULL DEFAULT '', variant TEXT NOT NULL, started_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
    last_position REAL NOT NULL DEFAULT 0, watch_seconds REAL NOT NULL DEFAULT 0,
    play_counted INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id,session_id))`);

  // Two real streamed episodes of Will Trent S2
  const meta = JSON.stringify({ seriesName: 'Will Trent', title: 'Episode' });
  db.prepare(`INSERT INTO recommendation_playback_sessions VALUES('nathan','sess-1','tmdb-ep-208569-2-4','Series:208569',?,'','','','control',?,?,900,900,1,0,0)`).run(meta, now - 60000, now - 60000);
  db.prepare(`INSERT INTO recommendation_playback_sessions VALUES('nathan','sess-2','tmdb-ep-208569-2-5','Series:208569',?,'','','','control',?,?,900,900,1,0,0)`).run(meta, now - 30000, now - 30000);

  const sonarrCalls: Array<{ tvdb: string | number; seasons: number[] | 'all' | undefined }> = [];
  const fakeSonarr = {
    isConfigured: () => true,
    getAllSeries: async () => [],
    requestSeries: async (tvdb: string | number, seasons?: number[] | 'all') => { sonarrCalls.push({ tvdb, seasons }); return { success: true, series: { id: 55, title: 'Will Trent', tvdbId: 418716 } }; },
    getSeriesById: async () => null,
    unmonitorAndDeleteSeasonFiles: async () => ({ success: true, deletedFiles: 0 }),
  };
  const fakeTmdb = {
    isConfigured: () => true,
    getTvdbId: async () => 418716,
    getTvDetails: async () => ({ id: 'tmdb-tv-208569', tmdbId: 208569, title: 'Will Trent', type: 'Series' as const, genres: [], overview: '', posterUrl: '', backdropUrl: '', source: 'tmdb' as const, status: 'not_requested' as const, seasons: [{ id: 's2', seasonNumber: 2, name: 'S2', episodeCount: 10, episodes: [] }] }),
  };
  const fakeRadarr = { isConfigured: () => false, getMovieByTmdb: async () => null, requestMovie: async () => ({ success: false }), deleteMovie: async () => false };

  // Busy incomplete queue pauses auto-requesting
  const busyQbit = { isConfigured: () => true, getDownloadingTorrents: async () => [{ hash: 'a' }, { hash: 'b' }] as never };
  const paused = await runAutoRequestCycle({ sonarr: fakeSonarr, radarr: fakeRadarr, tmdb: fakeTmdb, qbit: busyQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now });
  assert.equal(paused.requested.length, 0);
  assert.match(paused.skippedReason || '', /incomplete.*download/);

  // Idle queue allows requesting Will Trent Season 2
  const active = await runAutoRequestCycle({ sonarr: fakeSonarr, radarr: fakeRadarr, tmdb: fakeTmdb, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now });
  assert.deepEqual(active.requested, ['tv:208569:s2']);
  assert.equal(sonarrCalls.length, 1);
  assert.deepEqual(sonarrCalls[0], { tvdb: 418716, seasons: [2] });

  // Stagger cooldown blocks immediate follow-up grab
  const staggered = await runAutoRequestCycle({ sonarr: fakeSonarr, radarr: fakeRadarr, tmdb: fakeTmdb, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now + 5 * 60_000 });
  assert.equal(staggered.requested.length, 0);
  assert.match(staggered.skippedReason || '', /Stagger cooldown/);
});

test('high-confidence movie pre-fetch enforces strict movie caps, respects manual requests, and evicts only unpinned auto-managed items', async () => {
  ensureNativeMediaTables();
  writeState('profiles', [{ id: 'nathan', name: 'Nathan', isKids: false }]);
  saveAutoRequestSettings({ enabled: true, tvBingeEnabled: false, moviePrefetchEnabled: true, maxMoviesPerDay: 1, maxAutoManagedMovies: 2, movieStorageBudgetGb: 20, staggerMinutes: 0 });

  // Mark movie 5001 as manually requested -> must NEVER be auto-requested or touched
  saveUserRequest({ id: 'movie-5001', mediaType: 'movie', mediaId: 5001, title: 'Manual Pick', status: 'processing', requestedAt: new Date().toISOString() });

  const db = stateDatabase();
  const now = Date.now();
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_jobs (
    id TEXT PRIMARY KEY, profile TEXT NOT NULL, headers TEXT NOT NULL, state TEXT NOT NULL,
    lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    available INTEGER NOT NULL, result TEXT, created INTEGER NOT NULL)`);
  const feed = {
    sections: [{
      id: 'recommended-for-you',
      title: 'Recommended for You',
      items: [
        { id: 'tmdb-movie-5001', tmdbId: 5001, title: 'Manual Pick', type: 'Movie', genres: ['Drama'], communityRating: 8.8, year: 2024, source: 'tmdb', status: 'requested', overview: '', posterUrl: '', backdropUrl: '' },
        { id: 'tmdb-movie-5002', tmdbId: 5002, title: 'Top Auto Movie', type: 'Movie', genres: ['Thriller'], communityRating: 8.5, year: 2024, source: 'tmdb', status: 'not_requested', overview: '', posterUrl: '', backdropUrl: '' },
        { id: 'tmdb-movie-5003', tmdbId: 5003, title: 'Second Auto Movie', type: 'Movie', genres: ['Thriller'], communityRating: 8.4, year: 2024, source: 'tmdb', status: 'not_requested', overview: '', posterUrl: '', backdropUrl: '' },
      ],
    }],
  };
  db.prepare("INSERT OR REPLACE INTO recommendation_jobs VALUES('j1','nathan','{}','done',NULL,0,1,?,?,?)").run(now, JSON.stringify(feed), now);

  const requestedMovies: number[] = [];
  const deletedMovies: number[] = [];
  const fakeRadarr = {
    isConfigured: () => true,
    getMovieByTmdb: async (id: number) => requestedMovies.includes(id) ? { id: 900 + id, title: `Movie ${id}`, tmdbId: id, hasFile: true, sizeOnDisk: 12 * GIB } : null,
    requestMovie: async (id: number) => { requestedMovies.push(id); return { success: true, movie: { id: 900 + id, title: `Movie ${id}`, tmdbId: id } }; },
    deleteMovie: async (id: number) => { deletedMovies.push(id); return true; },
  };
  const fakeSonarr = { isConfigured: () => false, getAllSeries: async () => [], requestSeries: async () => ({ success: false }), getSeriesById: async () => null, unmonitorAndDeleteSeasonFiles: async () => ({ success: false, deletedFiles: 0 }) };

  // Run 1: skips manual movie 5001, requests top movie 5002 (capped at 1/day)
  const r1 = await runAutoRequestCycle({ radarr: fakeRadarr, sonarr: fakeSonarr, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now });
  assert.deepEqual(r1.requested, ['movie:5002']);

  // Run 2 same day: blocked by maxMoviesPerDay = 1
  const r2 = await runAutoRequestCycle({ radarr: fakeRadarr, sonarr: fakeSonarr, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now + 60_000 });
  assert.equal(r2.requested.length, 0);

  // Pin movie 5002 -> cleanup must NOT evict it even under low disk space
  assert.equal(setAutoManagedPinned('movie:5002', true), true);
  const pinnedCleanup = await runAutoStorageCleanup(undefined, {
    radarr: fakeRadarr, sonarr: fakeSonarr,
    getDiskSpace: async () => ({ freeBytes: 50 * GIB, totalBytes: 1200 * GIB, mountPath: '/movies' }),
    nowMs: now + 40 * 86_400_000,
  });
  assert.equal(pinnedCleanup.evicted.length, 0);
  assert.equal(deletedMovies.length, 0);

  // Unpin + mark watched 10 days ago -> cleanup cleanly evicts it via Radarr
  assert.equal(setAutoManagedPinned('movie:5002', false), true);
  db.prepare(`INSERT OR REPLACE INTO native_media_items (id, library_id, type, title, tmdb_id, year, genres_json, overview, created_at, updated_at)
    VALUES('nat-m-5002','lib','Movie','Top Auto Movie',5002,2024,'[]','',?,?)`).run(now, now);
  recordNativeWatchProgress('nathan', 'nat-m-5002', 0, 7200 * 10_000_000, true, undefined, 7200, now);
  const cleaned = await runAutoStorageCleanup(undefined, {
    radarr: fakeRadarr, sonarr: fakeSonarr, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now + 10 * 86_400_000,
  });
  assert.deepEqual(cleaned.evicted, ['movie:5002']);
  assert.deepEqual(deletedMovies, [5902]);
  assert.equal(listAutoManagedMedia().find(i => i.mediaKey === 'movie:5002')?.state, 'evicted');
});

test('torrent stream endpoint seamlessly swaps to local downloaded file on next episode and admin API enforces access', async () => {
  ensureNativeMediaTables();
  const db = stateDatabase();
  const now = Date.now();
  const localVideo = join(dir, 'will-trent-s02e05.mp4');
  writeFileSync(localVideo, Buffer.from('0123456789abcdef'));

  db.prepare(`INSERT OR REPLACE INTO native_media_items (id, library_id, type, title, tmdb_id, year, genres_json, overview, created_at, updated_at)
    VALUES('nat-s-208569','lib','Series','Will Trent',208569,2023,'[]','',?,?)`).run(now, now);
  db.prepare(`INSERT OR REPLACE INTO native_media_episodes (id, series_id, season_number, episode_number, name, runtime_seconds)
    VALUES('nat-e-208569-2-5','nat-s-208569',2,5,'Episode 5',2580)`).run();
  db.prepare(`INSERT OR REPLACE INTO native_media_files (id, item_id, episode_id, file_path, file_size, duration_ticks, updated_at)
    VALUES('nat-f-208569-2-5','nat-s-208569','nat-e-208569-2-5',?,?,?,?)`).run(localVideo, 16, 2580 * 10_000_000, new Date(now).toISOString());

  const found = findDownloadedNativeFile(208569, 'tv', 2, 5);
  assert.equal(found?.fileId, 'nat-f-208569-2-5');

  writeState('profiles', [
    { id: 'admin-1', name: 'Admin', isAdministrator: true, isKids: false },
    { id: 'kid-1', name: 'Kid', isAdministrator: false, isKids: true, kidsRating: 'PG' },
  ]);
  const app = createApp();
  try {
    const adminTok = await createSession({ id: 'admin-1', name: 'Admin', admin: true }, 'web');
    const kidTok = await createSession({ id: 'kid-1', name: 'Kid', admin: false }, 'web');

    // Torrent endpoint serves the downloaded local file directly without touching Sonarr/torrents!
    const probe = await app.inject({
      method: 'GET',
      url: '/api/v1/stream/torrent?tmdbId=208569&type=tv&season=2&episode=5&probe=1',
      headers: { cookie: `homeflix_session=${adminTok}` },
    });
    assert.equal(probe.statusCode, 200);
    assert.equal(probe.json().source, 'native-local');
    assert.equal(probe.json().durationSeconds, 2580);

    const direct = await app.inject({
      method: 'GET',
      url: '/api/v1/stream/torrent?tmdbId=208569&type=tv&season=2&episode=5&native=1',
      headers: { cookie: `homeflix_session=${adminTok}` },
    });
    assert.equal(direct.statusCode, 200);
    assert.equal(direct.headers['x-homestream-source'], 'native-local');
    assert.equal(direct.body, '0123456789abcdef');

    // Auto-requests admin endpoint enforces admin-only access
    const adminGet = await app.inject({ method: 'GET', url: '/api/v1/auto-requests', headers: { cookie: `homeflix_session=${adminTok}` } });
    assert.equal(adminGet.statusCode, 200);
    assert.equal(typeof adminGet.json().settings.enabled, 'boolean');

    const kidGet = await app.inject({ method: 'GET', url: '/api/v1/auto-requests?userId=kid-1', headers: { cookie: `homeflix_session=${kidTok}` } });
    assert.equal(kidGet.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('incomplete LVM-thin byte budget reserves headroom for user requests & fails closed when qBittorrent is unreachable', async () => {
  const db = stateDatabase();
  const now = Date.now() + 20 * 86_400_000;
  saveAutoRequestSettings({
    enabled: true,
    tvBingeEnabled: false,
    moviePrefetchEnabled: true,
    maxMoviesPerDay: 2,
    maxAutoManagedMovies: 5,
    movieStorageBudgetGb: 40,
    maxConcurrentDownloads: 3,
    maxIncompleteGb: 80,
    staggerMinutes: 0,
    dryRun: false,
  });

  writeState('profiles', [{ id: 'nathan', name: 'Nathan', isAdministrator: true, isKids: false }]);
  db.prepare("INSERT OR REPLACE INTO recommendation_jobs VALUES('job-inc','nathan','{}','done',NULL,0,1,?,?,?)").run(
    now,
    JSON.stringify({
      sections: [{
        id: 'recommended-for-you',
        title: 'Recommended',
        items: [{ id: 'tmdb-movie-6101', type: 'Movie', title: 'Incomplete Guard Movie', tmdbId: 6101, communityRating: 8.6, source: 'tmdb' }],
      }],
    }),
    now,
  );

  const requestedMovies: number[] = [];
  const fakeRadarr = {
    isConfigured: () => true,
    getMovieByTmdb: async () => null,
    requestMovie: async (tmdbId: number) => { requestedMovies.push(tmdbId); return { success: true, movie: { id: 6900 + tmdbId, title: 'x', tmdbId, hasFile: false, sizeOnDisk: 0 } }; },
    deleteMovie: async () => true,
  };
  const fakeSonarr = {
    isConfigured: () => false,
    getAllSeries: async () => [],
    requestSeries: async () => ({ success: false }),
    getSeriesById: async () => null,
    unmonitorAndDeleteSeasonFiles: async () => ({ success: true, deletedFiles: 0 }),
  };

  // 1. qBittorrent unreachable -> fail closed so /incomplete is never filled blind
  const unreachable = await runAutoRequestCycle({
    radarr: fakeRadarr,
    sonarr: fakeSonarr,
    qbit: {
      isConfigured: () => true,
      getDownloadingTorrents: async () => [],
      getIncompleteVolumeUsage: async () => ({ ok: false, activeCount: 0, movingCount: 0, downloadedBytes: 0, committedBytes: 0 }),
    },
    getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk,
    nowMs: now,
  });
  assert.deepEqual(unreachable.requested, []);
  assert.match(unreachable.skippedReason || '', /unreachable/i);

  // 2. Single 72 GB user download (activeCount=1 < maxConcurrent=3) + 10 GB movie reserve > 80 GB cap -> pauses to keep headroom
  const tightIncomplete = await runAutoRequestCycle({
    radarr: fakeRadarr,
    sonarr: fakeSonarr,
    qbit: {
      isConfigured: () => true,
      getDownloadingTorrents: async () => [],
      getIncompleteVolumeUsage: async () => ({ ok: true, activeCount: 1, movingCount: 1, downloadedBytes: 72 * 1024 ** 3, committedBytes: 72 * 1024 ** 3 }),
    },
    getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk,
    nowMs: now + 1000,
  });
  assert.deepEqual(tightIncomplete.requested, []);
  assert.match(tightIncomplete.skippedReason || '', /incomplete/i);

  // 3. Once user download drops to 40 GB committed (40 + 10 <= 80 GB) -> movie auto-request proceeds while leaving room on /incomplete
  const roomy = await runAutoRequestCycle({
    radarr: fakeRadarr,
    sonarr: fakeSonarr,
    qbit: {
      isConfigured: () => true,
      getDownloadingTorrents: async () => [],
      getIncompleteVolumeUsage: async () => ({ ok: true, activeCount: 1, movingCount: 0, downloadedBytes: 15 * 1024 ** 3, committedBytes: 40 * 1024 ** 3 }),
    },
    getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk,
    nowMs: now + 2000,
  });
  assert.deepEqual(roomy.requested, ['movie:6101']);
  assert.deepEqual(requestedMovies, [6101]);
});

test('auto-managed movies rotate oldest unpinned movie out when slots are full and a fresher pick is ready', async () => {
  const db = stateDatabase();
  const base = Date.now() + 40 * 86_400_000;
  // Clear prior active auto-managed movies to isolate rotation test
  db.prepare("DELETE FROM auto_managed_media WHERE media_type='movie'").run();

  saveAutoRequestSettings({
    enabled: true,
    tvBingeEnabled: false,
    moviePrefetchEnabled: true,
    maxMoviesPerDay: 1,
    maxAutoManagedMovies: 2,
    movieStorageBudgetGb: 40,
    maxConcurrentDownloads: 2,
    maxIncompleteGb: 80,
    staggerMinutes: 0,
    movieRotationDays: 5,
    staleMovieRetentionDays: 14,
    dryRun: false,
  });

  // Seed 2 full slots: one pinned (7d old, must NOT rotate), one unpinned (6d old, eligible to rotate)
  db.prepare(`INSERT INTO auto_managed_media
    (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
    VALUES('movie:7001','movie',7001,NULL,7901,NULL,'Pinned Keeper','nathan','Top pick',2.0,1,'available',?, ?, 0, 0)`)
    .run(8 * 1024 ** 3, base - 7 * 86_400_000);
  db.prepare(`INSERT INTO auto_managed_media
    (media_key,media_type,tmdb_id,tvdb_id,arr_id,season_number,title,profile_id,reason,score,pinned,state,size_bytes,requested_at,last_watched_at,evicted_at)
    VALUES('movie:7002','movie',7002,NULL,7902,NULL,'Old Unwatched Movie','nathan','Top pick',1.8,0,'available',?, ?, 0, 0)`)
    .run(8 * 1024 ** 3, base - 6 * 86_400_000);

  db.prepare("INSERT OR REPLACE INTO recommendation_jobs VALUES('job-rot','nathan','{}','done',NULL,0,1,?,?,?)").run(
    base,
    JSON.stringify({
      sections: [{
        id: 'recommended-for-you',
        title: 'Recommended',
        items: [{ id: 'tmdb-movie-7003', type: 'Movie', title: 'Fresh Top Movie', tmdbId: 7003, communityRating: 8.8, source: 'tmdb' }],
      }],
    }),
    base,
  );

  const deleted: number[] = [];
  const requested: number[] = [];
  const fakeRadarr = {
    isConfigured: () => true,
    getMovieByTmdb: async (tmdbId: number) => tmdbId === 7001 || tmdbId === 7002 ? { id: 7900 + (tmdbId - 7000), tmdbId, title: 'x', monitored: true, hasFile: true, sizeOnDisk: 8 * 1024 ** 3 } : null,
    requestMovie: async (tmdbId: number) => { requested.push(tmdbId); return { success: true, movie: { id: 7903, title: 'Fresh Top Movie', tmdbId, hasFile: false, sizeOnDisk: 0 } }; },
    deleteMovie: async (movieId: number) => { deleted.push(movieId); return true; },
  };
  const fakeSonarr = {
    isConfigured: () => false,
    getAllSeries: async () => [],
    requestSeries: async () => ({ success: false }),
    getSeriesById: async () => null,
    unmonitorAndDeleteSeasonFiles: async () => ({ success: true, deletedFiles: 0 }),
  };

  const res = await runAutoRequestCycle({
    radarr: fakeRadarr,
    sonarr: fakeSonarr,
    qbit: { isConfigured: () => false, getDownloadingTorrents: async () => [] },
    getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk,
    nowMs: base,
  });

  // Unpinned 6d-old movie rotated out, pinned movie preserved, fresher top pick requested
  assert.deepEqual(res.evicted, ['movie:7002']);
  assert.deepEqual(deleted, [7902]);
  assert.deepEqual(res.requested, ['movie:7003']);
  assert.deepEqual(requested, [7003]);
  const items = listAutoManagedMedia();
  assert.equal(items.find(i => i.mediaKey === 'movie:7001')?.state, 'available');
  assert.equal(items.find(i => i.mediaKey === 'movie:7002')?.state, 'evicted');
  assert.equal(items.find(i => i.mediaKey === 'movie:7003')?.state, 'requested');
});

test('admission reserves the next movie, counts pinned bytes, and fails closed without incomplete disk telemetry', async () => {
  const db = stateDatabase();
  db.exec('DELETE FROM auto_managed_media; DELETE FROM recommendation_jobs');
  const now = Date.now();
  const movie = { id: 'tmdb-movie-99001', type: 'Movie', title: 'New pick', tmdbId: 99001, communityRating: 9, source: 'tmdb' };
  db.prepare("INSERT INTO recommendation_jobs VALUES('guard','nathan','{}','done',NULL,0,1,?,?,?)")
    .run(now, JSON.stringify({ sections: [{ id: 'recommended-for-you', items: [movie] }] }), now);
  saveAutoRequestSettings({ enabled: true, tvBingeEnabled: false, moviePrefetchEnabled: true,
    maxMoviesPerDay: 50, maxAutoManagedMovies: 50, movieStorageBudgetGb: 40,
    maxIncompleteGb: 80, staggerMinutes: 0, dryRun: false });
  let calls = 0;
  const radarr = { isConfigured: () => true, getMovieByTmdb: async () => null,
    requestMovie: async () => { calls++; return { success: true }; }, deleteMovie: async () => true };
  const deps = { radarr, qbit: idleQbit, getDiskSpace: healthyDisk, nowMs: now };
  const missing = await runAutoRequestCycle({ ...deps, getIncompleteDiskSpace: async () => null });
  assert.match(missing.skippedReason || '', /headroom.*unavailable/);
  const physicalFull = await runAutoRequestCycle({ ...deps, getIncompleteDiskSpace: async () => ({ freeBytes: 4 * GIB, totalBytes: 188 * GIB }) });
  assert.equal(physicalFull.requested.length, 0);
  saveAutoRequestSettings({ maxIncompleteGb: 1 });
  const emptyButTooSmall = await runAutoRequestCycle({ ...deps, getIncompleteDiskSpace: incompleteDisk });
  assert.equal(emptyButTooSmall.requested.length, 0, 'zero occupancy must not bypass the cap');
  saveAutoRequestSettings({ maxIncompleteGb: 80 });
  db.prepare(`INSERT INTO auto_managed_media VALUES('movie:pinned','movie',99002,NULL,NULL,NULL,'Pinned','nathan','',0,1,'available',?,?,0,0)`)
    .run(35 * GIB, now);
  const pinned = await runAutoRequestCycle({ ...deps, getIncompleteDiskSpace: incompleteDisk });
  assert.equal(pinned.requested.length, 0, '35GB pinned + 10GB reservation exceeds 40GB');
  assert.equal(calls, 0);
});

test('manual acquisition protects previously auto-managed content from eviction',async()=>{
  saveUserRequest({id:'movie-99002',mediaType:'movie',mediaId:99002,title:'Now manual',status:'processing',requestedAt:new Date().toISOString()});
  setAutoManagedPinned('movie:pinned',false);
  let deletions=0;
  const radarr={isConfigured:()=>true,getMovieByTmdb:async()=>null,requestMovie:async()=>({success:false}),deleteMovie:async()=>{deletions++;return true;}};
  assert.equal(await evictAutoManagedItem('movie:pinned','test',{radarr}),false);
  assert.equal(deletions,0);
});

test('auto-only Radarr requests reject existing entries and strict lookups distinguish failure from absence',async()=>{
  const {RadarrClient}=await import('@/lib/radarr');
  const client=new RadarrClient('http://radarr.test','test-key');
  const original=globalThis.fetch;
  let writes=0;
  try{
    globalThis.fetch=async(_input,options)=>{
      if(options?.method && options.method!=='GET')writes++;
      return Response.json([{id:1,tmdbId:1,title:'Other'},{id:42,tmdbId:42,title:'Pre-existing',monitored:false}]);
    };
    assert.equal((await client.getMovieByTmdbStrict(42))?.id,42);
    const result=await client.requestMovie(42,1,true);
    assert.equal(result.success,false);assert.equal(writes,0);
    globalThis.fetch=async()=>new Response(null,{status:503});
    await assert.rejects(()=>client.getMovieByTmdbStrict(42),/lookup failed/);
  }finally{globalThis.fetch=original;}
});

test('reconcileAutoRequestReservations clears confirmed absences, promotes confirmed additions, and preserves ambiguous failures', async () => {
  const db = stateDatabase();
  const now = Date.now();
  db.exec('DELETE FROM auto_managed_media; DELETE FROM auto_request_reservations; DELETE FROM recommendation_jobs');
  db.prepare('INSERT INTO auto_request_reservations VALUES(?,?,?)').run('movie:88001', 10 * GIB, now - 60_000);
  db.prepare('INSERT INTO auto_request_reservations VALUES(?,?,?)').run('movie:88002', 10 * GIB, now - 60_000);
  db.prepare('INSERT INTO auto_request_reservations VALUES(?,?,?)').run('movie:88003', 10 * GIB, now - 60_000);
  saveAutoRequestSettings({ enabled: false });
  const radarr = {
    isConfigured: () => true,
    getMovieByTmdb: async () => null,
    getMovieByTmdbStrict: async (tmdbId: number) => {
      if (tmdbId === 88001) return null; // confirmed absent -> clear
      if (tmdbId === 88002) return { id: 820, tmdbId: 88002, title: 'Confirmed Movie' }; // confirmed present -> promote
      throw new Error('Radarr timeout'); // ambiguous -> keep reservation
    },
    requestMovie: async () => ({ success: false }),
    deleteMovie: async () => false,
  };
  saveAutoRequestSettings({ enabled: true, tvBingeEnabled: false, moviePrefetchEnabled: false, staggerMinutes: 0 });
  await runAutoRequestCycle({ radarr, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now });
  const left = (db.prepare('SELECT media_key FROM auto_request_reservations').all() as Array<{ media_key: string }>).map(r => r.media_key);
  assert.deepEqual(left, ['movie:88003']);
  assert.equal(listAutoManagedMedia().find(i => i.mediaKey === 'movie:88002')?.arrId, 820);
  assert.equal(listAutoManagedMedia().find(i => i.mediaKey === 'movie:88001'), undefined);
});

test('movie rotation does not evict existing movies when Radarr request fails', async () => {
  const db = stateDatabase();
  const now = Date.now();
  db.exec('DELETE FROM auto_managed_media; DELETE FROM auto_request_reservations; DELETE FROM recommendation_jobs');
  db.prepare(`INSERT INTO auto_managed_media VALUES('movie:91001','movie',91001,NULL,911,NULL,'Old Auto','nathan','',0,0,'available',?,?,0,0)`)
    .run(18 * GIB, now - 10 * 86_400_000);
  const pick = { id: 'tmdb-movie-91002', type: 'Movie', title: 'Replacement', tmdbId: 91002, communityRating: 9.0, source: 'tmdb' };
  db.prepare("INSERT INTO recommendation_jobs VALUES('rot-fail','nathan','{}','done',NULL,0,1,?,?,?)")
    .run(now, JSON.stringify({ sections: [{ id: 'recommended-for-you', items: [pick] }] }), now);
  saveAutoRequestSettings({ enabled: true, tvBingeEnabled: false, moviePrefetchEnabled: true,
    maxMoviesPerDay: 5, maxAutoManagedMovies: 1, movieStorageBudgetGb: 20, movieRotationDays: 5, staggerMinutes: 0, dryRun: false });
  let deletions = 0;
  const radarr = {
    isConfigured: () => true,
    getMovieByTmdb: async () => null,
    getMovieByTmdbStrict: async () => null,
    requestMovie: async () => ({ success: false, error: 'Radarr HTTP 500' }),
    deleteMovie: async () => { deletions++; return true; },
  };
  const res = await runAutoRequestCycle({ radarr, qbit: idleQbit, getDiskSpace: healthyDisk, getIncompleteDiskSpace: incompleteDisk, nowMs: now });
  assert.equal(deletions, 0);
  assert.equal(res.evicted.length, 0);
  assert.equal(listAutoManagedMedia().find(i => i.mediaKey === 'movie:91001')?.state, 'available');
});
