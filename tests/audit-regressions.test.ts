import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeStateDatabases, stateDatabase } from '@/state/database';
import { ensureNativeMediaTables, deleteNativeItem, recordNativeWatchProgress } from '@/lib/native-media';
import { makeRankingSnapshot, replayRanking, feedOrder } from '@/recommender/ranking-evaluation';
import { selectRecommendationRows, type RecommendationRow } from '@/lib/recommendation-rows';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import type { MediaItem } from '@/types';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-audit-reg-'));
const prevDir = process.env.DATA_DIR;
const prevSecret = process.env.HOMESTREAM_SESSION_SECRET;
process.env.DATA_DIR = dir;
process.env.HOMESTREAM_SESSION_SECRET = 'audit-regressions-secret-at-least-32-chars';

test.after(() => {
  closeStateDatabases();
  if (prevDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDir;
  if (prevSecret === undefined) delete process.env.HOMESTREAM_SESSION_SECRET;
  else process.env.HOMESTREAM_SESSION_SECRET = prevSecret;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recordNativeWatchProgress preserves played=1 on stray nonzero tick and deleteNativeItem cascades atomically', () => {
  ensureNativeMediaTables();
  const db = stateDatabase();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO native_media_items (id, type, title, library_id, created_at, updated_at) VALUES ('nat-m-keep', 'Movie', 'Keep', 'lib', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO native_media_files (id, item_id, file_path, file_size, version_label, resolution, video_codec, audio_codec, has_hdr, duration_ticks, streams_json, chapters_json, updated_at)
    VALUES ('nat-f-keep', 'nat-m-keep', '/tmp/keep.mkv', 100, '1080p', '1080p', 'h264', 'aac', 0, 1000000000, '[]', '[]', ?)`).run(now);

  recordNativeWatchProgress('p1', 'nat-m-keep', 0, 1000000000, true, undefined, 100);
  // Stray progress tick without explicit played flag must not un-mark a completed item.
  recordNativeWatchProgress('p1', 'nat-m-keep', 50000000, 1000000000, undefined, undefined, 0);
  const row = db.prepare('SELECT played, position_ticks FROM native_watch_history WHERE profile_id=? AND item_id=?').get('p1', 'nat-m-keep') as { played: number; position_ticks: number };
  assert.equal(row.played, 1);
  assert.equal(row.position_ticks, 0);

  db.exec(`CREATE TABLE IF NOT EXISTS native_audio_fingerprints (file_id TEXT NOT NULL, window_start REAL NOT NULL, window_seconds INTEGER NOT NULL, identity TEXT NOT NULL, fingerprint_json TEXT NOT NULL, PRIMARY KEY(file_id,window_start,window_seconds))`);
  db.prepare('INSERT INTO native_audio_fingerprints VALUES(?,?,?,?,?)').run('nat-f-keep', 0, 60, 'id', '[1,2]');
  assert.equal(deleteNativeItem('nat-m-keep'), true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_media_files WHERE id=?').get('nat-f-keep')?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_audio_fingerprints WHERE file_id=?').get('nat-f-keep')?.n, 0);
});

test('ranking replay supports Episode items using contentKey parity without breaking Series IDs', () => {
  const now = Date.UTC(2026, 11, 20);
  const ep: MediaItem = {
    id: 'tmdb-ep-42-1-2', tmdbId: 42, seriesId: 'tmdb-tv-42', type: 'Episode',
    title: 'Episode Two', genres: ['Drama'], communityRating: 8.4, source: 'tmdb',
    overview: '', posterUrl: '', backdropUrl: '', status: 'not_requested',
  };
  const key = contentKey(ep);
  const signals: RecommendationSignals = {
    peopleWeights: new Map(), boosts: new Map(), genreWeights: new Map([['drama', 2]]),
    ignored: new Map(), blocked: new Set(), failed: new Set(), recentItems: [], ratedItems: [], peerItems: [],
    variant: 'balanced', context: { period: 'evening', device: 'desktop', language: 'en-GB' },
  };
  const rows: RecommendationRow[] = [{ id: 'recommended-for-you', title: 'For you', purpose: 'personal', items: [ep] }];
  const serving = selectRecommendationRows(rows, ['Drama'], 'p1', { now, signals });
  const snap = makeRankingSnapshot({
    id: 'ep-parity', profileId: 'p1', isKids: false, createdAt: now,
    model: 'test-v1', learnedModel: '3:1:frozen', rows, genres: ['Drama'], signals,
    metadataSupport: new Map(), semanticSupport: new Map([[key, 0.7]]),
    learnedScores: new Map([[rows[0].id, new Map([[key, 0.9]])]]),
    allowedKeys: new Set([key]), servingRows: serving, modelScoreMs: 1,
  });
  assert.equal(snap.rows[0].items[0].seriesId, 'tmdb-tv-42');
  assert.deepEqual(feedOrder(replayRanking(snap, 'baseline')), feedOrder(serving));
  assert.deepEqual(feedOrder(replayRanking(snap, 'minilm')), feedOrder(serving));
});

test('reopening state database with existing .homestream-state marker succeeds without EEXIST error', () => {
  const db1 = stateDatabase();
  const markerPath = path.join(dir, '.homestream-state');
  assert.equal(fs.existsSync(markerPath), true);
  assert.ok(db1.prepare('PRAGMA user_version').get());
  closeStateDatabases();
  const db2 = stateDatabase();
  assert.ok(db2.prepare('PRAGMA user_version').get());
});
