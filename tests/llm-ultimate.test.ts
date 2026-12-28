import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeStateDatabases, stateDatabase, writeState } from '../src/state/database';
import { indexCatalogItems } from '../src/recommender/retrieval';
import {
  ensureLlmTables,
  getTitleVibes,
  llmCriticStatus,
  resetRemoteLlmBackoffForTests,
  warmLlmVibeStep,
} from '../src/recommender/llm-critic';
import {
  applyEditorialRowCuration,
  computeCognitiveLoadFit,
  computeWatchTogetherBlend,
  ensureUltimateLlmTables,
  gatherCriticFeedbackHistory,
  gatherProfileBehaviorSummary,
  getProfileBridgeRows,
  getProfileRichLlmAdjustments,
  getProfileTasteDossier,
  gpuSemanticScoresForProfile,
  gpuSimilarForSeed,
  refreshEditorialRowCuration,
  refreshProfileTasteDossier,
  refreshProfileUnexpectedBridges,
  refreshWatchTogetherForPair,
  retrieveGpuCatalogNeighbors,
  runRichCriticForProfile,
  warmCognitiveLoadAndHooksStep,
  warmGpuEmbeddingsStep,
} from '../src/recommender/llm-ultimate';
import { standaloneRecommender } from '../src/recommender/engine';
import { buildDynamicMicroRows } from '../src/recommender/slate';
import { learningDatabase, recommendationSignals, setTitleRating, viewingContext } from '../src/lib/recommendation-signals';
import { fuseCandidates } from '../src/lib/recommendation-fusion';
import { countPendingAiWork } from '../src/recommender/llm-wol';
import type { MediaItem } from '../src/types';

let dir = '';
const origEnv = { ...process.env };

function mkMovie(tmdbId: number, title: string, genres: string[], extra: Partial<MediaItem> = {}): MediaItem {
  return {
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie',
    title,
    year: 2021,
    genres,
    overview: `A vivid story about ${title} with more than forty characters of detailed overview text.`,
    communityRating: 8.1,
    durationMinutes: 105,
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb',
    status: 'not_requested',
    ...extra,
  };
}

function makeVec(seed: number, dim = 64): number[] {
  const arr = new Array<number>(dim).fill(0);
  arr[seed % dim] = 1;
  arr[(seed + 1) % dim] = 0.2;
  return arr;
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'homestream-llm-ultimate-'));
  process.env.DATA_DIR = dir;
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_PROVIDER = 'ollama';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  process.env.RECOMMENDER_EMBED_MODEL = 'nomic-embed-text';
  process.env.HOMESTREAM_HOST_TELEMETRY_FILE = join(dir, 'missing-telemetry.json');
  resetRemoteLlmBackoffForTests();
});

beforeEach(() => {
  resetRemoteLlmBackoffForTests();
  process.env.RECOMMENDER_LLM_URL = 'http://192.0.2.50:11434';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:7b';
  process.env.RECOMMENDER_EMBED_MODEL = 'nomic-embed-text';
  delete process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP;
  ensureLlmTables();
  ensureUltimateLlmTables();
  learningDatabase();
});

after(() => {
  closeStateDatabases();
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
  resetRemoteLlmBackoffForTests();
});

test('1. Taste Dossier summarizes loved/abandoned/ignored/disliked behavior and skips unchanged fingerprint', async () => {
  const pid = 'dossier-user';
  const db = learningDatabase();
  const loved = mkMovie(1, 'Sharp Heist', ['Thriller']);
  const abandoned = mkMovie(2, 'Slow Epic', ['Drama']);
  const ignored = mkMovie(3, 'Ignored Romcom', ['Comedy']);
  const disliked = mkMovie(4, 'Bad Slasher', ['Horror']);
  indexCatalogItems([loved, abandoned, ignored, disliked]);

  setTitleRating(pid, loved, 2);
  setTitleRating(pid, disliked, -1);
  db.prepare(`
    INSERT INTO recommendation_activity (profile_id, content_key, metadata_json, impressions, clicks, plays, watch_seconds, completed, failures, last_position, last_progress_at, updated_at, viewed_at, failure_at)
    VALUES (?, ?, ?, 5, 1, 1, 300, 0, 0, 300, 1000, 1000, 1000, 0),
           (?, ?, ?, 6, 0, 0, 0, 0, 0, 0, 0, 1000, 0, 0)
  `).run(pid, 'Movie:2', JSON.stringify(abandoned), pid, 'Movie:3', JSON.stringify(ignored));

  const behavior = gatherProfileBehaviorSummary(pid);
  assert.ok(behavior.loved.some(x => x.key === 'Movie:1'));
  assert.ok(behavior.abandoned.some(x => x.key === 'Movie:2'));
  assert.ok(behavior.ignored.some(x => x.key === 'Movie:3'));
  assert.ok(behavior.disliked.some(x => x.key === 'Movie:4'));

  let calls = 0;
  const mockFetch = (async () => {
    calls++;
    return new Response(JSON.stringify({
      response: JSON.stringify({
        summary: 'Prefers taut thrillers and avoids slow melodrama.',
        loves: ['tight pacing', 'heists'],
        avoids: ['slasher horror', 'ponderous pacing'],
        lateNightPreference: 'light',
        weekendPreference: 'heavy',
        sweetSpotRuntimeMin: 105,
        preferredPacing: ['brisk'],
        preferredMoods: ['tense'],
      }),
    }), { status: 200 });
  }) as typeof fetch;

  const r1 = await refreshProfileTasteDossier(pid, { fetchFn: mockFetch, nowMs: 1_000_000 });
  assert.equal(r1.updated, true);
  assert.equal(getProfileTasteDossier(pid)?.lateNightPreference, 'light');

  const r2 = await refreshProfileTasteDossier(pid, { fetchFn: mockFetch, nowMs: 1_010_000 });
  assert.equal(r2.updated, false);
  assert.equal(calls, 1, 'identical behavior fingerprint within 72h must skip LLM');
});

test('2. GPU embeddings store Float32Array BLOBs via /api/embed and power profile scoring & kids-safe neighbors', async () => {
  const db = stateDatabase();
  db.exec('DELETE FROM recommender_catalog; DELETE FROM recommender_gpu_embeddings;');
  const m1 = mkMovie(10, 'Quantum Drift', ['Sci-Fi']);
  const m2 = mkMovie(11, 'Orbital Echo', ['Sci-Fi']);
  const m3 = mkMovie(12, 'Sunny Picnic', ['Family']);
  indexCatalogItems([m1, m2, m3]);

  writeState('profiles', [{ id: 'kid-embed', name: 'Kid', isKids: true, kidsRating: 'PG' }]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS parental_certifications (content_key TEXT PRIMARY KEY, rating TEXT, expires INTEGER);
    INSERT OR REPLACE INTO parental_certifications VALUES ('movie:10', '18', 9999999999999), ('movie:11', '18', 9999999999999), ('movie:12', 'U', 9999999999999);
  `);

  const seenBodies: Array<{ model: string; input: string[] }> = [];
  const embedFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).endsWith('/api/embed'));
    const body = JSON.parse(String(init?.body || '{}')) as { model: string; input: string[] };
    seenBodies.push(body);
    const embeddings = body.input.map(text => {
      if (text.includes('Quantum Drift')) return makeVec(0, 64);
      if (text.includes('Orbital Echo')) return makeVec(0, 64);
      return makeVec(30, 64);
    });
    return new Response(JSON.stringify({ embeddings }), { status: 200 });
  }) as typeof fetch;

  const res = await warmGpuEmbeddingsStep(10, { fetchFn: embedFetch, nowMs: 2_000_000 });
  assert.equal(res.embedded, 3);
  assert.equal(seenBodies[0].model, 'nomic-embed-text');

  const sims = gpuSimilarForSeed('Movie:10', ['Movie:11', 'Movie:12']);
  assert.ok((sims.get('Movie:11') || 0) > 0.99);
  assert.ok((sims.get('Movie:12') || 0) < 0.1);

  const sig = recommendationSignals('embed-adult');
  sig.recentItems = [m1];
  const profScores = gpuSemanticScoresForProfile(sig, ['Movie:11', 'Movie:12']);
  assert.ok((profScores.get('Movie:11') || 0) > (profScores.get('Movie:12') || 0));

  const adultNeighbors = retrieveGpuCatalogNeighbors('Movie:10', { limit: 5, isKids: false });
  assert.equal(adultNeighbors[0]?.tmdbId, 11);

  const kidsNeighbors = retrieveGpuCatalogNeighbors('Movie:10', { limit: 5, isKids: true, profileId: 'kid-embed' });
  assert.ok(!kidsNeighbors.some(n => n.tmdbId === 11), '18-rated neighbor must be excluded in kids mode');
});

test('3. cognitive_load, ending_type, and hook backfill & brain-state fit work cleanly', async () => {
  const m = mkMovie(20, 'Midnight Cafe', ['Comedy']);
  indexCatalogItems([m]);
  const vibeFetch = (async () => new Response(JSON.stringify({
    response: JSON.stringify({
      vibes: ['warm mugs', 'quiet city', 'late shifts'],
      pacing: 'slow-burn',
      mood: 'cozy',
      kids_warning: false,
      cognitive_load: 'light',
      ending_type: 'standalone',
      hook: 'Warm late-night conversations over espresso in a quiet alley.',
    }),
  }), { status: 200 })) as typeof fetch;

  await warmLlmVibeStep(1, { fetchFn: vibeFetch, nowMs: 3_000_000 });
  const v = getTitleVibes(['Movie:20']).get('Movie:20');
  assert.equal(v?.cognitiveLoad, 'light');
  assert.equal(v?.endingType, 'standalone');
  assert.ok(v?.hook?.includes('Warm late-night'));

  // Clear cognitive_load to verify warmCognitiveLoadAndHooksStep refills existing rows
  stateDatabase().prepare("UPDATE recommender_llm_vibes SET cognitive_load='', ending_type='', hook='' WHERE content_key='Movie:20'").run();
  assert.equal(countPendingAiWork().richVibes, 1);
  const fillRes = await warmCognitiveLoadAndHooksStep(5, {
    nowMs: 3_100_000,
    fetchFn: (async () => new Response(JSON.stringify({
      response: JSON.stringify({
        cognitive_load: 'heavy',
        ending_type: 'cliffhanger',
        hook: 'Every secret unravels before the last cup cools.',
      }),
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(fillRes.updated, 1);
  assert.equal(getTitleVibes(['Movie:20']).get('Movie:20')?.cognitiveLoad, 'heavy');

  const night = viewingContext({ period: 'night', device: 'mobile' });
  const saturdayTv = viewingContext({ period: 'evening', device: 'tv' });
  const satMs = new Date(2026, 5, 6, 20, 0, 0).getTime(); // Saturday
  assert.ok(computeCognitiveLoadFit('light', night, null, satMs) > 0);
  assert.ok(computeCognitiveLoadFit('heavy', night, null, satMs) < 0);
  assert.ok(computeCognitiveLoadFit('heavy', saturdayTv, null, satMs) > computeCognitiveLoadFit('light', saturdayTv, null, satMs));
});

test('4. Top-40 context-aware critic injects hits/misses feedback and boosts matching viewing context', async () => {
  const pid = 'rich-critic-user';
  const db = ensureLlmTables();
  const hitMovie = mkMovie(30, 'Hit Film', ['Thriller']);
  const missMovie = mkMovie(31, 'Miss Film', ['Drama']);
  const cand = mkMovie(32, 'Quick Laugh', ['Comedy']);
  indexCatalogItems([hitMovie, missMovie, cand]);

  const now = 4_000_000;
  db.prepare('INSERT OR REPLACE INTO recommender_llm_explanations VALUES (?,?,?,?,?,?,?)').run(pid, 'Movie:30', 'qwen2.5:7b', 0.1, 'Loved the tension', now + 10000, now);
  db.prepare('INSERT OR REPLACE INTO recommender_llm_explanations VALUES (?,?,?,?,?,?,?)').run(pid, 'Movie:31', 'qwen2.5:7b', 0.08, 'Thought you liked slow drama', now + 10000, now);
  db.prepare(`
    INSERT INTO recommendation_activity (profile_id, content_key, metadata_json, impressions, clicks, plays, watch_seconds, completed, failures, last_position, last_progress_at, updated_at, viewed_at, failure_at)
    VALUES (?, 'Movie:30', ?, 2, 1, 1, 3600, 1, 0, 0, 0, ?, ?, 0),
           (?, 'Movie:31', ?, 5, 0, 0, 0, 0, 0, 0, 0, ?, 0, 0)
  `).run(pid, JSON.stringify(hitMovie), now, now, pid, JSON.stringify(missMovie), now);

  const hist = gatherCriticFeedbackHistory(pid);
  assert.equal(hist.hits.length, 1);
  assert.equal(hist.misses.length, 1);

  let sentPrompt = '';
  const sig = recommendationSignals(pid);
  sig.recentItems = [hitMovie];
  const res = await runRichCriticForProfile(pid, [cand], sig, {
    nowMs: now,
    fetchFn: (async (_u: string | URL | Request, init?: RequestInit) => {
      sentPrompt = JSON.parse(String(init?.body || '{}')).prompt;
      return new Response(JSON.stringify({
        response: JSON.stringify([{ key: 'Movie:32', adjustment: 0.1, bucket: 'light', reason: 'Easy late-night comedy' }]),
      }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(res.scored, 1);
  assert.ok(sentPrompt.includes('Hit Film'));
  assert.ok(sentPrompt.includes('Miss Film'));

  const nightAdj = getProfileRichLlmAdjustments(pid, ['Movie:32'], viewingContext({ period: 'night', device: 'mobile' }), now + 1000).get('Movie:32');
  const dayAdj = getProfileRichLlmAdjustments(pid, ['Movie:32'], viewingContext({ period: 'afternoon', device: 'desktop' }), now + 1000).get('Movie:32');
  assert.ok((nightAdj?.delta || 0) > (dayAdj?.delta || 0), 'light bucket should receive context bonus at night');
});

test('5 & 6. Unexpected Bridges and Editorial Row Curation respect safety guards and >=5 minimum', async () => {
  const pid = 'bridge-curator';
  const seed = mkMovie(40, 'Succession Core', ['Drama']);
  const bridgeItems = [
    mkMovie(41, 'Pressure Kitchen', ['Comedy']),
    mkMovie(42, 'Jazz Ambition', ['Music']),
    mkMovie(43, 'Trading Floor', ['Thriller']),
    mkMovie(44, 'Startup Gamble', ['Biography']),
    mkMovie(45, 'Chess Prodigy', ['History']),
    mkMovie(46, 'Courtroom Chess', ['Crime']),
  ];
  indexCatalogItems([seed, ...bridgeItems]);
  const sig = recommendationSignals(pid);
  sig.ratedItems = [seed];
  const now = 5_000_000;

  const bRes = await refreshProfileUnexpectedBridges(pid, sig, {
    isKids: false,
    nowMs: now,
    fetchFn: (async () => new Response(JSON.stringify({
      response: JSON.stringify({
        rowTitle: 'Ruthless Ambition Across Genres',
        subtitle: 'High-stakes power struggles beyond drama',
        items: bridgeItems.map(b => ({ key: `Movie:${b.tmdbId}`, reason: `Shares ruthless ambition with ${seed.title}` })),
      }),
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(bRes.created, 1);

  const hydrated = getProfileBridgeRows(pid, new Map(bridgeItems.map(i => [`Movie:${i.tmdbId}`, i])), {
    isKids: false,
    blocked: new Set(),
    nowMs: now + 1000,
  });
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0].title, 'Ruthless Ambition Across Genres');
  assert.equal(hydrated[0].items.length, 6);

  // Editorial curation drops 1 misfit cleanly (6 -> 5) and ignores dropping below 5
  const cRes = await refreshEditorialRowCuration(pid, [{
    id: 'recommended-narrow-test',
    title: 'Brisk Tense Picks',
    purpose: 'personal',
    items: bridgeItems,
  }], {
    nowMs: now,
    fetchFn: (async () => new Response(JSON.stringify({
      response: JSON.stringify({
        rows: [{
          rowId: 'recommended-narrow-test',
          editorialTitle: 'Razor-Sharp Power Games',
          subtitle: 'Every move costs something',
          dropKeys: ['Movie:46'],
        }],
      }),
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(cRes.curated, 1);
  const applied = applyEditorialRowCuration(pid, [{
    id: 'recommended-narrow-test',
    title: 'Brisk Tense Picks',
    purpose: 'personal',
    items: bridgeItems,
  }], now + 1000);
  assert.equal(applied[0].title, 'Razor-Sharp Power Games');
  assert.equal(applied[0].items.length, 5);

  const guardTest = applyEditorialRowCuration(pid, [{
    id: 'recommended-narrow-test',
    title: 'Brisk Tense Picks',
    purpose: 'personal',
    items: bridgeItems.slice(0, 5),
  }], now + 1000);
  assert.equal(guardTest[0].items.length, 5, 'safety guard must never shrink a row below 5 items');
});

test('7. Watch Together harmonic blend enforces strict kids safety, blocked exclusion, and 7B curation', async () => {
  writeState('profiles', [
    { id: 'adult-wt', name: 'Alex' },
    { id: 'kid-wt', name: 'Sam', isKids: true, kidsRating: 'PG' },
  ]);
  const db = stateDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS parental_certifications (content_key TEXT PRIMARY KEY, rating TEXT, expires INTEGER);
  `);
  const familyMovies = [
    mkMovie(50, 'Family Adventure 1', ['Adventure', 'Family']),
    mkMovie(51, 'Family Adventure 2', ['Adventure', 'Animation']),
    mkMovie(52, 'Family Adventure 3', ['Comedy', 'Family']),
    mkMovie(53, 'Family Adventure 4', ['Adventure', 'Comedy']),
    mkMovie(54, 'Family Adventure 5', ['Animation', 'Family']),
    mkMovie(55, 'Adult Gore Fest', ['Horror']),
  ];
  indexCatalogItems(familyMovies);
  const certStmt = db.prepare('INSERT OR REPLACE INTO parental_certifications VALUES (?,?,9999999999999)');
  for (let id = 50; id <= 54; id++) certStmt.run(`movie:${id}`, 'U');
  certStmt.run('movie:55', '18');

  setTitleRating('adult-wt', familyMovies[0], 1);
  setTitleRating('adult-wt', familyMovies[4], -1); // blocked by adult
  setTitleRating('kid-wt', familyMovies[1], 1);

  const localBlend = computeWatchTogetherBlend('adult-wt', 'kid-wt', { limit: 10 });
  assert.ok(!localBlend.items.some(i => i.tmdbId === 55), 'kids safety must filter 18-rated titles');
  assert.ok(!localBlend.items.some(i => i.tmdbId === 54), 'blocked title must be excluded for both viewers');
  assert.ok(localBlend.items.length >= 4);

  // Add one more safe title so 7B curation has >= 5 candidates
  const extra = mkMovie(56, 'Family Adventure 6', ['Family']);
  indexCatalogItems([extra]);
  certStmt.run('movie:56', 'U');
  const wtRes = await refreshWatchTogetherForPair('adult-wt', 'kid-wt', {
    nowMs: 6_000_000,
    fetchFn: (async () => new Response(JSON.stringify({
      response: JSON.stringify({
        rowTitle: 'Alex & Sam Movie Night',
        items: [50, 51, 52, 53, 56].map(id => ({ key: `Movie:${id}`, reason: 'Fun adventure for both of you' })),
      }),
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(wtRes.updated, true);

  const curated = computeWatchTogetherBlend('adult-wt', 'kid-wt', { limit: 10, nowMs: 6_001_000 });
  assert.equal(curated.aiCurated, true);
  assert.equal(curated.title, 'Alex & Sam Movie Night');
  assert.equal(curated.items[0].aiReason, 'Fun adventure for both of you');
});

test('8. indexAndScoreFeedV2 attaches aiHook/cognitiveLoad/endingType and preserves pure v2Prob in exposures', () => {
  const pid = 'feed-ultimate-user';
  const db = ensureLlmTables();
  const a = mkMovie(70, 'Dense Thriller', ['Thriller']);
  const b = mkMovie(71, 'Breezy Comedy', ['Comedy']);
  indexCatalogItems([a, b]);
  const now = Date.now();
  db.prepare('INSERT OR REPLACE INTO recommender_llm_vibes (content_key, model, vibes_json, pacing, mood, kids_warning, cognitive_load, ending_type, hook, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('Movie:70', 'qwen2.5:7b', '["tense"]', 'slow-burn', 'tense', 0, 'heavy', 'cliffhanger', 'Dense conspiracy pitch.', now);
  db.prepare('INSERT OR REPLACE INTO recommender_llm_vibes (content_key, model, vibes_json, pacing, mood, kids_warning, cognitive_load, ending_type, hook, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('Movie:71', 'qwen2.5:7b', '["playful"]', 'brisk', 'playful', 0, 'light', 'standalone', 'Easy laugh pitch.', now);

  const sig = recommendationSignals(pid, viewingContext({ period: 'night', device: 'mobile' }));
  const scored = standaloneRecommender.indexAndScoreFeed(pid, [{ id: 'recommended-for-you', title: 'For You', items: [a, b] }], {
    signals: sig,
    fusionScores: new Map([['Movie:70', 0.5], ['Movie:71', 0.5]]),
    metadataSupport: new Map(),
    evaluateLocal: false,
  });
  const byId = new Map(scored[0].items.map(i => [i.tmdbId, i]));
  assert.equal(byId.get(70)?.cognitiveLoad, 'heavy');
  assert.equal(byId.get(70)?.endingType, 'cliffhanger');
  assert.equal(byId.get(71)?.aiHook, 'Easy laugh pitch.');

  const exp = db.prepare('SELECT content_key, v2_prob FROM recommender_exposures WHERE profile_id=?').all(pid) as Array<{ content_key: string; v2_prob: number }>;
  assert.equal(exp.length, 2);
  assert.ok(exp.every(e => Number.isFinite(e.v2_prob) && e.v2_prob >= 0 && e.v2_prob <= 1));

  const status = llmCriticStatus(now);
  assert.ok(status.ultimate);
  assert.ok(status.ultimate.richVibesTagged >= 2);
  const micro = buildDynamicMicroRows([a, b, a, b, b, b], sig, { isKids: false, profileId: pid, nowMs: now });
  assert.ok(Array.isArray(micro));
});

test('fuseCandidates preserves TMDB artwork and metadata when merging a native stub lacking posters', () => {
  const tmdbRich = mkMovie(999, 'Arrival', ['Sci-Fi', 'Drama'], {
    posterUrl: 'https://image.tmdb.org/t/p/w500/arrival.jpg',
    backdropUrl: 'https://image.tmdb.org/t/p/original/arrival-bg.jpg',
    source: 'tmdb',
    status: 'not_requested',
  });
  const nativeStub = mkMovie(999, 'Arrival', ['Sci-Fi', 'Drama'], {
    posterUrl: '',
    backdropUrl: '',
    overview: '',
    source: 'native',
    status: 'available',
  });
  const fused = fuseCandidates([
    { source: 'tmdb_discovery', items: [tmdbRich] },
    { source: 'collaborative_ease', items: [nativeStub] },
  ]);
  assert.equal(fused.items.length, 1);
  assert.equal(fused.items[0].source, 'native');
  assert.equal(fused.items[0].posterUrl, tmdbRich.posterUrl);
  assert.equal(fused.items[0].backdropUrl, tmdbRich.backdropUrl);
  assert.equal(fused.items[0].overview, tmdbRich.overview);
});
