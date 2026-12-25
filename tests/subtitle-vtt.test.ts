import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offsetSubtitleVtt } from '../src/lib/subtitle-vtt';

test('resumed HLS captions drop elapsed cues, clip overlapping cues, and retain layout and markup', () => {
  const source = 'WEBVTT\n\nSTYLE\n::cue { color: white; }\n\nelapsed\n00:00:01.000 --> 00:00:03.000\nGone\n\noverlap\n00:00:04.000 --> 00:00:06.000 align:start\n<i>Overlapping</i>\n\nnext\n00:07.000 --> 00:08.250\nNext\n';
  const shifted = offsetSubtitleVtt(source, 5);
  assert.doesNotMatch(shifted, /Gone/);
  assert.match(shifted, /00:00:00.000 --> 00:00:01.000 align:start\n<i>Overlapping<\/i>/);
  assert.match(shifted, /00:00:02.000 --> 00:00:03.250\nNext/);
  assert.match(shifted, /STYLE\n::cue/);
  assert.equal(offsetSubtitleVtt(source, 0), source);
  assert.equal(offsetSubtitleVtt(source, NaN), source);
});
