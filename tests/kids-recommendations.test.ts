import { saveMediaEngineSettings } from '@/lib/media-settings';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStateDatabases, stateDatabase, writeState } from '@/state/database';
import { ensureNativeMediaTables, recordNativeWatchProgress } from '@/lib/native-media';
import { SmartRecommendationEngine } from '@/lib/recommendations';
import type { TmdbClient } from '@/lib/tmdb';
import type { MediaItem } from '@/types';

const dir = mkdtempSync(join(tmpdir(), 'homestream-kids-recs-'));
const prevDir = process.env.DATA_DIR;
process.env.DATA_DIR = dir;

test.after(() => {
  closeStateDatabases();
  if (prevDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

test('kids profiles use upfront certification/genre discovery, allow rewatches with Watch Again, and omit adult rows', async () => {
  ensureNativeMediaTables();
  saveMediaEngineSettings({mediaEngine:'native',libraries:[{id:'lib-kids',name:'Kids',type:'movie',enabled:true,paths:[dir],scanIntervalMinutes:60,preferNfo:false,autoDownloadArtwork:false}]});
  writeState('profiles', [
    { id: 'kid-pg', name: 'Leo', isKids: true, kidsRating: 'PG' },
    { id: 'adult-1', name: 'Nathan', isKids: false },
  ]);

  const db = stateDatabase();
  const now = Date.now();
  for (let i = 1; i <= 4; i++) {
    db.prepare(`INSERT OR REPLACE INTO native_media_items (id, library_id, type, title, tmdb_id, year, rating, genres_json, overview, created_at, updated_at)
      VALUES (?, 'lib-kids', 'Movie', ?, ?, 2023, 'PG', ?, 'A cheerful family adventure for kids.', ?, ?)`)
      .run(`nat-kid-${i}`, `Kids Favorite ${i}`, 9000 + i, JSON.stringify(['Animation', 'Family', 'Adventure']), now, now);
    db.prepare('INSERT INTO native_media_files(id,item_id,file_path,updated_at) VALUES(?,?,?,?)').run(`file-${i}`,`nat-kid-${i}`,join(dir,`movie-${i}.mp4`),new Date().toISOString());
    recordNativeWatchProgress('kid-pg', `nat-kid-${i}`, 0, 5400 * 10_000_000, true, undefined, 5400, now - i * 1000);
  }

  const discoverCalls: Array<Record<string, unknown>> = [];
  let trendingCalled = false;
  const kidsPool: MediaItem[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `tmdb-movie-${8000 + idx}`,
    tmdbId: 8000 + idx,
    title: `Animated Adventure ${idx + 1}`,
    type: idx % 3 === 0 ? 'Series' : 'Movie',
    genres: idx % 3 === 0 ? ['Animation', 'Kids', 'Comedy'] : ['Animation', 'Family', 'Adventure'],
    year: 2024,
    durationMinutes: idx % 3 === 0 ? 22 : 85,
    communityRating: 8.1,
    overview: 'Fun animated family story suitable for kids.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'not_requested',
  }));

  const fakeTmdb = {
    isConfigured: () => true,
    discover: async (opts: Record<string, unknown>) => { discoverCalls.push(opts); return kidsPool; },
    getTrending: async () => { trendingCalled = true; return []; },
    getRecommendations: async () => kidsPool.slice(0, 6),
    getSimilar: async () => kidsPool.slice(0, 4),
    getMetadataCandidates: async () => ({ seed: null, items: kidsPool.slice(0, 4) }),
    getRecommendationMetadata: async () => null,
    getRecommendationEvidence: async () => null,
  } as unknown as TmdbClient;

  const engine = new SmartRecommendationEngine(fakeTmdb);
  const sections = await engine.getDynamicSections('kid-pg');

  assert.equal(trendingCalled, false, 'kids profiles must use age-filtered discovery instead of adult global trending');
  assert.ok(discoverCalls.length > 0);
  const movieCalls = discoverCalls.filter(c => c.type === 'movie');
  assert.ok(movieCalls.length > 0);
  assert.ok(movieCalls.every(c => c.certificationCountry === 'GB' && c.certificationLte === 'PG' && Array.isArray(c.withoutGenres) && (c.withoutGenres as number[]).includes(27)));

  const rowIds = sections.map(s => s.id);
  assert.ok(rowIds.includes('recommended-watch-again'), 'kids profile should include Watch Again row');
  assert.ok(!rowIds.some(id => id.includes('crime') || id.includes('horror') || id.includes('psychological') || id === 'recommended-similar-viewers'));

  const watchAgain = sections.find(s => s.id === 'recommended-watch-again')!;
  assert.equal(watchAgain.items.length,4,'certified watched favorites remain available for kids rewatches');
});
