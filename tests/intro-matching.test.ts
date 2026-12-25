import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchFingerprints, FINGERPRINT_STEP } from '../src/lib/chromaprint';
import { consensusSegments } from '../src/lib/intro-fingerprints';

function sequence(length: number, initial: number) {
  let seed = initial;
  return Array.from({length}, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; });
}
test('fingerprints locate an intro after different cold opens and tolerate bit errors', () => {
  const intro = sequence(240, 11);
  const a = [...sequence(100, 4), ...intro, ...sequence(100, 5)];
  const b = [...sequence(300, 6), ...intro.map((value, i) => i % 4 === 0 ? (value ^ 2) >>> 0 : value), ...sequence(100, 7)];
  const matches = matchFingerprints(a, b);
  assert.ok(matches.length);
  assert.ok(Math.abs(matches[0].startB - matches[0].startA - 200 * FINGERPRINT_STEP) < 0.2);
  assert.ok(matches[0].lengthSec > 25);
  assert.ok(matches[0].confidence > 0.95);
});
test('unrelated audio and repeated silence do not become intro matches', () => {
  assert.deepEqual(matchFingerprints(sequence(1000, 21), sequence(1000, 33)), []);
  assert.deepEqual(matchFingerprints(Array(1000).fill(627964279), Array(1000).fill(627964279)), []);
});
test('an unusually long matching region is not silently clipped into an intro', () => {
  const a = sequence(1500, 18);
  assert.deepEqual(matchFingerprints(a, a, {maxSeconds: 30}), []);
});
test('independent episode consensus deduplicates references and rejects incompatible boundaries', () => {
  const result = consensusSegments([
    {peer:'episode-1',start:50,end:80,confidence:0.97},
    {peer:'episode-1',start:51,end:81,confidence:0.96},
    {peer:'episode-2',start:50.5,end:80.5,confidence:0.95},
    {peer:'episode-3',start:20,end:45,confidence:0.99},
  ]);
  assert.equal(result[0].peers,2);
  assert.ok(result[0].start >= 50 && result[0].start <= 51);
  assert.equal(result[1].peers,1);
});

test('short recap stings match independently of different montage audio', () => {
  const sting = sequence(44, 131);
  const a = [...sequence(10, 132), ...sting, ...sequence(400, 133)];
  const b = [...sequence(20, 134), ...sting, ...sequence(400, 135)];
  const matches = matchFingerprints(a, b, { minSeconds: 3, maxSeconds: 15 });
  assert.ok(matches.some(match => match.lengthSec >= 3 && match.lengthSec < 8 && match.confidence >= 0.9));
});
