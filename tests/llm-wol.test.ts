import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeStateDatabases, stateDatabase } from '../src/state/database';
import {
  buildMagicPacket,
  countPendingAiWork,
  ensureWolStateTable,
  evaluateWolWakeDecision,
  getWolState,
  isAppActivityRoute,
  isAppUserActive,
  isExternalLlmBackfillRunning,
  isInBackfillWindow,
  isInQuietHours,
  isRemoteLlmLikelyAsleep,
  isRemoteLlmRecentlyReachable,
  keepRemoteLlmAwakeForApp,
  markAiDrainCompleted,
  recordAppUserActivity,
  recordRemoteLlmReachable,
  recordRemoteLlmUnreachable,
  resetAppActivityThrottleForTests,
  setWolStateInt,
  triggerAppActivityWakeIfNeeded,
  unloadLoadedRemoteLlmModels,
  wakeRemoteLlmIfNeeded,
  wolStatus,
} from '../src/recommender/llm-wol';
import {
  isRemoteLlmAvailable,
  llmCriticStatus,
  llmGenerateJson,
  ensureLlmTables,
  resetRemoteLlmBackoffForTests,
  runLlmCriticForProfile,
} from '../src/recommender/llm-critic';
import {
  deterministicParseNaturalLanguageSearch,
  ensureAiFeatureTables,
  generateSpoilerSafeSeriesRecap,
  getWatchedEpisodesWatermark,
  parseNaturalLanguageSearch,
  summarizeYouTubeVideo,
  warmPosterStylesStep,
} from '../src/lib/ai-features';
import type { MediaItem } from '../src/types';
import { recommendationSignals } from '../src/lib/recommendation-signals';

let dir = '';
let procDir = '';
let pidFile = '';
const origEnv = { ...process.env };

function resetEnv() {
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
  process.env.DATA_DIR = dir;
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_PROVIDER = 'ollama';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  process.env.RECOMMENDER_LLM_WOL_MAC = 'aa:bb:cc:dd:ee:ff';
  process.env.RECOMMENDER_LLM_WOL_BROADCAST = '192.168.1.255';
  process.env.RECOMMENDER_LLM_WOL_PORT = '9';
  process.env.RECOMMENDER_LLM_WOL_COOLDOWN_MINUTES = '360';
  process.env.RECOMMENDER_LLM_WOL_MIN_PENDING = '25';
  process.env.RECOMMENDER_LLM_WOL_MAX_WAIT_HOURS = '24';
  process.env.RECOMMENDER_LLM_WOL_WAIT_SECONDS = '5';
  delete process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP;
  delete process.env.RECOMMENDER_LLM_WOL_QUIET_START_HOUR;
  delete process.env.RECOMMENDER_LLM_WOL_QUIET_END_HOUR;
  delete process.env.RECOMMENDER_LLM_WOL_ON_APP_USE;
  delete process.env.RECOMMENDER_LLM_APP_IDLE_MINUTES;
  delete process.env.RECOMMENDER_LLM_APP_WAKE_COOLDOWN_MINUTES;
  delete process.env.RECOMMENDER_LLM_BACKFILL_START_HOUR;
  delete process.env.RECOMMENDER_LLM_BACKFILL_END_HOUR;
  delete process.env.RECOMMENDER_VISION_MODEL;
  delete process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND;
  process.env.RECOMMENDER_LLM_BACKFILL_PID_FILE = pidFile;
}

function seedCatalog(count: number, posterUrl = '') {
  const db = stateDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS recommender_catalog (
      content_key TEXT PRIMARY KEY,
      tmdb_id INTEGER,
      media_type TEXT,
      title TEXT,
      year INTEGER,
      genres_json TEXT,
      overview TEXT,
      community_rating REAL,
      runtime_minutes INTEGER,
      poster_url TEXT,
      backdrop_url TEXT,
      is_local INTEGER DEFAULT 0,
      updated_at INTEGER DEFAULT 0
    );
  `);
  db.exec('DELETE FROM recommender_catalog');
  const insert = db.prepare(`
    INSERT INTO recommender_catalog (content_key, tmdb_id, media_type, title, year, genres_json, overview, poster_url, is_local, updated_at)
    VALUES (?, ?, 'movie', ?, 2020, '["Sci-Fi"]', ?, ?, 1, ?)
  `);
  for (let i = 1; i <= count; i++) {
    insert.run(
      `Movie:${i}`,
      i,
      `Title ${i}`,
      'A long enough overview text exceeding forty characters so it counts as pending.',
      posterUrl ? posterUrl.replace('{i}', String(i)) : '',
      1000 + i,
    );
  }
}

function clearWolState() {
  ensureWolStateTable().exec('DELETE FROM ai_wol_state');
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'homestream-llm-wol-'));
  procDir = join(dir, 'proc');
  pidFile = join(dir, 'missing-backfill.pid');
  mkdirSync(procDir, { recursive: true });
  resetEnv();
});

beforeEach(() => {
  resetEnv();
  resetAppActivityThrottleForTests();
  clearWolState();
  rmSync(pidFile, { force: true });
  const db = stateDatabase();
  db.exec('DROP TABLE IF EXISTS recommender_catalog');
  db.exec('DROP TABLE IF EXISTS recommender_llm_vibes');
  db.exec('DROP TABLE IF EXISTS ai_poster_styles');
  db.exec('DROP TABLE IF EXISTS music_albums');
  db.exec('DROP TABLE IF EXISTS books_catalog');
  db.exec('DROP TABLE IF EXISTS youtube_downloads');
});

after(() => {
  closeStateDatabases();
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
});

test('buildMagicPacket builds a valid 102-byte WoL packet and rejects invalid MACs', () => {
  const pktColon = buildMagicPacket('aa:bb:cc:dd:ee:ff');
  const pktDash = buildMagicPacket('AA-BB-CC-DD-EE-FF');
  assert.equal(pktColon.length, 102);
  assert.deepEqual(pktColon, pktDash);
  assert.deepEqual(pktColon.subarray(0, 6), Buffer.alloc(6, 0xff));
  const expectedMac = Buffer.from('aabbccddeeff', 'hex');
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(pktColon.subarray(6 + i * 6, 6 + (i + 1) * 6), expectedMac);
  }
  assert.throws(() => buildMagicPacket('not-a-mac'));
});

test('isExternalLlmBackfillRunning handles live PID, dead/missing PID, wrong cmdline, and env override', () => {
  assert.equal(isExternalLlmBackfillRunning(pidFile, procDir), false);

  const livePid = 42424;
  mkdirSync(join(procDir, String(livePid)), { recursive: true });
  writeFileSync(join(procDir, String(livePid), 'cmdline'), '/usr/local/bin/node\0scripts/backfill-llm-vibes.mjs\0');
  writeFileSync(pidFile, `${livePid}\n`);
  assert.equal(isExternalLlmBackfillRunning(pidFile, procDir), true);

  const otherPid = 42425;
  mkdirSync(join(procDir, String(otherPid)), { recursive: true });
  writeFileSync(join(procDir, String(otherPid), 'cmdline'), '/usr/local/bin/node\0dist/server.js\0');
  writeFileSync(pidFile, `${otherPid}\n`);
  assert.equal(isExternalLlmBackfillRunning(pidFile, procDir), false);

  writeFileSync(pidFile, '999999\n');
  assert.equal(isExternalLlmBackfillRunning(pidFile, procDir), false);

  process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP = '1';
  assert.equal(isExternalLlmBackfillRunning(pidFile, procDir), true);
});

test('evaluateWolWakeDecision enforces threshold, cooldowns, failed wake cooldown, 24h catch-up, and wrap-around quiet hours', () => {
  const baseMs = new Date(2026, 5, 1, 14, 0, 0).getTime(); // 14:00 local

  // No pending work
  assert.equal(evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir }).reason, 'no-pending-work');

  // Seed 30 pending vibes (>= 25)
  seedCatalog(30);
  const meet = evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir });
  assert.equal(meet.shouldWake, true);
  assert.equal(meet.reason, 'threshold-met');

  // Cooldown after last wake (360 min = 6h)
  setWolStateInt('last_wake_at', baseMs - 60 * 60_000);
  const cooled = evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir });
  assert.equal(cooled.shouldWake, false);
  assert.equal(cooled.reason, 'cooldown');
  assert.equal(cooled.nextEligibleAt, baseMs + 5 * 3_600_000);

  // Cooldown after failed wake
  clearWolState();
  setWolStateInt('last_wake_failed_at', baseMs - 30 * 60_000);
  assert.equal(evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir }).reason, 'cooldown');

  // Below threshold (< 25) while < 24h since last drain
  clearWolState();
  seedCatalog(5);
  setWolStateInt('last_drain_completed_at', baseMs - 10 * 3_600_000);
  const below = evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir });
  assert.equal(below.shouldWake, false);
  assert.equal(below.reason, 'below-threshold');

  // 24h catch-up allows waking even when < 25 pending
  setWolStateInt('last_drain_completed_at', baseMs - 25 * 3_600_000);
  const catchup = evaluateWolWakeDecision(baseMs, { pidFile, procRoot: procDir });
  assert.equal(catchup.shouldWake, true);
  assert.equal(catchup.reason, 'max-wait-elapsed');

  // Quiet hours wrap-around (23 -> 7)
  process.env.RECOMMENDER_LLM_WOL_QUIET_START_HOUR = '23';
  process.env.RECOMMENDER_LLM_WOL_QUIET_END_HOUR = '7';
  const hour23 = new Date(2026, 5, 1, 23, 30, 0).getTime();
  const hour02 = new Date(2026, 5, 2, 2, 15, 0).getTime();
  const hour07 = new Date(2026, 5, 2, 7, 0, 0).getTime();
  assert.equal(isInQuietHours(hour23, 23, 7), true);
  assert.equal(isInQuietHours(hour02, 23, 7), true);
  assert.equal(isInQuietHours(hour07, 23, 7), false);
  seedCatalog(30);
  clearWolState();
  assert.equal(evaluateWolWakeDecision(hour02, { pidFile, procRoot: procDir }).reason, 'quiet-hours');
  assert.equal(evaluateWolWakeDecision(hour07, { pidFile, procRoot: procDir }).shouldWake, true);

  // Disabled when local LLM or missing MAC
  delete process.env.RECOMMENDER_LLM_WOL_MAC;
  assert.equal(evaluateWolWakeDecision(hour07, { pidFile, procRoot: procDir }).reason, 'disabled');
});

test('wakeRemoteLlmIfNeeded handles already awake, wake success, and wake timeout backoff', async () => {
  const nowMs = 1_700_000_000_000;
  seedCatalog(30);

  // Already awake -> does not send magic packet
  let packetsSent = 0;
  const awakeRes = await wakeRemoteLlmIfNeeded({
    nowMs,
    pidFile,
    procRoot: procDir,
    fetchFn: (async () => new Response('{"models":[]}', { status: 200 })) as typeof fetch,
    sendPacketFn: async () => { packetsSent++; },
  });
  assert.equal(awakeRes.alreadyAwake, true);
  assert.equal(awakeRes.attempted, false);
  assert.equal(packetsSent, 0);

  // Asleep -> sends packet, wakes up on 2nd poll
  let polls = 0;
  const wakeRes = await wakeRemoteLlmIfNeeded({
    nowMs,
    pollIntervalMs: 10,
    pidFile,
    procRoot: procDir,
    fetchFn: (async () => {
      polls++;
      if (polls >= 3) return new Response('{"models":[]}', { status: 200 });
      throw new Error('EHOSTUNREACH');
    }) as typeof fetch,
    sendPacketFn: async () => { packetsSent++; },
  });
  assert.equal(wakeRes.attempted, true);
  assert.equal(wakeRes.woke, true);
  assert.equal(packetsSent, 1);
  assert.equal(getWolState().wakeCount, 1);
  assert.equal(getWolState().lastWakeAt, nowMs);

  // Timeout -> records lastWakeFailedAt so cooldown engages
  clearWolState();
  const timeoutRes = await wakeRemoteLlmIfNeeded({
    nowMs: nowMs + 10_000,
    pollIntervalMs: 10,
    pidFile,
    procRoot: procDir,
    fetchFn: (async () => { throw new Error('EHOSTUNREACH'); }) as typeof fetch,
    sendPacketFn: async () => { packetsSent++; },
  });
  assert.equal(timeoutRes.attempted, true);
  assert.equal(timeoutRes.woke, false);
  assert.equal(timeoutRes.reason, 'wake-timeout');
  assert.equal(getWolState().lastWakeFailedAt, nowMs + 10_000);
});

test('markAiDrainCompleted unloads text and vision models with keep_alive 0 unless backfill is running', async () => {
  process.env.RECOMMENDER_VISION_MODEL = 'qwen2.5vl:3b';
  const unloadedBodies: Array<{ model: string; keep_alive: number }> = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    unloadedBodies.push(JSON.parse(String(init?.body || '{}')));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const res = await markAiDrainCompleted({ nowMs: 5000, fetchFn, pidFile, procRoot: procDir });
  assert.equal(res.skippedForBackfill, false);
  assert.deepEqual(res.unloaded, ['qwen2.5:7b', 'qwen2.5vl:3b']);
  assert.deepEqual(unloadedBodies.map(b => [b.model, b.keep_alive]), [
    ['qwen2.5:7b', 0],
    ['qwen2.5vl:3b', 0],
  ]);
  assert.equal(getWolState().lastDrainCompletedAt, 5000);

  // When backfill is active, do NOT unload
  process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP = '1';
  unloadedBodies.length = 0;
  const skipped = await markAiDrainCompleted({ nowMs: 6000, fetchFn, pidFile, procRoot: procDir });
  assert.equal(skipped.skippedForBackfill, true);
  assert.deepEqual(skipped.unloaded, []);
  assert.equal(unloadedBodies.length, 0);
});

test('markAiDrainCompleted with onlyLoaded checks /api/ps and skips idle unloads', async () => {
  process.env.RECOMMENDER_VISION_MODEL = 'qwen2.5vl:3b';
  process.env.RECOMMENDER_EMBED_MODEL = 'nomic-embed-text';
  const unloadedBodies: Array<{ model: string; keep_alive: number }> = [];
  const emptyPsFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/api/ps')) {
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }
    unloadedBodies.push(JSON.parse(String(init?.body || '{}')));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const emptyRes = await markAiDrainCompleted({ nowMs: 7000, fetchFn: emptyPsFetch, pidFile, procRoot: procDir, onlyLoaded: true });
  assert.deepEqual(emptyRes.unloaded, []);
  assert.equal(unloadedBodies.length, 0);

  const oneLoadedFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/api/ps')) {
      return new Response(JSON.stringify({ models: [{ name: 'qwen2.5vl:3b' }] }), { status: 200 });
    }
    unloadedBodies.push(JSON.parse(String(init?.body || '{}')));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const oneRes = await markAiDrainCompleted({ nowMs: 8000, fetchFn: oneLoadedFetch, pidFile, procRoot: procDir, onlyLoaded: true });
  assert.deepEqual(oneRes.unloaded, ['qwen2.5vl:3b']);
  assert.deepEqual(unloadedBodies.map(b => [b.model, b.keep_alive]), [['qwen2.5vl:3b', 0]]);
});

test('countPendingAiWork and warmPosterStylesStep decode URL-encoded TMDB poster paths and expose wol status', async () => {
  process.env.RECOMMENDER_VISION_MODEL = 'qwen2.5vl:3b';
  const encoded = '/api/v1/artwork?url=' + encodeURIComponent('https://image.tmdb.org/t/p/w500/abc123XYZ.jpg');
  seedCatalog(1, encoded);

  const pending = countPendingAiWork({ pidFile, procRoot: procDir });
  assert.equal(pending.vibes, 1);
  assert.equal(pending.posters, 1);
  assert.equal(pending.total, 2);

  const res = await warmPosterStylesStep(2, {
    nowMs: 12_000,
    fetchFn: (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes('image.tmdb.org')) {
        return new Response(Buffer.from('fakeimg'), { status: 200 });
      }
      return new Response(JSON.stringify({
        response: JSON.stringify({ styles: ['neon', 'moody', 'sleek'], palette: 'dark', composition: 'closeup' }),
      }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(res.tagged, 1);
  assert.equal(countPendingAiWork({ pidFile, procRoot: procDir }).posters, 0);

  const status = wolStatus(12_000, { pidFile, procRoot: procDir });
  assert.equal(status.enabled, true);
  assert.equal(status.macConfigured, true);
  assert.ok(llmCriticStatus(12_000).wol);
});

test('sleep-aware fast-fail respects shared SQLite sleep state and probes before generating when stale', async () => {
  const nowMs = 1_700_000_100_000;
  resetRemoteLlmBackoffForTests();

  // a) Shared SQLite sleep state -> 0 fetch calls immediately
  recordRemoteLlmUnreachable(nowMs - 10_000);
  assert.equal(isRemoteLlmLikelyAsleep(nowMs, 60_000), true);
  assert.equal(isRemoteLlmAvailable(nowMs), false);
  let calls = 0;
  const neverFetch = (async () => { calls++; return new Response('{}', { status: 200 }); }) as typeof fetch;
  const asleepGen = await llmGenerateJson('hi', { fastFail: true, nowMs, fetchFn: neverFetch });
  assert.equal(asleepGen.ok, false);
  assert.equal(asleepGen.pausedReason, 'Remote LLM asleep');
  const asleepSearch = await parseNaturalLanguageSearch('funny 90s sci-fi under 100 minutes', { nowMs, fetchFn: neverFetch });
  assert.ok(asleepSearch !== null);
  assert.equal(asleepSearch.decade, 1990);
  assert.equal(asleepSearch.maxRuntimeMinutes, 100);
  assert.ok(asleepSearch.genres.includes('comedy'));
  assert.ok(asleepSearch.genres.includes('science fiction'));
  assert.equal(asleepSearch.mood, 'witty');
  assert.equal(calls, 0);
  const cachedCount = Number((stateDatabase().prepare('SELECT COUNT(*) AS n FROM ai_search_cache').get() as { n: number }).n);
  assert.equal(cachedCount, 0, 'offline deterministic parse must not poison ai_search_cache');

  // b) Stale/unknown state -> probes /api/tags first; on failure skips /api/generate and enters 60s sleep backoff
  clearWolState();
  resetRemoteLlmBackoffForTests();
  const seenUrls: string[] = [];
  const failingProbeFetch = (async (url: string | URL | Request) => {
    seenUrls.push(String(url));
    throw new Error('EHOSTUNREACH');
  }) as typeof fetch;
  const probeFail = await llmGenerateJson('hi', { fastFail: true, probeTimeoutMs: 50, nowMs, fetchFn: failingProbeFetch });
  assert.equal(probeFail.ok, false);
  assert.equal(probeFail.pausedReason, 'Remote LLM asleep');
  assert.equal(seenUrls.length, 1);
  assert.ok(seenUrls[0].endsWith('/api/tags'));

  // Follow-up within 60s makes 0 fetch calls
  const followUp = await llmGenerateJson('hi', { fastFail: true, nowMs: nowMs + 5_000, fetchFn: failingProbeFetch });
  assert.equal(followUp.ok, false);
  assert.equal(seenUrls.length, 1);

  // c) Stale/unknown state when awake -> probe succeeds, /api/generate proceeds, and subsequent call skips probe
  clearWolState();
  resetRemoteLlmBackoffForTests();
  const okUrls: string[] = [];
  const awakeFetch = (async (url: string | URL | Request) => {
    const s = String(url);
    okUrls.push(s);
    if (s.endsWith('/api/tags')) return new Response('{"models":[]}', { status: 200 });
    return new Response(JSON.stringify({ response: '{"ok":true}' }), { status: 200 });
  }) as typeof fetch;
  const firstAwake = await llmGenerateJson('hi', { fastFail: true, probeTimeoutMs: 50, nowMs: nowMs + 120_000, fetchFn: awakeFetch });
  assert.equal(firstAwake.ok, true);
  assert.deepEqual(okUrls.map(u => new URL(u).pathname), ['/api/tags', '/api/generate']);
  assert.equal(isRemoteLlmRecentlyReachable(nowMs + 125_000, 60_000), true);

  const secondAwake = await llmGenerateJson('hi again', { fastFail: true, nowMs: nowMs + 125_000, fetchFn: awakeFetch });
  assert.equal(secondAwake.ok, true);
  assert.deepEqual(okUrls.map(u => new URL(u).pathname), ['/api/tags', '/api/generate', '/api/generate']);
  resetRemoteLlmBackoffForTests();
});

test('deterministic offline fallbacks cover NL search, spoiler-safe recaps, YouTube TL;DR without poisoning caches, and critic TTL is 72h', async () => {
  const nowMs = 1_700_000_300_000;
  resetRemoteLlmBackoffForTests();
  recordRemoteLlmUnreachable(nowMs - 5_000);
  const db = ensureAiFeatureTables();
  ensureLlmTables();
  db.exec('DELETE FROM ai_search_cache; DELETE FROM ai_series_recaps; DELETE FROM ai_youtube_summaries; DELETE FROM recommender_llm_explanations;');

  // 1. NL search deterministic parser
  const likeInterstellar = deterministicParseNaturalLanguageSearch('movies like Interstellar');
  assert.equal(likeInterstellar?.mediaType, 'movie');
  assert.equal(likeInterstellar?.similarTo, 'Interstellar');

  const britishShows = deterministicParseNaturalLanguageSearch('short cozy British shows rated 8+');
  assert.equal(britishShows?.mediaType, 'tv');
  assert.equal(britishShows?.maxRuntimeMinutes, 100);
  assert.equal(britishShows?.minRating, 8);
  assert.equal(britishShows?.mood, 'cozy');
  assert.ok(britishShows?.vibes.includes('british'));

  assert.equal(deterministicParseNaturalLanguageSearch('The Lord of the Rings'), null);
  assert.equal(deterministicParseNaturalLanguageSearch('2001: A Space Odyssey'), null);

  // 2. Spoiler-safe series recap offline fallback (no cache write, no spoiler leak)
  const series: MediaItem = {
    id: 'tmdb-tv-909',
    tmdbId: 909,
    type: 'Series',
    title: 'Signal Zero',
    genres: ['Sci-Fi'],
    overview: 'A mystery series.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'available',
    seasons: [{
      id: 's1',
      seasonNumber: 1,
      name: 'Season 1',
      episodeCount: 3,
      episodes: [
        { id: 'e1', seasonNumber: 1, episodeNumber: 1, name: 'Pilot', overview: 'Mira detects a strange repeating radio signal from orbit.', durationMinutes: 45, thumbnailUrl: '', played: true },
        { id: 'e2', seasonNumber: 1, episodeNumber: 2, name: 'Blackout', overview: 'The station loses power right before decoding the message.', durationMinutes: 45, thumbnailUrl: '', played: true },
        { id: 'e3', seasonNumber: 1, episodeNumber: 3, name: 'Finale', overview: 'SECRET_UNWATCHED_SPOILER', durationMinutes: 45, thumbnailUrl: '', played: false },
      ],
    }],
  };
  const wm = getWatchedEpisodesWatermark(series)!;
  const neverFetch = (async () => { throw new Error('must not be called'); }) as typeof fetch;
  const recap = await generateSpoilerSafeSeriesRecap(series, wm, { nowMs, fetchFn: neverFetch });
  assert.ok(recap !== null);
  assert.equal(recap.upToLabel, 'Through S1E2');
  assert.ok(recap.summary.includes('S1E1') && recap.summary.includes('S1E2'));
  assert.ok(!recap.summary.includes('SECRET_UNWATCHED_SPOILER'));
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM ai_series_recaps').get() as { n: number }).n), 0);

  // 3. YouTube TL;DR offline fallback only when allowFallback is true (no cache write)
  const ytInput = {
    videoId: 'abc123XYZ09',
    title: 'Inside Turbofan Engines',
    description: [
      'Subscribe and join my Patreon for bonus clips! https://example.com/p',
      '00:00 Modern turbofan engines move huge volumes of bypass air for efficiency.',
      'High-pressure turbines spin in extreme heat to drive the front fan stage.',
      'Follow me on Instagram #engineering #aviation',
      'Dual-spool shafts allow the core and fan to run at optimal speeds.',
      'Reverse thrusters redirect bypass airflow forward during landing rollout.',
    ].join('\n'),
  };
  assert.equal(await summarizeYouTubeVideo(ytInput, { nowMs, fetchFn: neverFetch }), null);
  const ytFallback = await summarizeYouTubeVideo(ytInput, { nowMs, fetchFn: neverFetch, allowFallback: true });
  assert.ok(ytFallback !== null);
  assert.ok(ytFallback.oneLiner.includes('turbofan engines'));
  assert.ok(!ytFallback.oneLiner.toLowerCase().includes('patreon'));
  assert.ok(!ytFallback.oneLiner.includes('https://'));
  assert.equal(ytFallback.bullets.length, 3);
  assert.ok(ytFallback.bullets.every(b => !b.toLowerCase().includes('instagram')));
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM ai_youtube_summaries').get() as { n: number }).n), 0);

  // 4. Critic explanation TTL is 72h
  clearWolState();
  resetRemoteLlmBackoffForTests();
  const cand: MediaItem = {
    id: 'tmdb-movie-555', tmdbId: 555, type: 'Movie', title: 'Orbital Drift',
    year: 2024, genres: ['Sci-Fi'], overview: 'An astronaut navigates a damaged capsule home.',
    posterUrl: '', backdropUrl: '', source: 'tmdb', status: 'not_requested',
  };
  const sig = recommendationSignals('critic-ttl-user');
  sig.recentItems = [cand];
  const criticFetch = (async () => new Response(JSON.stringify({
    response: JSON.stringify([{ key: 'Movie:555', adjustment: 0.1, reason: 'Matches your sci-fi taste' }]),
  }), { status: 200 })) as typeof fetch;
  const criticRes = await runLlmCriticForProfile('critic-ttl-user', [cand], sig, { nowMs, fetchFn: criticFetch });
  assert.equal(criticRes.scored, 1);
  const row = db.prepare('SELECT expires_at FROM recommender_llm_explanations WHERE profile_id=? AND content_key=?').get('critic-ttl-user', 'Movie:555') as { expires_at: number };
  assert.equal(row.expires_at, nowMs + 3 * 86_400_000);
});

test('isAppActivityRoute allows real Web and Android user routes and rejects passive polls', () => {
  // Allowed Web & Android active routes
  assert.equal(isAppActivityRoute('GET', '/api/home'), true);
  assert.equal(isAppActivityRoute('GET', '/api/v1/search', new URLSearchParams('q=dune')), true);
  assert.equal(isAppActivityRoute('GET', '/api/media/123'), true);
  assert.equal(isAppActivityRoute('GET', '/api/v1/recommendations', new URLSearchParams('togetherWith=p2')), true);
  assert.equal(isAppActivityRoute('POST', '/api/sessions/command'), true);
  assert.equal(isAppActivityRoute('GET', '/api/music/stream'), true);
  assert.equal(isAppActivityRoute('POST', '/api/books/progress'), true);
  assert.equal(isAppActivityRoute('POST', '/api/youtube/summary'), true);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/capabilities'), true);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/home'), true);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/search', new URLSearchParams('q=heat')), true);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/media/42'), true);
  assert.equal(isAppActivityRoute('POST', '/api/mobile/v1/profiles/select'), true);
  assert.equal(isAppActivityRoute('DELETE', '/api/watchlist'), true);
  assert.equal(isAppActivityRoute('POST', '/api/cast-bridge/load'), true);
  assert.equal(isAppActivityRoute('PUT', '/api/youtube/subscriptions'), true);

  // Rejected passive/background/admin/HEAD routes
  assert.equal(isAppActivityRoute('GET', '/health/live'), false);
  assert.equal(isAppActivityRoute('GET', '/api/v1/recommender'), false);
  assert.equal(isAppActivityRoute('GET', '/api/home', new URLSearchParams('utilityOnly=1')), false);
  assert.equal(isAppActivityRoute('POST', '/api/recommendations'), false);
  assert.equal(isAppActivityRoute('GET', '/api/v1/recommendations', new URLSearchParams('metrics=true')), false);
  assert.equal(isAppActivityRoute('GET', '/api/trailer'), false);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/continue-watching'), false);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/sessions'), false);
  assert.equal(isAppActivityRoute('POST', '/api/sessions/heartbeat'), false);
  assert.equal(isAppActivityRoute('POST', '/api/playback/progress'), false);
  assert.equal(isAppActivityRoute('POST', '/api/mobile/v1/progress'), false);
  assert.equal(isAppActivityRoute('GET', '/api/v1/requested'), false);
  assert.equal(isAppActivityRoute('GET', '/api/music/import-status'), false);
  assert.equal(isAppActivityRoute('GET', '/api/books/queue'), false);
  assert.equal(isAppActivityRoute('GET', '/api/youtube/queue'), false);
  assert.equal(isAppActivityRoute('GET', '/api/youtube/archive'), false);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/image'), false);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/profiles/status'), false);
  assert.equal(isAppActivityRoute('GET', '/api/mobile/v1/session/status'), false);
  assert.equal(isAppActivityRoute('HEAD', '/api/home'), false);
});

test('recordAppUserActivity throttles writes, expires after appIdleMinutes, and skips background worker', () => {
  process.env.RECOMMENDER_LLM_APP_IDLE_MINUTES = '10';
  const t0 = 1_700_100_000_000;

  assert.equal(recordAppUserActivity(t0), true);
  assert.equal(getWolState().lastAppActivityAt, t0);
  assert.equal(isAppUserActive(t0 + 5_000), true);

  // Within 15s throttle window -> does not overwrite SQLite timestamp
  assert.equal(recordAppUserActivity(t0 + 10_000), true);
  assert.equal(getWolState().lastAppActivityAt, t0);

  // After 15s -> updates SQLite timestamp
  assert.equal(recordAppUserActivity(t0 + 20_000), true);
  assert.equal(getWolState().lastAppActivityAt, t0 + 20_000);

  // Expires cleanly after 10 minutes
  assert.equal(isAppUserActive(t0 + 20_000 + 10 * 60_000 - 1), true);
  assert.equal(isAppUserActive(t0 + 20_000 + 10 * 60_000), false);

  // Skips inside recommendation background worker
  process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND = '1';
  assert.equal(recordAppUserActivity(t0 + 60_000, { forceWrite: true }), false);
  assert.equal(getWolState().lastAppActivityAt, t0 + 20_000);
});

test('triggerAppActivityWakeIfNeeded wakes asleep PC, warms keep_alive, respects app cooldown, and unloadLoadedRemoteLlmModels preserves drain timestamp', async () => {
  process.env.RECOMMENDER_LLM_APP_WAKE_COOLDOWN_MINUTES = '10';
  const t0 = 1_700_200_000_000;
  let packetsSent = 0;
  const generateBodies: Array<{ model: string; keep_alive: unknown }> = [];
  let polls = 0;

  const wakeRes = await triggerAppActivityWakeIfNeeded({
    nowMs: t0,
    pollIntervalMs: 10,
    sendPacketFn: async () => { packetsSent++; },
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.endsWith('/api/tags')) {
        polls++;
        if (polls >= 2) return new Response('{"models":[]}', { status: 200 });
        throw new Error('EHOSTUNREACH');
      }
      if (s.endsWith('/api/generate')) {
        generateBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });

  assert.equal(wakeRes.attempted, true);
  assert.equal(wakeRes.woke, true);
  assert.equal(wakeRes.reason, 'woke');
  assert.equal(packetsSent, 1);
  assert.deepEqual(generateBodies, [{ model: 'qwen2.5:7b', prompt: '', keep_alive: '10m' }]);
  const stAfterWake = getWolState();
  assert.equal(stAfterWake.lastAppWakeAt, t0);
  assert.equal(stAfterWake.lastWakeAt, 0, 'app wake must not mutate backfill last_wake_at');
  assert.equal(stAfterWake.appKeepaliveActive, true);
  assert.equal(stAfterWake.lastKeepaliveAt, t0);

  // Already recently reachable -> skips WoL & probe
  const awakeRes = await triggerAppActivityWakeIfNeeded({
    nowMs: t0 + 30_000,
    sendPacketFn: async () => { packetsSent++; },
    fetchFn: (async () => { throw new Error('must not probe'); }) as typeof fetch,
  });
  assert.equal(awakeRes.alreadyAwake, true);
  assert.equal(awakeRes.attempted, false);
  assert.equal(packetsSent, 1);

  // Cooldown after failed wake blocks repeat WoL within 10 min
  clearWolState();
  setWolStateInt('last_app_wake_failed_at', t0 + 60_000);
  const cooledRes = await triggerAppActivityWakeIfNeeded({
    nowMs: t0 + 2 * 60_000,
    sendPacketFn: async () => { packetsSent++; },
    fetchFn: (async () => { throw new Error('must not probe'); }) as typeof fetch,
  });
  assert.equal(cooledRes.attempted, false);
  assert.equal(cooledRes.reason, 'app-wake-cooldown');
  assert.equal(packetsSent, 1);

  // Direct keepRemoteLlmAwakeForApp updates keepalive state
  assert.equal(await keepRemoteLlmAwakeForApp({
    nowMs: t0 + 5 * 60_000,
    keepAlive: '10m',
    fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.keep_alive, '10m');
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  }), true);
  assert.equal(getWolState().appKeepaliveActive, true);

  // unloadLoadedRemoteLlmModels checks /api/ps and leaves lastDrainCompletedAt untouched
  setWolStateInt('last_drain_completed_at', 9999);
  const unloadedBodies: Array<{ model: string; keep_alive: number }> = [];
  const unloadRes = await unloadLoadedRemoteLlmModels({
    pidFile,
    procRoot: procDir,
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/api/ps')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 });
      }
      unloadedBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(unloadRes.unloaded, ['qwen2.5:7b']);
  assert.deepEqual(unloadedBodies.map(b => [b.model, b.keep_alive]), [['qwen2.5:7b', 0]]);
  assert.equal(getWolState().lastDrainCompletedAt, 9999);
});

test('evaluateWolWakeDecision enforces after-midnight backfill window and yields while app is active', () => {
  process.env.RECOMMENDER_LLM_BACKFILL_START_HOUR = '0';
  process.env.RECOMMENDER_LLM_BACKFILL_END_HOUR = '7';
  process.env.RECOMMENDER_LLM_APP_IDLE_MINUTES = '10';
  seedCatalog(30);

  const hour14 = new Date(2026, 5, 1, 14, 0, 0).getTime();
  const hour2330 = new Date(2026, 5, 1, 23, 30, 0).getTime();
  const hour0030 = new Date(2026, 5, 2, 0, 30, 0).getTime();

  assert.equal(isInBackfillWindow(hour14, 0, 7), false);
  assert.equal(isInBackfillWindow(hour2330, 0, 7), false);
  assert.equal(isInBackfillWindow(hour0030, 0, 7), true);
  assert.equal(isInBackfillWindow(hour14, null, null), true);

  assert.equal(evaluateWolWakeDecision(hour14, { pidFile, procRoot: procDir }).reason, 'outside-backfill-window');
  assert.equal(evaluateWolWakeDecision(hour2330, { pidFile, procRoot: procDir }).reason, 'outside-backfill-window');

  // Inside 00:00-07:00 while app user is active -> yields
  setWolStateInt('last_app_activity_at', hour0030 - 2 * 60_000);
  const activeDec = evaluateWolWakeDecision(hour0030, { pidFile, procRoot: procDir });
  assert.equal(activeDec.shouldWake, false);
  assert.equal(activeDec.reason, 'app-active');
  assert.equal(activeDec.nextEligibleAt, hour0030 - 2 * 60_000 + 10 * 60_000);

  // Inside 00:00-07:00 once idle -> wakes even if app-activity WoL woke the PC 2h earlier
  setWolStateInt('last_app_activity_at', hour0030 - 15 * 60_000);
  setWolStateInt('last_app_wake_at', hour0030 - 2 * 3_600_000);
  const idleDec = evaluateWolWakeDecision(hour0030, { pidFile, procRoot: procDir });
  assert.equal(idleDec.shouldWake, true);
  assert.equal(idleDec.reason, 'threshold-met');

  const status = wolStatus(hour0030, { pidFile, procRoot: procDir });
  assert.equal(status.wakeOnAppUse, true);
  assert.equal(status.appIdleMinutes, 10);
  assert.equal(status.appWakeCooldownMinutes, 10);
  assert.equal(status.backfillStartHour, 0);
  assert.equal(status.backfillEndHour, 7);
  assert.equal(status.appActive, false);
  assert.equal(status.inBackfillWindow, true);
});

test('cross-process SQLite reachability auto-clears remote LLM offline backoff', async () => {
  const nowMs = 1_700_300_000_000;
  resetRemoteLlmBackoffForTests();

  const failFetch = (async () => { throw new Error('EHOSTUNREACH'); }) as typeof fetch;
  const first = await llmGenerateJson('hi', { fastFail: true, probeTimeoutMs: 50, nowMs, fetchFn: failFetch });
  assert.equal(first.ok, false);
  assert.equal(first.pausedReason, 'Remote LLM asleep');
  assert.equal(isRemoteLlmAvailable(nowMs + 1_000), false);

  // Simulate another process completing WoL and recording reachability in SQLite
  recordRemoteLlmReachable(nowMs + 5_000);
  assert.equal(isRemoteLlmAvailable(nowMs + 6_000), true);

  let genCalls = 0;
  const okFetch = (async () => {
    genCalls++;
    return new Response(JSON.stringify({ response: '{"ok":true}' }), { status: 200 });
  }) as typeof fetch;
  const resumed = await llmGenerateJson('hi again', { fastFail: true, nowMs: nowMs + 6_000, fetchFn: okFetch });
  assert.equal(resumed.ok, true);
  assert.equal(genCalls, 1);
  resetRemoteLlmBackoffForTests();
});
