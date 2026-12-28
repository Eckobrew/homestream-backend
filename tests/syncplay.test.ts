import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSyncPlayRoom, getSyncPlayRoom, joinSyncPlayRoom, updateSyncPlayRoom } from '../src/lib/syncplay';

test('SyncPlay reads advance the shared position and pause holds the current position', (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const room = createSyncPlayRoom({
    hostProfileId: 'host', hostName: 'Host', itemId: 'movie', title: 'Movie',
    positionTicks: 50_000_000, isPaused: false,
  });
  now += 500;
  assert.equal(joinSyncPlayRoom(room.code, 'guest', 'Guest')?.positionTicks, 55_000_000);
  assert.equal(getSyncPlayRoom(room.code)?.positionTicks, 55_000_000);
  now += 500;
  assert.equal(getSyncPlayRoom(room.code)?.positionTicks, 60_000_000);

  assert.equal(updateSyncPlayRoom(room.code, 'host', { isPaused: true })?.positionTicks, 60_000_000);
  now += 1_000;
  assert.equal(getSyncPlayRoom(room.code)?.positionTicks, 60_000_000);

  updateSyncPlayRoom(room.code, 'host', { isPaused: false, playbackRate: 1.5, positionTicks: 0 });
  now += 1_000;
  assert.equal(getSyncPlayRoom(room.code)?.positionTicks, 15_000_000);
});

test('SyncPlay caps rooms at 200 (evicting oldest) and participants per room at 32', () => {
  const first = createSyncPlayRoom({ hostProfileId: 'h0', hostName: 'H0', itemId: 'm0', title: 'M0' });
  for (let i = 1; i <= 200; i++) {
    createSyncPlayRoom({ hostProfileId: `h${i}`, hostName: `H${i}`, itemId: `m${i}`, title: `M${i}` });
  }
  assert.equal(getSyncPlayRoom(first.code), null);

  const crowded = createSyncPlayRoom({ hostProfileId: 'host-cap', hostName: 'Host', itemId: 'mc', title: 'MC' });
  for (let i = 1; i <= 40; i++) {
    joinSyncPlayRoom(crowded.code, `guest-${i}`, `Guest ${i}`);
  }
  const latest = getSyncPlayRoom(crowded.code);
  assert.ok(latest);
  assert.equal(latest.participants.length, 32);
});
