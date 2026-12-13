import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SmartRecommendationEngine } from '@/lib/recommendations';
import { TmdbClient } from '@/lib/tmdb';
import { ensureNativeMediaTables } from '@/lib/native-media';
import { stateDatabase } from '@/state/database';
import type { MediaItem } from '@/types';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-recommendations-'));
const previous = process.env.DATA_DIR;
process.env.DATA_DIR = directory;
after(() => {
  if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
  fs.rmSync(directory, { recursive: true, force: true });
});
function item(id: number, genre = 'Drama', type: 'Movie' | 'Series' = 'Movie'): MediaItem {
  return { id: `tmdb-${type === 'Movie' ? 'movie' : 'tv'}-${id}`, tmdbId: id,
    title: `Title ${id}`, type, genres: [genre], overview: '', posterUrl: 'poster', backdropUrl: '',
    source: 'tmdb', status: 'not_requested', year: 2024, communityRating: 8.2 };
}
class Catalog extends TmdbClient {
  calls = 0;
  override isConfigured() { return true; }
  override async discover(options: Parameters<TmdbClient['discover']>[0]) {
    this.calls++;
    const base = (options.withGenres as number[])[0] * 1000 + (options.page || 1) * 20;
    return Array.from({ length: 20 }, (_, i) => item(base + i, 'Drama', options.type === 'tv' ? 'Series' : 'Movie'));
  }
  override async getRecommendations(id: number, type: 'movie' | 'tv' = 'movie', page = 1) {
    this.calls++;
    return Array.from({ length: 20 }, (_, i) => item(id * 10000 + page * 20 + i, 'Drama', type === 'tv' ? 'Series' : 'Movie'));
  }
  override async getTrending() { return []; }
}

test('profile queries ignore other profiles and brief plays, preserving movie/TV seed types', async () => {
  ensureNativeMediaTables();
  const db = stateDatabase();
  for (const [id, type, genre] of [[1, 'Movie', 'Drama'], [2, 'Series', 'Comedy'], [3, 'Movie', 'Horror']] as const) {
    db.prepare(`INSERT INTO native_media_items (id,library_id,type,title,genres_json,tmdb_id,created_at,updated_at)
      VALUES (?, 'test', ?, ?, ?, ?, '2026-01-01', '2026-01-01')`)
      .run(`native-${id}`, type, `Seed ${id}`, JSON.stringify([genre]), id);
  }
  for (const [profile, id, seconds] of [['alice', 1, 300], ['bob', 2, 300], ['alice', 3, 5]] as const) {
    db.prepare(`INSERT INTO native_watch_history (profile_id,item_id,watch_seconds,last_played_at)
      VALUES (?, ?, ?, '2026-01-01')`).run(profile, `native-${id}`, seconds);
  }
  const engine = new SmartRecommendationEngine(new Catalog());
  const internals = engine as unknown as {
    getTopGenres(profile: string): string[];
    getRecentSeeds(profile: string): Promise<Array<{ tmdbId: number; type: string }>>;
  };
  assert.deepEqual(internals.getTopGenres('alice'), ['Drama']);
  assert.deepEqual(internals.getTopGenres('bob'), ['Comedy']);
  assert.deepEqual((await internals.getRecentSeeds('alice')).map(s => [s.tmdbId, s.type]), [[1, 'movie']]);
  assert.deepEqual((await internals.getRecentSeeds('bob')).map(s => [s.tmdbId, s.type]), [[2, 'tv']]);
  assert.deepEqual(await internals.getRecentSeeds('new-profile'), []);
});

test('expanded feed has volume, bounded repetition, stable caching and TMDB ids for streaming', async () => {
  const catalog = new Catalog();
  const engine = new SmartRecommendationEngine(catalog);
  const first = await engine.getDynamicSections('alice');
  assert.ok(first.length >= 12, `Expected a varied feed, received ${first.length} rows`);
  assert.ok(first.reduce((n, row) => n + row.items.length, 0) > 300);
  assert.ok(first.some(row => row.title === 'Because You Watched Seed 1'));
  assert.equal(new Set(first.map(row => row.id)).size, first.length);
  const counts = new Map<string, number>();
  for (const row of first) {
    assert.ok(row.items.length >= 3 && row.items.length <= 75);
    assert.equal(new Set(row.items.map(i => i.id)).size, row.items.length);
    for (const entry of row.items) {
      assert.ok(entry.tmdbId);
      assert.notEqual(entry.tmdbId, 1);
      counts.set(entry.id, (counts.get(entry.id) || 0) + 1);
    }
  }
  assert.ok([...counts.values()].every(n => n <= 2));
  const calls = catalog.calls;
  assert.deepEqual(await engine.getDynamicSections('alice'), first);
  assert.equal(catalog.calls, calls);
  first[0].items.length = 0;
  assert.ok((await engine.getDynamicSections('alice'))[0].items.length > 0);
  const bob = await engine.getDynamicSections('bob');
  assert.ok(bob.some(row => row.title === 'Because You Watched Seed 2'));
  assert.ok(!bob.some(row => row.title === 'Because You Watched Seed 1'));
});

test('TMDB failures preserve local picks and exclude unreleased discovery titles', async () => {
  const local = Array.from({ length: 8 }, (_, i) => ({ ...item(90000 + i), source: 'native' as const, status: 'available' as const }));
  class Unavailable extends Catalog {
    override async discover(): Promise<MediaItem[]> { throw new Error('offline'); }
    override async getRecommendations() { return [{ ...item(99999), releaseDate: '2999-01-01', year: 2999 }]; }
  }
  const engine = new SmartRecommendationEngine(new Unavailable());
  Object.assign(engine, {
    getLibraryContext: () => ({ libraryItems: local, byTmdbKey: new Map(local.map(i => [`movie:${i.tmdbId}`, i])),
      byTitle: new Map(), watchedItemIds: new Set(), watchedTmdbKeys: new Set() }),
    getRecentSeeds: async () => [{ tmdbId: 888, title: 'A seed', type: 'movie' }],
    getTopGenres: () => ['Drama'],
  });
  const sections = await engine.getDynamicSections('offline-profile');
  assert.ok(sections.length);
  assert.ok(sections.flatMap(s => s.items).every(i => i.source === 'native'));
});

test('explicit feedback refreshes cached recommendations and disliked titles stay excluded', async () => {
  const { setTitleRating, resetRecommendations } = await import('@/lib/recommendation-signals');
  const catalog = new Catalog(), engine = new SmartRecommendationEngine(catalog);
  const before = await engine.getDynamicSections('feedback-profile');
  const target = before.flatMap(row => row.items)[0];
  setTitleRating('feedback-profile', target, -1);
  const calls = catalog.calls;
  const after = await engine.getDynamicSections('feedback-profile');
  assert.ok(catalog.calls > calls, 'feedback should invalidate the cached feed');
  assert.ok(after.flatMap(row => row.items).every(entry => entry.id !== target.id));
  resetRecommendations('feedback-profile');
});
