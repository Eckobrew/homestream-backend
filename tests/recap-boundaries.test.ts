import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseRecapBlackFrames, recapBlackRuns, recapBlackThreshold, scanRecapBlackFrames } from '../src/lib/recap-boundaries';
import { detectRecap } from '../src/lib/recap-detection';
import { closeStateDatabases, stateDatabase } from '../src/state/database';
import { saveMediaEngineSettings } from '../src/lib/media-settings';

const metadata = 'frame:0 pts:0 pts_time:0\nlavfi.blackframe.pblack=100\nframe:1 pts:1 pts_time:0.5\nlavfi.blackframe.pblack=100\n';
test('black evidence accepts only complete consecutive metadata from the filter output', () => {
  assert.deepEqual(parseRecapBlackFrames(metadata, 10).map(frame => frame.time), [10, 10.5]);
  assert.throws(() => parseRecapBlackFrames('media comment: black_start:43 black_end:46'), /Unexpected/);
  assert.throws(() => parseRecapBlackFrames(metadata.replace('frame:1', 'frame:2')), /sequence/);
  assert.throws(() => parseRecapBlackFrames(metadata.replace('pblack=100', 'pblack=101')), /sequence/);
  assert.throws(() => parseRecapBlackFrames('frame:0 pts:0 pts_time:0'), /Incomplete/);
  const frames = Array.from({ length: 10 }, (_, frame) => ({ frame, time: frame / 2, percentage: frame === 4 ? 0 : 100 }));
  assert.deepEqual(recapBlackRuns(frames), [{ start: 0, end: 2 }, { start: 2.5, end: 5 }]);
  assert.equal(recapBlackThreshold([{ frame: 0, time: 0, percentage: 30 }]), 89);
});

test('real dense video detects the start of a sustained black transition and caches complete evidence', async () => {
  const parent = path.join(process.cwd(), '../test-results');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'recap-video-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  try {
    saveMediaEngineSettings({ hwAccel: 'none' });
    const video = path.join(directory, 'recap.mkv');
    execFileSync('nice', ['-n', '15', 'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1',
      '-f', 'lavfi', '-i', 'color=white:s=64x48:r=10:d=20',
      '-f', 'lavfi', '-i', 'color=black:s=64x48:r=10:d=2.5',
      '-f', 'lavfi', '-i', 'color=white:s=64x48:r=10:d=5',
      '-filter_complex_threads', '1', '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]',
      '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', video], { timeout: 30000 });
    fs.writeFileSync(path.join(directory, 'recap.vtt'), 'WEBVTT\n\n00:01.000 --> 00:03.000\nPreviously on Will Trent.\n\n00:17.000 --> 00:19.000\nLast recap line.\n');
    const file = { id: 'synthetic', file_path: video, duration_ticks: 27.5e7, source_revision: 1, streams_json: '[]' };
    let runs = 0;
    const run = async <T>(work: (signal: AbortSignal) => Promise<T>) => { runs++; return work(new AbortController().signal); };
    const candidate = await detectRecap(file, 'fixture-v1', run);
    assert.deepEqual(candidate, { segment: { type: 'recap', startSeconds: 1, endSeconds: 20 }, confidence: 0.89, method: 'subtitle-black' });
    const before = runs;
    assert.deepEqual(await detectRecap(file, 'fixture-v1', run), candidate);
    assert.equal(runs, before);
    const frames = await scanRecapBlackFrames(file, 'fixture-v1', 0, 27.5, async () => { throw new Error('cached scan launched a tool'); });
    assert.equal(frames.length, 275);
    assert.deepEqual(recapBlackRuns(frames), [{ start: 20, end: 22.5 }]);
    await assert.rejects(scanRecapBlackFrames({ ...file, id: 'cancelled' }, 'fixture-v1', 0, 27.5,
      async () => { throw new Error('Media analysis cancelled'); }), /cancelled/);
    assert.equal(stateDatabase().prepare("SELECT 1 FROM native_recap_black_frames WHERE file_id='cancelled'").get(), undefined);
    assert.equal(await detectRecap({ ...file, id: 'known-intro', file_path: path.join(directory, 'no-sidecar.mkv') }, 'fixture-v1', run,
      { audioAnchors: [{ start: 0, end: 4 }], intros: [{ type: 'intro', startSeconds: 0, endSeconds: 15 }] }), undefined);
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
