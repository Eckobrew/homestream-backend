import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hardwareRateControlArgs, prepareHardwareEncoding } from '../src/lib/native-hardware';

test('hardware profiles use bitrate-compatible modes and preserve software command lines when disabled', async () => {
  for (const encoder of ['h264_vaapi', 'h264_qsv', 'h264_nvenc', 'h264_videotoolbox']) {
    const flags = hardwareRateControlArgs(encoder, 20);
    assert.equal(flags[flags.indexOf('-b:v') + 1], '16M');
    assert.ok(!flags.includes('CQP'));
    assert.ok(!flags.includes('-global_quality'));
  }
  const args = ['-i', 'source', '-c:v', 'libx264', '-f', 'mp4', 'pipe:1'];
  assert.deepEqual(await prepareHardwareEncoding(args, { hwAccel: 'none' } as import('../src/lib/media-settings').MediaEngineSettings), args);
});
