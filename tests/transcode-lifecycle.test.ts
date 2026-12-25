import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TranscodeLifecycle } from '../src/lib/transcode-lifecycle';
import { onPlaybackRequestFailure, withPlaybackRequestCleanup } from '../src/lib/playback-cleanup';

test('stop cancels preparing work and rejects late jobs without crossing profiles', () => {
  const lifecycle = new TranscodeLifecycle();
  const pending = lifecycle.begin('viewer', 'owner');
  const other = lifecycle.begin('other-viewer', 'owner');
  lifecycle.stop('viewer', 'owner');
  assert.equal(pending.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  const late = lifecycle.begin('viewer', 'owner');
  assert.equal(late.signal.aborted, true);
  pending.dispose(); other.dispose(); late.dispose();
  assert.equal(lifecycle.snapshot().preparing, 0);
});

test('lifecycle retains bounded evidence and stopping jobs until cleanup completes', () => {
  const lifecycle = new TranscodeLifecycle();
  lifecycle.record({ sessionId:'job',pid:123,event:'stop-requested',reason:'viewer-stopped' });
  lifecycle.record({ sessionId:'job',pid:123,event:'process-exited',exitCode:0 });
  assert.equal(lifecycle.snapshot().stopping.length,1);
  lifecycle.record({ sessionId:'job',pid:123,event:'files-removed' });
  assert.equal(lifecycle.snapshot().stopping.length,0);
  for(let i=0;i<300;i++)lifecycle.record({sessionId:'job',event:'started'});
  assert.equal(lifecycle.snapshot().recent.length,256);
  lifecycle.snapshot().recent[0].sessionId='mutated';
  assert.equal(lifecycle.snapshot().recent[0].sessionId,'job');
});

test('request cancellation cleans resources registered after the abort', async () => {
  const controller = new AbortController(); let cleaned=0;
  await withPlaybackRequestCleanup(async()=>{
    controller.abort();
    onPlaybackRequestFailure(()=>cleaned++);
    return new Response(null);
  },controller.signal);
  assert.equal(cleaned,1);
});

test('shutdown cancels unowned preparation as well as viewer-owned jobs', () => {
  const lifecycle=new TranscodeLifecycle();
  const owned=lifecycle.begin('viewer','owner'),unowned=lifecycle.begin('viewer');
  lifecycle.cancelPreparations();
  assert.ok(owned.signal.aborted && unowned.signal.aborted);
  owned.dispose();unowned.dispose();
  assert.equal(lifecycle.snapshot().preparing,0);
});
