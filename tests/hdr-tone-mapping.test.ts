import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { getNativeHdrToneMapping, gpuHdrToneMappingFilter, SOFTWARE_HDR_TONE_MAPPING } from '../src/lib/native-hardware';

test('GPU HDR tone mapping is probed through the actual encoder and falls back without changing SDR colours', async () => {
  const parent = resolve('../test-results'); mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'hdr-probe-'));
  const previous = process.env.DATA_DIR; process.env.DATA_DIR = directory;
  let probes = 0;
  try {
    const ready = await getNativeHdrToneMapping('/dev/dri/fixture', 'vaapi', async args => {
      probes++;
      assert.equal(args[args.indexOf('-c:v')+1], 'h264_vaapi');
      assert.match(args[args.indexOf('-vf')+1], /libplacebo=.*colorspace=bt709.*color_trc=bt709.*format=nv12/);
      assert.ok(args[args.indexOf('-vf')+1].endsWith(',format=nv12,hwupload'));
      assert.equal(args[args.indexOf('-frames:v')+1], '2');
    });
    assert.match(ready, /^libplacebo=/);
    assert.equal(await getNativeHdrToneMapping('/dev/dri/fixture', 'vaapi', async () => { throw new Error('Vulkan unavailable'); }), SOFTWARE_HDR_TONE_MAPPING);
    assert.equal(await getNativeHdrToneMapping('/dev/dri/fixture', 'none', async () => { probes++; }), SOFTWARE_HDR_TONE_MAPPING);
    assert.equal(probes, 1, 'software-only settings do not start a GPU probe');
    assert.match(gpuHdrToneMappingFilter('/data/shaders/tonemap.cache'), /tonemapping=hable/);
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
