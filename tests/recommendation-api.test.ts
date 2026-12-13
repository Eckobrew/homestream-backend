import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { closeStateDatabases, writeState } from '@/state/database';

test('recommendation API validates complete batches, persists feedback per profile, and resets taste without deleting My List', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-recommendation-api-'));
  const previous = process.env.DATA_DIR; process.env.DATA_DIR = directory;
  writeState('config', { tmdbApiKey: '' });
  const app = createApp();
  const headers = { origin: 'http://localhost', host: 'localhost' };
  const post = (profile: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/v1/recommendations?userId=${profile}`, headers, payload });
  const item = { id: 'tmdb-movie-100', tmdbId: 100, title: 'A title', type: 'Movie', genres: ['Crime'] };
  try {
    assert.equal((await post('alice', { action: 'rating', item, rating: 2 })).statusCode, 200);
    assert.equal((await app.inject('/api/v1/recommendations?userId=alice')).json().ratings[0].rating, 2);
    assert.equal((await app.inject('/api/v1/recommendations?userId=bob')).json().ratings.length, 0);
    assert.equal((await post('alice', { action: 'rating', item, rating: 3 })).statusCode, 400);
    assert.equal((await post('alice', { action: 'events', events: [{ item, event: 'impression' }, { item, event: 'invalid' }] })).statusCode, 400);
    assert.equal((await app.inject('/api/v1/recommendations?userId=alice')).json().metrics.length, 0, 'a malformed batch must not partially record');
    assert.equal((await post('alice', { action: 'events', events: Array.from({ length: 32 }, () => ({ item, event: 'impression', rowId: 'recommended-for-you' })) })).statusCode, 200);
    assert.equal((await post('alice', { action: 'events', events: Array.from({ length: 33 }, () => ({ item, event: 'impression' })) })).statusCode, 400);
    assert.equal((await post('alice', { action: 'presentation', items: Array.from({ length: 7 }, () => item) })).statusCode, 400);
    assert.equal((await post('bob', { action: 'setup', items: [item] })).statusCode, 200);
    assert.equal((await app.inject('/api/v1/recommendations?userId=bob')).json().setupDone, true);
    const saved = await app.inject({ method: 'POST', url: '/api/v1/watchlist?userId=alice', headers, payload: { itemId: item.id, title: item.title, type: item.type } });
    assert.equal(saved.statusCode, 200);
    assert.equal((await post('alice', { action: 'reset' })).statusCode, 200);
    assert.equal((await app.inject('/api/v1/recommendations?userId=alice')).json().ratings.length, 0);
    assert.equal((await app.inject('/api/v1/watchlist?userId=alice')).json().items.length, 1);
    assert.equal((await app.inject('/api/v1/recommendations?userId=bob')).json().ratings.length, 1);
    assert.equal((await app.inject('/api/v1/recommendations?metrics=true')).json().experiments.length, 2);
  } finally {
    await app.close(); closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
