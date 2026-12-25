import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app';
import { getNativeSkipSegments, scanNativeLibraries } from '../src/lib/native-media';
import { stateDatabase } from '../src/state/database';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('native-only installation scans versions, serves playback extras and saves progress with native playback', {
  skip: !ffmpegAvailable || spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status !== 0,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-native-library-'));
  process.env.DATA_DIR = directory;
  process.env.TMDB_API_KEY = '';
  process.env.HOMESTREAM_SESSION_SECRET = 'native-library-test-session-secret-at-least-32';
  process.env.HOMESTREAM_MOBILE_TOKEN = 'native-library-test-mobile-token-at-least-32';
  process.env.HOMESTREAM_EXTERNAL_URL = 'http://localhost';
  const app = createApp();
  try {
    const chapters = join(directory, 'chapters.txt');
    await writeFile(chapters, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=Intro\n');
    const movies = join(directory, 'movies');
    const shows = join(directory, 'shows');
    const season = join(shows, 'Fixture Show', 'Season 01');
    await mkdir(movies);
    await mkdir(season, { recursive: true });
    const movie = join(movies, 'Fixture Film (2024).mp4');
    const alternate = join(movies, 'Fixture Film (2024) Alternate.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=24:d=3',
      '-i', chapters, '-map_chapters', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', movie,
    ]);
    await copyFile(movie, alternate);
    await writeFile(join(movies, 'movie.nfo'), '<movie><mpaa>PG</mpaa></movie>');
    await copyFile(movie, join(season, 'Fixture Show S01E02.mp4'));
    await copyFile(movie, join(season, 'Fixture Show S01E01.mp4'));
    await writeFile(alternate.replace('.mp4', '.en.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nVersion subtitle\n');

    const web = { origin: 'http://localhost', host: 'localhost' };
    const account = await app.inject({
      method: 'POST', url: '/api/v1/accounts', headers: web,
      payload: { action: 'bootstrap', username: 'viewer', password: 'fixture-password' },
    });
    assert.equal(account.statusCode, 200);
    const profile = await app.inject({
      method: 'POST', url: '/api/v1/profiles', headers: web, payload: { action: 'create', name: 'Viewer' },
    });
    assert.equal(profile.statusCode, 200);
    const profileId = profile.json().profile.id;
    const signedIn = await app.inject({
      method: 'POST', url: '/api/mobile/v1/auth/login', payload: { username: 'viewer', password: 'fixture-password' },
    });
    assert.equal(signedIn.statusCode, 200);
    const headers = { authorization: `Bearer ${signedIn.json().token}` };
    assert.equal((await app.inject({ url: '/api/mobile/v1/accounts', headers })).json().accounts[0].username, 'viewer');
    const settings = await app.inject({
      method: 'POST', url: '/api/mobile/v1/native/library', headers,
      payload: { action: 'saveSettings', settings: {
        mediaEngine: 'native', artworkCacheDir: join(directory, 'artwork'), enableMultiVersionGrouping: true,
        enableSkipIntroCredits: true, enableTrickplay: true, trickplayIntervalSeconds: 2, trickplayWidth: 160,
        libraries: [
          { id: 'movies', name: 'Movies', type: 'movie', enabled: true, paths: [movies], preferNfo: true },
          { id: 'shows', name: 'Shows', type: 'tv', enabled: true, paths: [shows] },
        ],
      } },
    });
    assert.equal(settings.statusCode, 200, settings.body);
    const scan = await scanNativeLibraries();
    assert.equal(scan.scannedFiles, 4);
    assert.deepEqual(scan.errors, []);
    const nativeLibrary = await app.inject({ url: '/api/mobile/v1/native/library', headers });
    assert.equal(nativeLibrary.statusCode, 200);
    const [item] = nativeLibrary.json().items;
    assert.equal(item.title, 'Fixture Film');
    assert.equal(item.rating, 'PG');
    assert.ok(item.videoStreamUrl.includes('/api/preview-stream'));
    assert.equal(item.versions.length, 2);
    const series = nativeLibrary.json().items.find((entry: {type: string}) => entry.type === 'Series');
    assert.ok(series);
    stateDatabase().prepare('INSERT INTO native_media_episodes(id,series_id,season_number,episode_number,name) VALUES(?,?,1,3,?)')
      .run('nat-e-metadata-only', series.id, 'Not downloaded');
    const queue = await app.inject({ url: `/api/mobile/v1/episodes?itemId=${series.id}`, headers });
    assert.equal(queue.statusCode, 200);
    const episodes = queue.json().items;
    assert.deepEqual(episodes.map((episode: {episodeNumber: number}) => episode.episodeNumber), [1, 2]);
    stateDatabase().prepare('DELETE FROM native_media_episodes WHERE id=?').run('nat-e-metadata-only');
    const watched = await app.inject({
      method: 'POST', url: '/api/mobile/v1/watched', headers, payload: { itemId: episodes[0].id, played: true },
    });
    assert.equal(watched.statusCode, 200);
    const seriesDetail = await app.inject({ url: `/api/mobile/v1/media/${series.id}`, headers });
    assert.equal(seriesDetail.json().item.playableEpisodeId, episodes[1].id);
    // Android sends compact episode metadata in telemetry before reporting
    // progress. Both requests must agree on the episode's series identity.
    const episodeSession = 'episode-progress-regression';
    const telemetry = await app.inject({
      method: 'POST', url: `/api/mobile/v1/recommendations?userId=${profileId}`, headers,
      payload: { action: 'events', events: [{
        event: 'play', sessionId: episodeSession, playableId: episodes[1].id,
        item: { id: episodes[1].id, type: 'Episode', title: episodes[1].title, genres: [] },
      }] },
    });
    assert.equal(telemetry.statusCode, 200, telemetry.body);
    const episodeProgress = () => app.inject({
      method: 'POST', url: `/api/mobile/v1/progress?userId=${profileId}`, headers,
      payload: { itemId: episodes[1].id, sessionId: episodeSession, positionTicks: 0, isStarted: true },
    });
    assert.equal((await episodeProgress()).statusCode, 200);
    // Sessions already created by 1.1.6 contain the bare episode key.
    stateDatabase().prepare('UPDATE recommendation_playback_sessions SET content_key=? WHERE session_id=?')
      .run(episodes[1].id, episodeSession);
    assert.equal((await episodeProgress()).statusCode, 200);
    const file = stateDatabase().prepare('SELECT id FROM native_media_files WHERE file_path = ?').get(alternate)!;
    const versionId = String(file.id);

    const config = (await app.inject('/api/v1/config')).json();
    assert.equal(config.mediaEngine, 'native');
    assert.equal('jellyfinUrl' in config, false);
    assert.equal(config.isSetupNeeded, false);
    assert.equal((await app.inject('/api/v1/library/movies')).json().items[0].id, item.id);
    assert.equal((await app.inject('/api/v1/search?q=Fixture')).json().results[0].id, item.id);
    const generated = await app.inject({
      method: 'POST', url: '/api/mobile/v1/native/library', headers,
      payload: { action: 'generateTrickplay', fileId: versionId },
    });
    assert.equal(generated.statusCode, 200, generated.body);

    const playback = await app.inject({ url: `/api/mobile/v1/playback?itemId=${item.id}&versionId=${versionId}`, headers });
    assert.equal(playback.statusCode, 200);
    const delivery = playback.json();
    // Legacy Android Cast senders omit receiver=cast. Their receiver still
    // needs a usable ticket URL with no sender Authorization header.
    const protectedVideo = new URL(delivery.streamUrl,'http://localhost');
    assert.equal(protectedVideo.pathname,'/api/mobile/v1/parental-resource');
    const videoUrl = protectedVideo.pathname + protectedVideo.search;
    const receiverVideo = await app.inject({url:videoUrl,headers:{range:'bytes=0-15'}});
    assert.equal(receiverVideo.statusCode,206,receiverVideo.body);
    assert.equal(receiverVideo.rawPayload.length,16);
    const receiverHead = await app.inject({method:'HEAD',url:videoUrl});
    assert.equal(receiverHead.statusCode,200);
    assert.equal(receiverHead.rawPayload.length,0);
    assert.equal(delivery.skipSegments[0].type, 'intro');
    const selectedFile = stateDatabase().prepare('SELECT * FROM native_media_files WHERE id=?').get(versionId)!;
    stateDatabase().prepare('INSERT INTO native_auto_skip_segments VALUES(?,?,?,?,?,?)')
      .run(versionId, Number(selectedFile.source_revision), Number(selectedFile.file_size), Number(selectedFile.file_mtime_ms),
        JSON.stringify([{type:'intro',startSeconds:0.5,endSeconds:1},{type:'credits',startSeconds:2,endSeconds:3}]), 'fixture');
    assert.deepEqual(getNativeSkipSegments(versionId).map(segment => [segment.type,segment.startSeconds]), [['intro',0],['credits',2]]);
    const withAutomatic = (await app.inject({url:`/api/mobile/v1/playback?itemId=${item.id}&versionId=${versionId}`,headers})).json();
    assert.ok(withAutomatic.skipSegments.some((segment: {type: string}) => segment.type === 'credits'));
    stateDatabase().prepare("UPDATE native_media_files SET manual_skip_json='[]' WHERE id=?").run(versionId);
    assert.deepEqual(getNativeSkipSegments(versionId), []);
    stateDatabase().prepare('UPDATE native_media_files SET manual_skip_json=NULL,source_revision=source_revision+1 WHERE id=?').run(versionId);
    assert.deepEqual(getNativeSkipSegments(versionId).map(segment => segment.type), ['intro']);
    stateDatabase().prepare('UPDATE native_media_files SET source_revision=source_revision-1 WHERE id=?').run(versionId);
    stateDatabase().prepare('DELETE FROM native_auto_skip_segments WHERE file_id=?').run(versionId);
    const invalidImport = await app.inject({method:'POST',url:'/api/mobile/v1/native/library',headers,
      payload:{action:'importSkipSegments',items:[{fileId:versionId,segments:[{type:'intro',startSeconds:0,endSeconds:1}]},{fileId:'missing-file',segments:[]}]}});
    assert.equal(invalidImport.statusCode,400);
    assert.equal(stateDatabase().prepare('SELECT manual_skip_json FROM native_media_files WHERE id=?').get(versionId)?.manual_skip_json,null);
    const validImport = await app.inject({method:'POST',url:'/api/mobile/v1/native/library',headers,
      payload:{action:'importSkipSegments',items:[{fileId:versionId,segments:[{type:'intro',startSeconds:0,endSeconds:1},{type:'credits',startSeconds:2,endSeconds:3}]}]}});
    assert.equal(validImport.statusCode,200,validImport.body);
    assert.equal(validImport.json().imported,1);
    assert.deepEqual(getNativeSkipSegments(versionId).map(segment=>segment.type),['intro','credits']);
    stateDatabase().prepare('UPDATE native_media_files SET manual_skip_json=NULL WHERE id=?').run(versionId);
    assert.equal(delivery.subtitles.length, 1);
    const subtitles = await app.inject({ url: `/api/mobile/v1/subtitles?itemId=${item.id}&versionId=${versionId}`, headers });
    assert.equal(subtitles.json().subtitles.length, 1);
    const protectedSubtitle = new URL(subtitles.json().subtitles[0].src, 'http://localhost');
    assert.equal(protectedSubtitle.pathname, '/api/mobile/v1/parental-resource');
    const protectedUrl = protectedSubtitle.pathname + protectedSubtitle.search;
    // Fetch the actual URL returned to the player, without a second login.
    const protectedCaptions = await app.inject({ url: protectedUrl });
    assert.equal(protectedCaptions.statusCode, 200, protectedCaptions.body);
    assert.match(protectedCaptions.body, /Version subtitle/);
    const protectedHead = await app.inject({ method: 'HEAD', url: protectedUrl });
    assert.equal(protectedHead.statusCode, 200);
    assert.equal(protectedHead.body, '');
    assert.match(String(protectedHead.headers['content-type']), /text\/vtt/);
    // A cold subtitle conversion must deliver cues even after the old 1.5s deadline.
    const slowBin = join(directory, 'slow-bin');
    await mkdir(slowBin);
    const realFfmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    await writeFile(join(slowBin, 'ffmpeg'), `#!/bin/sh\nprintf x >> "${directory}/subtitle-extractions"\nsleep 2\nexec "${realFfmpeg}" "$@"\n`, { mode: 0o755 });
    const sidecar = 'cast.en.srt';
    await writeFile(join(movies, sidecar), '1\n00:00:00,000 --> 00:00:02,000\nChromecast subtitle\n');
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${slowBin}:${originalPath}`;
      const request = { url: `/api/mobile/v1/native/stream?subtitle=${versionId}&sidecar=${sidecar}`,
        headers: { ...headers, origin: 'https://receiver.example' } };
      const [captions, concurrent] = await Promise.all([app.inject(request), app.inject(request)]);
      assert.equal(concurrent.body, captions.body);
      assert.equal(await readFile(join(directory, 'subtitle-extractions'), 'utf8'), 'x', 'concurrent subtitle requests share one extraction');
      assert.equal(captions.statusCode, 200, captions.body);
      assert.match(captions.body, /^WEBVTT/);
      assert.match(captions.body, /Chromecast subtitle/);
      assert.equal(captions.headers['access-control-allow-origin'], '*');
      const resumed = await app.inject({ ...request, url: `${request.url}&subtitleStartTicks=10000000` });
      assert.equal(resumed.statusCode, 200);
      assert.match(resumed.body, /00:00:00.000 --> 00:00:01.000/);

      const cacheDirectory = join(directory, 'artwork', 'subtitles');
      const cachedName = (await readdir(cacheDirectory)).find(name => name.startsWith(versionId) && name.endsWith(`${sidecar}.vtt`));
      assert.ok(cachedName);
      await writeFile(join(cacheDirectory, cachedName), '');
      const repaired = await app.inject(request);
      assert.equal(repaired.statusCode, 200);
      assert.match(repaired.body, /Chromecast subtitle/);
      assert.equal(await readFile(join(directory, 'subtitle-extractions'), 'utf8'), 'xx', 'invalid old cache entries must be extracted again');

    } finally {
      process.env.PATH = originalPath;
    }

    const trickplay = await app.inject(delivery.trickplayUrl);
    assert.match(trickplay.body, /00:00:02\.000 --> 00:00:03\.000/);
    const cueLine = trickplay.body.split(/\r?\n/).find(line => line.includes('#xywh='));
    assert.ok(cueLine, 'Expected a Trickplay cue line');
    const rawCueAsset = cueLine!.split('#')[0].trim();
    const cueAssetUrl = rawCueAsset.startsWith('/api/native/') ? rawCueAsset.replace('/api/native/', '/api/mobile/v1/native/') : rawCueAsset;
    const sprite = await app.inject({ url: cueAssetUrl, headers });
    assert.equal(sprite.headers['content-type'], 'image/jpeg');
    assert.ok(sprite.rawPayload.length > 0);
    let preview = await app.inject(item.videoStreamUrl);
    for (let attempt = 0; preview.statusCode === 204 && attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      preview = await app.inject(item.videoStreamUrl);
    }
    assert.equal(preview.statusCode, 200);
    assert.ok(preview.rawPayload.includes(Buffer.from('ftyp')));

    const positionTicks = 12_000_000;
    assert.equal((await app.inject({
      method: 'POST', url: '/api/mobile/v1/progress', headers, payload: { itemId: item.id, positionTicks },
    })).statusCode, 200);
    const history = (await app.inject({ url: '/api/mobile/v1/continue-watching', headers })).json();
    assert.equal(history.items[0].playbackPositionTicks, positionTicks);
    assert.equal((await app.inject(`/api/v1/native/library?view=stats&profileId=${profileId}`)).json().stats.inProgressCount, 1);

    // Finished playback must leave Continue Watching even when recommendation
    // telemetry has too little measured watch time to mark it completed.
    const movieDuration = Number(stateDatabase().prepare('SELECT duration_ticks FROM native_media_files WHERE item_id=? LIMIT 1').get(item.id)?.duration_ticks);
    assert.ok(movieDuration > 0);
    for (const fraction of [0.96, 1]) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/mobile/v1/progress', headers,
        payload: { itemId: item.id, positionTicks: Math.floor(movieDuration * fraction), isStopped: true },
      })).statusCode, 200);
      const finished = (await app.inject({ url: '/api/mobile/v1/continue-watching', headers })).json();
      assert.ok(!finished.items.some((entry: {id: string}) => entry.id === item.id));
    }
    // Starting an intentional rewatch restores resume without another profile
    // inheriting this viewer's progress.
    await app.inject({ method: 'POST', url: '/api/mobile/v1/progress', headers, payload: { itemId: item.id, positionTicks } });
    assert.ok((await app.inject({ url: '/api/mobile/v1/continue-watching', headers })).json().items.some((entry: {id: string}) => entry.id === item.id));

    const pairing = await app.inject({
      method: 'POST', url: '/api/mobile/v1/auth/pair', payload: { deviceId: 'fixture-android' },
    });
    assert.equal(pairing.statusCode, 200);
    const pairedHeaders = { authorization: `Bearer ${pairing.json().token}` };
    assert.equal((await app.inject({ url: '/api/mobile/v1/profiles/users', headers: pairedHeaders })).json().mediaEngine, 'native');
    const year = new Date().getUTCFullYear() - 8;
    const child = await app.inject({
      method: 'POST', url: '/api/mobile/v1/profiles', headers: pairedHeaders,
      payload: { action: 'create', mode: 'native', name: 'Child', avatarId: 'fox', isKids: true, kidsDateOfBirth: `${year}-01-01`, parentPin: '2468' },
    });
    assert.equal(child.statusCode, 200, child.body);
    assert.equal(child.json().profile.kidsRating, 'PG');
    const selection = await app.inject({
      method: 'POST', url: '/api/mobile/v1/profiles/select', headers: pairedHeaders,
      payload: { profileId: child.json().profile.id },
    });
    assert.equal(selection.statusCode, 200);
    assert.equal((await app.inject({ url: `/api/mobile/v1/playback?itemId=${item.id}`, headers: pairedHeaders })).statusCode, 200);
    assert.equal((await app.inject({ url: `/api/mobile/v1/playback?itemId=${episodes[0].id}`, headers: pairedHeaders })).statusCode, 403);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
