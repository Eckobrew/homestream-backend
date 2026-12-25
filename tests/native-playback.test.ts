import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { ensureNativeMediaTables } from '../src/lib/native-media';
import { listActiveNativeStreams, stopNativeStreamSession } from '../src/lib/native-transcode';
import { stateDatabase } from '../src/state/database';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('native video serves byte ranges and mobile HLS segments across remux and transcode', { skip: !ffmpegAvailable }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-native-playback-'));
  const token = 'native-playback-test-mobile-token-at-least-32-chars';
  process.env.DATA_DIR = directory;
  process.env.HOMESTREAM_MOBILE_TOKEN = token;
  const app = createApp();
  try {
    const file = join(directory, 'sample.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=3',
      '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-f', 'lavfi', '-i', 'sine=f=660:d=3',
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:a', 'aac',
      '-c:v', 'libx264', '-g', '24', '-pix_fmt', 'yuv420p', file,
    ]);
    const source = await readFile(file);
    saveMediaEngineSettings({
      mediaEngine: 'native',
      transcodeTempDir: join(directory, 'hls'),
      artworkCacheDir: join(directory, 'artwork'),
      hlsSegmentSeconds: 1,
      libraries: [{ id: 'test-lib', name: 'Test', type: 'movie', enabled: true, paths: [directory], scanIntervalMinutes: 60, preferNfo: false, autoDownloadArtwork: false }],
    });
    ensureNativeMediaTables();
    stateDatabase().prepare(
      'INSERT INTO native_media_files (id, item_id, file_path, file_size, video_codec, audio_codec, streams_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('native-file', 'nat-movie', file, source.length, 'h264', 'aac', JSON.stringify([
      { codec_type: 'video', index: 0, profile: 'High', width: 160, height: 90 },
      { codec_type: 'audio', index: 1, tags: { title: 'Original', language: 'eng' } },
      { codec_type: 'audio', index: 2, tags: { title: 'Alternate', language: 'spa' } },
    ]), new Date().toISOString());

    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = { Authorization: `Bearer ${token}`, Connection: 'close' };
    const base = `${origin}/api/mobile/v1/`;
    const negotiate = async (query: string) => {
      const response = await fetch(`${base}playback?itemId=nat-movie&videoCodecs=h264&${query}`, { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    const delivery = await negotiate('audioCodecs=aac');
    assert.equal(delivery.transport, 'file');
    const bounded = (profiles: string[]) => encodeURIComponent(JSON.stringify([
      { codec: 'h264', width: 1280, height: 720, profiles },
    ]));
    const nativePhone = await negotiate(`audioCodecs=aac&videoCapabilities=${bounded(['high'])}`);
    assert.equal(nativePhone.transport, 'file');
    const browser = await negotiate(`receiver=browser&audioCodecs=aac&videoCapabilities=${bounded(['high'])}`);
    assert.equal(browser.transport, 'file');
    const unsupportedProfile = await negotiate(`audioCodecs=aac&videoCapabilities=${bounded(['baseline'])}`);
    assert.equal(unsupportedProfile.transport, 'HLS', 'phone profile bounds must reach the backend');
    const profileManifest = new URL(unsupportedProfile.streamUrl, origin);
    const profilePlaylist = await (await fetch(profileManifest)).text();
    const profileSegment = profilePlaylist.split('\n').find((line: string) => line.trim() && !line.startsWith('#'));
    assert.ok(profileSegment);
    const profileBytes = await (await fetch(new URL(profileSegment, profileManifest))).arrayBuffer();
    const profileFile = join(directory, 'baseline.ts');
    await writeFile(profileFile, Buffer.from(profileBytes));
    const outputProfile = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=profile', '-of', 'default=nw=1:nk=1', profileFile], { encoding: 'utf8' });
    assert.match(outputProfile, /Baseline/);

    for (const session of listActiveNativeStreams()) stopNativeStreamSession(session.id);

    assert.deepEqual(delivery.audioTracks.map((track: { title: string }) => track.title), ['Original', 'Alternate']);
    const direct = `${base}native/stream?fileId=native-file`;
    const range = { ...headers, Range: 'bytes=-32' };
    const partial = await fetch(direct, { headers: range });
    assert.equal(partial.status, 206);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), source.subarray(-32));
    const head = await fetch(direct, { method: 'HEAD', headers: range });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), '32');

    saveMediaEngineSettings({ allowDirectPlay: false, hwAccel: 'vaapi', vaapiDevice: join(directory, 'missing-render-device') });
    const capabilities = await app.inject('/api/v1/native/library?view=hardware');
    assert.ok(Array.isArray(capabilities.json().hardwareAcceleration));
    assert.ok(!capabilities.json().hardwareAcceleration.includes('vaapi'));
    const remux = await negotiate('audioCodecs=aac');
    const countAfterRemux = listActiveNativeStreams().length;
    const duplicate = await negotiate('audioCodecs=aac');
    assert.equal(duplicate.playMethod, remux.playMethod);
    assert.equal(listActiveNativeStreams().length, countAfterRemux, 'fresh access tickets must reuse the same encoder');
    assert.equal(remux.transport, 'HLS');
    const transcode = await negotiate('forceTranscode=true&audioIndex=2');
    assert.equal(transcode.transport, 'HLS');
    assert.notEqual(remux.streamUrl, transcode.streamUrl);
    assert.equal(listActiveNativeStreams().length, 2);

    for (const stream of [remux, transcode]) {
      const manifestUrl = new URL(stream.streamUrl, origin).toString();
      const manifest = await fetch(manifestUrl, { headers });
      assert.equal(manifest.status, 200);
      const playlist = await manifest.text();
      assert.match(playlist, /^#EXTM3U/);
      const segment = playlist.split('\n').find(line => line.trim() && !line.startsWith('#'));
      assert.ok(segment);
      const segmentUrl = new URL(segment, manifestUrl);
      assert.equal(segmentUrl.pathname, '/api/mobile/v1/parental-resource');
      const response = await fetch(segmentUrl);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'video/mp2t');
      const payload = Buffer.from(await response.arrayBuffer());
      assert.ok(payload.length > 188);
      assert.equal(payload[0], 0x47);
    }
    // Removed burn-in requests are rejected without starting FFmpeg; text tracks remain available.
    const captions = join(directory, 'burn.srt');
    const burnFile = join(directory, "burn's [episode], 01.mkv");
    await writeFile(captions, '1\n00:00:02,000 --> 00:00:04,000\nVISIBLE CAPTION\n');
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=5',
      '-i', captions, '-map', '0:v', '-map', '1:s', '-c:v', 'libx264', '-c:s', 'srt', burnFile,
    ]);
    stateDatabase().prepare(
      'INSERT INTO native_media_files (id, item_id, file_path, file_size, video_codec, audio_codec, streams_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('burn-file', 'nat-burn', burnFile, 0, 'h264', '', JSON.stringify([
      { codec_type: 'video', index: 0, codec_name: 'h264', width: 320, height: 180 },
      { codec_type: 'subtitle', index: 1, codec_name: 'subrip' },
      { codec_type: 'subtitle', index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } },
    ]), new Date().toISOString());
    const beforeBurnRequest = listActiveNativeStreams().length;
    for (const subtitleIndex of [1, 1000]) {
      const response = await fetch(`${base}playback?itemId=nat-burn&burnSubtitleIndex=${subtitleIndex}&startTimeTicks=20000000`, { headers });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /no longer supported/);
    }
    assert.equal(listActiveNativeStreams().length, beforeBurnRequest, 'unsupported subtitle requests cannot launch encoders');
    await writeFile(burnFile.replace('.mkv', '.en.srt'), await readFile(captions));
    const now = new Date().toISOString();
    stateDatabase().prepare('INSERT INTO native_media_items(id,type,title,library_id,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('nat-burn','Movie','Burn fixture','test-lib',now,now);
    stateDatabase().prepare('UPDATE native_media_files SET library_id=? WHERE id=?').run('test-lib','burn-file');
    // Android fallback URLs add the offset outside the protected resource URL.
    const captionList = await (await fetch(`${base}subtitles?itemId=nat-burn`, { headers })).json();
    assert.ok(captionList.subtitles.every((track: { burnIn?: boolean; index: number }) => !track.burnIn && track.index !== 2), 'bitmap-only tracks must not be offered');
    const track = captionList.subtitles.find((track: { src?: string; index?: number }) => track.src && track.index === 1);
    assert.ok(track);
    const shiftedUrl = new URL(track.src, origin);
    shiftedUrl.searchParams.set('subtitleStartTicks', '20000000');
    const shiftedVtt = await (await fetch(shiftedUrl)).text();
    assert.match(shiftedVtt, /00:00:00.000 --> 00:00:02.000/, 'protected fallback captions use the resumed timeline');
    const signedList = await (await fetch(`${base}subtitles?itemId=nat-burn&startTimeTicks=20000000`, { headers })).json();
    const signedTrack = signedList.subtitles.find((track: { index?: number }) => track.index === 1);
    const signedUrl = new URL(signedTrack.src, origin);
    signedUrl.searchParams.set('subtitleStartTicks', '30000000');
    assert.match(await (await fetch(signedUrl)).text(), /00:00:00.000 --> 00:00:02.000/, 'an offset already inside the ticket is not applied twice');
    const sessions = listActiveNativeStreams();
    assert.ok(sessions.some(session => session.videoCodec === 'copy'));
    assert.ok(sessions.some(session => session.videoCodec === 'libx264'));
  } finally {
    for (const session of listActiveNativeStreams()) stopNativeStreamSession(session.id);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
