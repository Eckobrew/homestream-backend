import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { closeStateDatabases } from '../src/state/database';
import { startNativeHlsTranscode, shutdownNativeStreams, listActiveNativeStreams, getNativeTranscodeLifecycle, updateNativePlaybackSession } from '../src/lib/native-transcode';
import { probeCopySeekOrigin } from '../src/lib/copy-seek-origin';
import type { NativeMediaFileRow } from '../src/lib/native-media';

function fixture() {
  const parent = path.join(process.cwd(), '../test-results'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'transcode-races-'));
  const previousData = process.env.DATA_DIR, previousPath = process.env.PATH;
  process.env.DATA_DIR = directory;
  const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
  const executable = (name: string, code: string) => fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  executable('ffmpeg', 'setInterval(()=>{},1000);');
  process.env.PATH = `${bin}:${previousPath}`;
  saveMediaEngineSettings({ hwAccel: 'none', hdrToneMapping: false, maxConcurrentTranscodes: 8, transcodeTempDir: path.join(directory, 'hls') });
  const file = { id: 'fixture', item_id: 'fixture', file_path: path.join(directory, 'fixture.mkv'), video_codec: 'h264', streams_json: '[]', has_hdr: 0 } as NativeMediaFileRow;
  fs.writeFileSync(file.file_path, 'fixture');
  return { directory, executable, options: { file, title: 'Fixture', profileId: 'viewer', copyVideo: true, startSeconds: 5 },
    async close() {
      await shutdownNativeStreams(); closeStateDatabases();
      if (previousData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousData;
      if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Test deadline exceeded')), ms); })]); }
  finally { clearTimeout(timer); }
}

test('identical concurrent copied seeks reuse one job and preserve other viewers', async () => {
  const f = fixture();
  try {
    f.executable('ffprobe', 'setTimeout(()=>console.log(JSON.stringify({packets:[{pts_time:"5",flags:"K"}]})),150);');
    const [first, second, other] = await Promise.all([
      startNativeHlsTranscode({ ...f.options, playbackSessionId: 'same-player' }),
      startNativeHlsTranscode({ ...f.options, playbackSessionId: 'same-player' }),
      startNativeHlsTranscode({ ...f.options, playbackSessionId: 'other-player' }),
    ]);
    assert.equal(first, second);
    assert.notEqual(first.id, other.id);
    assert.equal(listActiveNativeStreams().length, 2);
    assert.equal(fs.readdirSync(path.join(f.directory, 'hls')).length, 2, 'unused preparation output is removed');
    assert.equal(getNativeTranscodeLifecycle().preparing, 0);
  } finally { await f.close(); }
});

test('stop escalates a stubborn seek probe and preserves another active viewer', async () => {
  const f = fixture();
  try {
    const other = await startNativeHlsTranscode({ ...f.options, startSeconds: 0, playbackSessionId: 'unaffected-player' });
    const marker = path.join(f.directory, 'probe-pid');
    f.executable('ffprobe', `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`);
    const pending = startNativeHlsTranscode({ ...f.options, playbackSessionId: 'stubborn-probe' });
    const rejected = assert.rejects(deadline(pending, 4500), /stopped/);
    await deadline((async () => { while (!fs.existsSync(marker)) await delay(20); })(), 2000);
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    updateNativePlaybackSession('stubborn-probe', 'viewer', true);
    await rejected;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(getNativeTranscodeLifecycle().preparing, 0);
    assert.deepEqual(listActiveNativeStreams().map(s => s.id), [other.id]);
  } finally { await f.close(); }
});

test('probe timeout forcibly exits a child that ignores SIGTERM', async () => {
  const f = fixture();
  let child: ChildProcess | undefined;
  try {
    f.executable('ffprobe', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);");
    assert.equal(await deadline(probeCopySeekOrigin(f.options.file.file_path, 5, proc => { child = proc; }), 6500), undefined);
    assert.equal(child?.signalCode, 'SIGKILL');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await f.close();
  }
});

test('a source-specific GPU tone-mapping failure retries CPU tone mapping without abandoning hardware encoding', async () => {
  const f = fixture();
  try {
    saveMediaEngineSettings({ hwAccel: 'vaapi', hdrToneMapping: true });
    f.executable('ffmpeg', `
      const fs=require('node:fs'),path=require('node:path'),args=process.argv.slice(2);
      if(args.includes('-frames:v'))process.exit(0);
      if(args[args.indexOf('-vf')+1]?.includes('libplacebo='))process.exit(1);
      const output=args.at(-1);fs.writeFileSync(output,'#EXTM3U\\n#EXTINF:4,\\nseg_00000.ts\\n');
      fs.writeFileSync(path.join(path.dirname(output),'seg_00000.ts'),'fixture');setInterval(()=>{},1000);
    `);
    const session = await startNativeHlsTranscode({ ...f.options, file:{...f.options.file,has_hdr:1}, playbackSessionId:'gpu-source-fallback' });
    await deadline((async () => { while (!fs.existsSync(path.join(session.dir,'master.m3u8'))) await delay(20); })(), 4000);
    assert.equal(session.startupFailed, undefined);
    assert.equal(session.videoCodec, 'h264_vaapi');
    assert.equal(session.toneMapping, 'cpu');
  } finally { await f.close(); }
});
