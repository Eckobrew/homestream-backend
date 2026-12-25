import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanupOrphanedTranscodes } from '../src/lib/transcode-processes';

test('startup reaps only orphaned HomeStream HLS writers, preserving owned and unrelated encoders', {
  skip: process.platform !== 'linux' || spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-orphans-'));
  const root = join(directory, 'managed');
  const orphanOutput = join(root, 'aaaaaaaaaaaaaaaa', 'master.m3u8');
  const otherOutput = join(directory, 'unrelated', 'bbbbbbbbbbbbbbbb', 'master.m3u8');
  const ownedOutput = join(root, 'cccccccccccccccc', 'master.m3u8');
  for (const output of [orphanOutput, otherOutput, ownedOutput]) await mkdir(join(output, '..'), { recursive: true });
  const args = (output: string) => ['-nostdin', '-v', 'error', '-re', '-f', 'lavfi', '-i', 'color=s=64x64:r=1:d=60', '-c:v', 'libx264', '-f', 'hls', output];
  const detached = (output: string) => Number(execFileSync(process.execPath, ['-e',
    'const p=require("node:child_process").spawn("ffmpeg",JSON.parse(process.argv[1]),{detached:true,stdio:"ignore"});console.log(p.pid);p.unref();', JSON.stringify(args(output))], { encoding: 'utf8' }).trim());
  const orphan = detached(orphanOutput);
  const unrelated = detached(otherOutput);
  const owned = spawn('ffmpeg', args(ownedOutput), { stdio: 'ignore' });
  const ownedClosed = new Promise<void>(resolve => owned.once('close', () => resolve()));
  const running = (pid: number) => {
    try { return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z'); } catch { return false; }
  };
  try {
    const fields = fs.readFileSync(`/proc/${orphan}/stat`, 'utf8').split(') ')[1].split(' ');
    assert.equal(Number(fields[1]), 1, 'fixture must be orphaned');
    assert.equal(await cleanupOrphanedTranscodes(root), 1);
    assert.equal(running(orphan), false);
    assert.ok(running(unrelated), 'unrelated service must not be interrupted');
    assert.ok(running(owned.pid!), 'a running backend child must not be interrupted');
  } finally {
    for (const pid of [orphan, unrelated]) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    owned.kill('SIGKILL');
    await ownedClosed;
    await rm(directory, { recursive: true, force: true });
  }
});
