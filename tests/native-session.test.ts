import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureNativeMediaTables } from '../src/lib/native-media';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { closeStateDatabases, stateDatabase } from '../src/state/database';
import { stopNativeStreamSession, reapIdleNativeStreams, getNativeTranscodeLifecycle, activateNativeTranscodeSession, getNativeTranscodeSession, listActiveNativeStreams, resolveNativeFileByItemOrFileId, shutdownNativeStreams, startNativeHlsTranscode, updateNativePlaybackSession } from '../src/lib/native-transcode';
import { withPlaybackRequestCleanup } from '../src/lib/playback-cleanup';
import { withParentalProfile } from '../src/lib/parental-runtime';
import { HttpRequest } from '../src/http';
import { POST as playbackProgress } from '../src/services/playback/progress/handler';
import type { UserProfile } from '../src/types';
import { videoEncodeMetrics } from '../src/media/encode-capacity';

test('playback ownership isolates viewers, retires consumed replacements, and stops children on shutdown', {
  skip: spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-sessions-'));
  process.env.DATA_DIR = directory;
  try {
    saveMediaEngineSettings({ hwAccel: 'none', transcodeTempDir: join(directory, 'hls'), maxConcurrentTranscodes: 8,
      libraries: [{ id: 'lib', name: 'Fixture', type: 'movie', enabled: true, paths: [directory], scanIntervalMinutes: 60, preferNfo: false, autoDownloadArtwork: false }] });
    ensureNativeMediaTables();
    const path = join(directory, 'fixture.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:r=24:d=20', '-c:v', 'libx264', '-threads', '1', path]);
    stateDatabase().prepare('INSERT INTO native_media_files (id,item_id,file_path,video_codec,streams_json,updated_at) VALUES (?,?,?,?,?,?)')
      .run('fixture', 'nat-fixture', path, 'h264', '[]', new Date().toISOString());
    const file = resolveNativeFileByItemOrFileId('fixture')!;
    assert.ok(file);
    const options = { file, title: 'Fixture', profileId: 'viewer', copyVideo: true };
    const first = await startNativeHlsTranscode({ ...options, playbackSessionId: 'player-a' });
    assert.equal(await startNativeHlsTranscode({ ...options, playbackSessionId: 'player-a' }), first);
    const other = await startNativeHlsTranscode({ ...options, playbackSessionId: 'player-b' });
    assert.notEqual(first.id, other.id);
    let failed: Awaited<ReturnType<typeof startNativeHlsTranscode>> | undefined;
    await assert.rejects(withPlaybackRequestCleanup(async () => {
      failed = await startNativeHlsTranscode({ ...options, copyVideo: false, playbackSessionId: 'failed-database-request' });
      // Ticket/profile processing can fail after the encoder has been reserved.
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    }), /database is locked/);
    assert.ok(failed);
    assert.equal(getNativeTranscodeSession(failed.id), null);
    await new Promise<void>(resolve => {
      if (failed!.process!.exitCode !== null || failed!.process!.signalCode !== null) resolve();
      else failed!.process!.once('close', () => resolve());
    });
    assert.equal(videoEncodeMetrics().active, 0, 'failed request must release its encoder slot');
    assert.ok(getNativeTranscodeSession(other.id), 'failed setup must preserve other viewers');
    await withPlaybackRequestCleanup(async () => {
      assert.equal(await startNativeHlsTranscode({ ...options, playbackSessionId: 'player-b' }), other);
      return new Response(null, { status: 500 });
    });
    assert.ok(getNativeTranscodeSession(other.id), 'failed response must not retire a reused stream');
    let abandoned: typeof other | undefined;
    await withPlaybackRequestCleanup(async () => {
      abandoned = await startNativeHlsTranscode({ ...options, playbackSessionId: 'abandoned' });
      return new Response(null, { status: 503 });
    });
    assert.equal(getNativeTranscodeSession(abandoned!.id), null, 'handled failures also clean up');
    const neverConsumed = await startNativeHlsTranscode({ ...options, playbackSessionId: 'never-consumed' });
    neverConsumed.startedAt = new Date(Date.now() - 61_000).toISOString();
    updateNativePlaybackSession('never-consumed', 'viewer');
    // Simulate a database failure while the reaper is running. No DB access is allowed here.
    const db = stateDatabase();
    const prepare = db.prepare;
    db.prepare = () => { throw new Error('database unavailable'); };
    try {
      assert.ok(listActiveNativeStreams().some(session => session.id === neverConsumed.id), 'monitoring reads cannot reap a job');
      reapIdleNativeStreams();
    } finally { db.prepare = prepare; }
    assert.equal(getNativeTranscodeSession(neverConsumed.id), null, 'heartbeats cannot retain an unconsumed stream');
    assert.ok(getNativeTranscodeSession(other.id));
    const replacement = await startNativeHlsTranscode({ ...options, playbackSessionId: 'player-a', startSeconds: 5 });
    assert.ok(getNativeTranscodeSession(first.id), 'negotiation alone must not interrupt existing playback');
    activateNativeTranscodeSession(replacement);
    assert.equal(getNativeTranscodeSession(first.id), null);
    assert.ok(getNativeTranscodeSession(other.id), 'another viewer must remain intact');
    // A late request on an older object cannot retire a newer stream.
    activateNativeTranscodeSession(first);
    assert.ok(getNativeTranscodeSession(replacement.id));
    updateNativePlaybackSession('player-a', 'wrong-profile', true);
    assert.ok(getNativeTranscodeSession(replacement.id));
    updateNativePlaybackSession('player-a', 'viewer', true);
    assert.equal(getNativeTranscodeSession(replacement.id), null);
    assert.ok(getNativeTranscodeSession(other.id));
    await assert.rejects(startNativeHlsTranscode({ ...options, playbackSessionId: 'player-a' }), /stopped/);
    updateNativePlaybackSession('stopped-before-registration', 'viewer', true);
    await assert.rejects(startNativeHlsTranscode({ ...options, playbackSessionId: 'stopped-before-registration' }), /stopped/);
    assert.ok(getNativeTranscodeSession(other.id), 'late-job rejection preserves another viewer');
    const pending = startNativeHlsTranscode({ ...options, playbackSessionId: 'stop-during-probe', startSeconds: 7 });
    updateNativePlaybackSession('stop-during-probe', 'viewer', true);
    await assert.rejects(pending, /stopped/);
    assert.equal(getNativeTranscodeLifecycle().preparing, 0);
    assert.ok(getNativeTranscodeSession(other.id));

    const databaseStop = await startNativeHlsTranscode({ ...options, playbackSessionId: 'stop-with-database-failure' });
    const zeroStop = await startNativeHlsTranscode({ ...options, playbackSessionId: 'zero-stop-with-database-failure' });
    const originalPrepare = db.prepare;
    db.prepare = () => { throw new Error('database unavailable during progress save'); };
    try {
      const profile = { id: 'viewer', historyUserId: 'viewer', name: 'Viewer' } as UserProfile;
      const response = await withParentalProfile(profile, () => playbackProgress(new HttpRequest('http://localhost/api/playback/progress', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ itemId:'nat-fixture',userId:'viewer',positionTicks:10000000,isStopped:true,playbackSessionId:'stop-with-database-failure' }),
      })));
      assert.equal(response.status,500,'progress persistence can fail independently');
      assert.equal(getNativeTranscodeSession(databaseStop.id),null,'authenticated stop must precede database work');
      const zeroResponse = await withParentalProfile(profile, () => playbackProgress(new HttpRequest('http://localhost/api/playback/progress', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({itemId:'nat-fixture',userId:'viewer',positionTicks:0,isStopped:true,playbackSessionId:'zero-stop-with-database-failure'}),
      })));
      assert.equal(zeroResponse.status,200,'a pre-playback stop must not need or overwrite a bookmark');
      assert.equal(getNativeTranscodeSession(zeroStop.id),null);

    } finally { db.prepare = originalPrepare; }
    assert.ok(getNativeTranscodeSession(other.id), 'database failure must not stop another viewer');
    saveMediaEngineSettings({ maxConcurrentTranscodes: 1 });
    const encoding = await startNativeHlsTranscode({ ...options, copyVideo: false, playbackSessionId: 'single-slot-player' });
    const newEncoding = await startNativeHlsTranscode({ ...options, copyVideo: false, playbackSessionId: 'single-slot-player', startSeconds: 5 });
    assert.ok(newEncoding.process, 'a one-slot installation can replace its own encoder');
    assert.equal(getNativeTranscodeSession(encoding.id), null);
    assert.ok(getNativeTranscodeSession(other.id), 'capacity handoff must preserve the other viewer');
    const children = [first.process!, replacement.process!, other.process!, encoding.process!, newEncoding.process!];
    await shutdownNativeStreams();
    const lifecycle = getNativeTranscodeLifecycle();
    assert.equal(lifecycle.stopping.length, 0);
    const events = lifecycle.recent.filter(event => event.sessionId === replacement.id);
    assert.ok(events.some(event => event.event === 'stop-requested' && event.reason === 'viewer-stopped'));
    assert.ok(events.some(event => event.event === 'process-exited'));
    assert.equal(events.at(-1)?.event, 'files-removed');
    assert.equal(getNativeTranscodeSession(other.id), null);
    for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null);
    // A registered job stays visible as stopping until a stubborn child really exits.
    const bin = join(directory, 'bin'), marker = join(directory, 'child-ready');
    const fs = await import('node:fs');
    fs.mkdirSync(bin);
    fs.writeFileSync(join(bin,'ffmpeg'), `#!${process.execPath}\nprocess.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready');setInterval(()=>{},1000);\n`, {mode:0o755});
    const originalPath = process.env.PATH;
    let stubborn: typeof other | undefined;
    try {
      process.env.PATH = bin + ':' + originalPath;
      stubborn = await startNativeHlsTranscode({ ...options, copyVideo:false, playbackSessionId:'stubborn-child' });
      const deadline = Date.now()+5000;
      while (!fs.existsSync(marker) && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20));
      assert.ok(fs.existsSync(marker));
      const closed = new Promise<void>(resolve=>stubborn!.process!.once('close',()=>resolve()));
      stopNativeStreamSession(stubborn.id);
      assert.ok(getNativeTranscodeLifecycle().stopping.some(event=>event.sessionId===stubborn!.id));
      await closed;
      assert.equal(stubborn.process!.signalCode,'SIGKILL');
      const stoppedEvents=getNativeTranscodeLifecycle().recent.filter(event=>event.sessionId===stubborn!.id);
      assert.ok(stoppedEvents.some(event=>event.event==='force-kill'));
      assert.equal(stoppedEvents.at(-1)?.event,'files-removed');
      assert.equal(getNativeTranscodeLifecycle().stopping.length,0);
      assert.equal(videoEncodeMetrics().active,0);
    } finally {
      process.env.PATH=originalPath;
      if(stubborn?.process?.exitCode===null && stubborn.process.signalCode===null)stubborn.process.kill('SIGKILL');
    }

  } finally {
    await shutdownNativeStreams();
    closeStateDatabases();
    await rm(directory, { recursive: true, force: true });
  }
});
