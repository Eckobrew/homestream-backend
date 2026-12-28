import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'homestream-rec-v2-'));
process.env.DATA_DIR = dir;
process.env.HOMESTREAM_SESSION_SECRET = 'standalone-recommender-test-secret-0123456789abcdef';

const { closeStateDatabases, stateDatabase, initializeDatabase, writeState } = await import('@/state/database');
const { createApp } = await import('@/app');
const { createSession } = await import('@/lib/session');
const { recordRecommendationEvent, recommendationSignals, viewingContext } = await import('@/lib/recommendation-signals');
const {
  TOTAL_V2_PARAMS,
  accumulateGradients,
  createAdamState,
  createInitialWeights,
  deserializeAdamState,
  deserializeWeights,
  flattenWeights,
  forwardV2,
  serializeAdamState,
  serializeWeights,
  trainStepV2,
  unflattenWeights,
} = await import('@/recommender/model-v2');
const { SEMANTIC_ENCODER_VERSION } = await import('@/lib/semantic-model');
const { EMB_IN_DIM, NUM_FEATURES_24 } = await import('@/recommender/types');
const { indexCatalogItems } = await import('@/recommender/retrieval');
const { encodeTextBuiltIn384 } = await import('@/recommender/text-encoder');
const { cosine } = await import('@/lib/recommendation-semantic');
const { standaloneRecommender } = await import('@/recommender/engine');

test.after(() => {
  closeStateDatabases();
  rmSync(dir, { recursive: true, force: true });
});

function unitVec(dim: number, peakIndex: number): number[] {
  const v = new Array<number>(dim).fill(0);
  v[peakIndex % dim] = 0.85;
  v[(peakIndex + 17) % dim] = 0.52678268764;
  return v;
}

test('scoring leaves the writer available and publishes complete exposure batches before returning a feed', () => {
  const db = stateDatabase();
  const api = initializeDatabase(join(dir, 'homestream.sqlite'));
  api.exec('PRAGMA busy_timeout=20');
  const items = Array.from({ length: 96 }, (_, i) => ({
    id: `tmdb-movie-${81000+i}`, tmdbId: 81000+i, type: 'Movie' as const, title: `Lock fixture ${i}`,
    genres: ['Drama'], source: 'tmdb' as const, status: 'not_requested' as const, overview: '', posterUrl: '', backdropUrl: '',
  }));
  let extracted = 0, publications = 0;
  class ProgressScores extends Map<string, number> {
    override get(key: string) {
      assert.equal(db.isTransaction, false, 'feature extraction must not hold the writer');
      if (++extracted === 1 || extracted === items.length) api.exec("INSERT OR REPLACE INTO metadata VALUES('scoring-progress','saved')");
      return super.get(key);
    }
  }
  const originalExec = db.exec;
  db.exec = function(sql: string) {
    const result = originalExec.call(this, sql);
    if (sql === 'COMMIT') {
      publications++;
      api.exec("INSERT OR REPLACE INTO metadata VALUES('between-scoring-batches','saved')");
    }
    return result;
  };
  try {
    writeState('profiles', [{ id: 'writer-test', name: 'Writer fixture' }]);
    const feed = standaloneRecommender.indexAndScoreFeed('writer-test', [{ id: 'recommended-for-you', title: 'Fixtures', items }], {
      signals: recommendationSignals('writer-test'),
      fusionScores: new ProgressScores(items.map((item, i) => [`Movie:${item.tmdbId}`, 1/(i+1)])), metadataSupport: new Map(), evaluateLocal: false,
    });
    assert.equal(extracted, items.length, 'inference completed rather than falling back after a lock error');
    assert.ok(publications > 1, 'publication releases the writer between bounded batches');
    for (const item of feed[0].items) {
      assert.ok(item.recommendation);
      assert.ok(api.prepare('SELECT 1 FROM recommender_exposures WHERE profile_id=? AND recommendation_id=? AND content_key=?')
        .get('writer-test', item.recommendation.id, `Movie:${item.tmdbId}`));
    }
    assert.equal(db.isTransaction, false);
  } finally { db.exec = originalExec; api.close(); }
});

test('v2-wide-deep-fm has exact 13,882 parameters, lossless serialization, and exact analytical gradients across Wide/FM/MLP/Two-Tower', () => {
  assert.equal(TOTAL_V2_PARAMS, 13882);
  const w = createInitialWeights('grad-check', false);
  const flat = flattenWeights(w);
  assert.equal(flat.length, 13882);

  // Round-trip weights & Adam state serialization
  const roundW = deserializeWeights(serializeWeights(w));
  assert.deepEqual(Array.from(flattenWeights(roundW)), Array.from(flat));
  const adam = createAdamState();
  adam.step = 7;
  adam.m[42] = 0.125;
  adam.v[1000] = 0.0025;
  const roundAdam = deserializeAdamState(serializeAdamState(adam));
  assert.equal(roundAdam.step, 7);
  assert.ok(Math.abs(roundAdam.m[42] - 0.125) < 1e-6);
  assert.ok(Math.abs(roundAdam.v[1000] - 0.0025) < 1e-6);

  // Numerical finite-difference gradient check across sample indices in all 4 components
  const x = new Float32Array(NUM_FEATURES_24);
  for (let i = 0; i < NUM_FEATURES_24; i++) x[i] = ((i * 7) % 10) / 10;
  const itemEmb = unitVec(EMB_IN_DIM, 5);
  const userEmb = unitVec(EMB_IN_DIM, 11);

  const out = forwardV2(w, x, itemEmb, userEmb);
  const grad = new Float32Array(TOTAL_V2_PARAMS);
  accumulateGradients(w, 1.0, out.cache, grad, itemEmb, userEmb);

  const eps = 1e-3;
  // Indices spanning: wideW(0), wideB(24), fmV(30), mlp1W(300), mlp1B(990), mlp2W(1100), mlpOutW(1550), towerW(2000), towerB(13860)
  for (const idx of [0, 24, 30, 300, 990, 1100, 1550, 2000, 13860]) {
    const plus = new Float32Array(flat);
    plus[idx] += eps;
    const minus = new Float32Array(flat);
    minus[idx] -= eps;
    const fPlus = forwardV2(unflattenWeights(plus), x, itemEmb, userEmb).logit;
    const fMinus = forwardV2(unflattenWeights(minus), x, itemEmb, userEmb).logit;
    const numeric = (fPlus - fMinus) / (2 * eps);
    assert.ok(
      Math.abs(grad[idx] - numeric) < 2e-2,
      `Gradient mismatch at param ${idx}: analytical=${grad[idx]}, numeric=${numeric}`,
    );
  }
});

test('v2-wide-deep-fm learns non-linear feature interactions (XOR context) with pairwise BPR + AdamW', () => {
  let w = createInitialWeights('xor-test', false);
  const prior = createInitialWeights('xor-test', false);
  const adam = createAdamState();

  const makeVec = (a: number, b: number) => {
    const x = new Float32Array(NUM_FEATURES_24);
    x[13] = a; // timeEvening
    x[11] = b; // runtimeShort
    x[1] = 0.5;
    return x;
  };
  const pos1 = makeVec(1, 1); // evening + short -> like
  const pos2 = makeVec(0, 0); // daytime + regular -> like
  const neg1 = makeVec(1, 0); // evening + long -> skip
  const neg2 = makeVec(0, 1); // daytime + short -> skip

  for (let step = 0; step < 80; step++) {
    w = trainStepV2(
      w,
      adam,
      prior,
      [
        { features: pos1, label: 1, weight: 1 },
        { features: pos2, label: 1, weight: 1 },
        { features: neg1, label: 0, weight: 1 },
        { features: neg2, label: 0, weight: 1 },
      ],
      [
        { posFeatures: pos1, negFeatures: neg1, weight: 1 },
        { posFeatures: pos2, negFeatures: neg2, weight: 1 },
      ],
      0.03,
      0.001,
    );
  }

  assert.ok(forwardV2(w, pos1).prob > 0.75, 'pos1 should score high');
  assert.ok(forwardV2(w, pos2).prob > 0.75, 'pos2 should score high');
  assert.ok(forwardV2(w, neg1).prob < 0.25, 'neg1 should score low');
  assert.ok(forwardV2(w, neg2).prob < 0.25, 'neg2 should score low');
});

test('standalone recommender runs shadow tournament, warm-start, Two-Tower retrieval, checkpoints, stage control, and JSONL export', async () => {
  const db = stateDatabase();
  writeState('profiles', [
    { id: 'nathan', name: 'Nathan', isAdministrator: true, isKids: false },
    { id: 'kid-1', name: 'Kid', isAdministrator: false, isKids: true, kidsRating: 'PG' },
  ]);

  // Seed MiniLM embeddings for 6 catalog titles (2 watched Sci-Fi Thrillers, 2 similar unwatched Sci-Fi Thrillers, 2 dissimilar Rom-Coms)
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_embeddings (
    content_key TEXT NOT NULL, model TEXT NOT NULL, text_hash TEXT NOT NULL, vector TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(content_key, model))`);
  const future = Date.now() + 7 * 86_400_000;
  const seedEmb = (key: string, peak: number) => {
    db.prepare('INSERT OR REPLACE INTO recommendation_embeddings VALUES(?,?,?,?,?)')
      .run(key, SEMANTIC_ENCODER_VERSION, 'h', JSON.stringify(unitVec(EMB_IN_DIM, peak)), future);
  };
  seedEmb('Movie:101', 10);
  seedEmb('Movie:102', 10);
  seedEmb('Movie:201', 10); // closely aligned with watched!
  seedEmb('Movie:202', 10); // closely aligned with watched!
  seedEmb('Movie:301', 180); // orthogonal
  seedEmb('Movie:302', 220); // orthogonal

  const makeMovie = (tmdbId: number, title: string, genres: string[], rating = 8.2) => ({
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie' as const,
    title,
    year: 2024,
    genres,
    overview: 'A detailed plot overview with more than forty characters for semantic testing.',
    communityRating: rating,
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });

  const watched1 = makeMovie(101, 'Watched Sci-Fi 1', ['Sci-Fi', 'Thriller'], 8.5);
  const watched2 = makeMovie(102, 'Watched Sci-Fi 2', ['Sci-Fi', 'Thriller'], 8.4);
  const candGood1 = makeMovie(201, 'Great Sci-Fi Pick', ['Sci-Fi', 'Thriller'], 8.6);
  const candGood2 = makeMovie(202, 'Novel Local Sci-Fi', ['Sci-Fi', 'Mystery'], 8.3);
  const candBad1 = makeMovie(301, 'Random Romcom 1', ['Romance', 'Comedy'], 6.2);
  const candBad2 = makeMovie(302, 'Random Romcom 2', ['Romance', 'Comedy'], 6.0);

  // Record real sustained watches + completions for Nathan (matching playback telemetry: >=120s watch_seconds)
  for (let i = 0; i < 3; i++) {
    recordRecommendationEvent('nathan', watched1, 'watch', viewingContext(), '', '', 60);
    recordRecommendationEvent('nathan', watched2, 'watch', viewingContext(), '', '', 60);
  }
  recordRecommendationEvent('nathan', watched1, 'complete', viewingContext(), '', '', 60);
  recordRecommendationEvent('nathan', watched2, 'complete', viewingContext(), '', '', 60);

  // Index all 6 into local standalone catalog
  indexCatalogItems([watched1, watched2, candGood1, candGood2, candBad1, candBad2]);

  db.exec("UPDATE recommendation_embeddings SET text_hash=(SELECT embedding_hash FROM recommender_catalog c WHERE c.content_key=recommendation_embeddings.content_key)");

  // Score a feed in shadow mode (candGood2 is local-only, not in external row -> should show up as a novel discovery!)
  const signals = recommendationSignals('nathan');
  const sections = [{
    id: 'recommended-for-you',
    title: 'Recommended for You',
    items: [candBad1, candGood1, candBad2],
  }];
  const scoredRows = standaloneRecommender.indexAndScoreFeed('nathan', sections, {
    signals,
    fusionScores: new Map([['Movie:301', 1.0], ['Movie:201', 0.8], ['Movie:302', 0.6]]),
    metadataSupport: new Map(),
    watchedItems: [watched1, watched2],
  });
  // Shadow mode must preserve exact baseline ordering
  assert.deepEqual(scoredRows[0].items.map(i => i.tmdbId), [301, 201, 302]);

  // Simulate impressions + 1 positive sustained watch + 2 settled negatives
  const now = Date.now();
  const originFor = (id: number) => scoredRows[0].items.find(i => i.tmdbId === id)!.recommendation!;
  standaloneRecommender.observeOutcome('nathan', 'Movie:201', originFor(201), 'impression', 0, now - 20 * 60_000);
  standaloneRecommender.observeOutcome('nathan', 'Movie:301', originFor(301), 'impression', 0, now - 20 * 60_000);
  standaloneRecommender.observeOutcome('nathan', 'Movie:302', originFor(302), 'impression', 0, now - 20 * 60_000);
  standaloneRecommender.observeOutcome('nathan', 'Movie:201', originFor(201), 'watch', 60, now - 18 * 60_000);
  standaloneRecommender.observeOutcome('nathan', 'Movie:201', originFor(201), 'watch', 60, now - 17 * 60_000);
  const settled = standaloneRecommender.processPendingNegatives(now, 10);
  assert.equal(settled, 2);

  // Seed cached TMDB, Trakt, MDBList, and Wikidata records so warm-start trains on all cached provider data
  db.exec(`CREATE TABLE IF NOT EXISTS provider_responses (key TEXT PRIMARY KEY, provider TEXT NOT NULL, identity TEXT NOT NULL, value TEXT NOT NULL, expires INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_evidence (content_key TEXT NOT NULL, source TEXT NOT NULL, observed INTEGER NOT NULL, expires INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(content_key, source))`);
  db.prepare('INSERT OR REPLACE INTO provider_responses VALUES(?,?,?,?,?)').run(
    'tmdb:cached-1', 'tmdb', 'id', JSON.stringify({ results: [{ id: 401, title: 'Cached TMDB Noir', release_date: '2023-05-01', genre_ids: [80, 53], overview: 'Cached TMDB movie overview with plenty of text.', vote_average: 7.9, original_language: 'en' }] }), future,
  );
  db.prepare('INSERT OR REPLACE INTO provider_responses VALUES(?,?,?,?,?)').run(
    'trakt:cached-1', 'trakt', 'id', JSON.stringify([{ movie: { ids: { tmdb: 402 }, title: 'Cached Trakt Indie', year: 2022, genres: ['drama'], rating: 8.1 } }]), future,
  );
  db.prepare('INSERT OR REPLACE INTO recommendation_evidence VALUES(?,?,?,?,?)').run(
    'Movie:101', 'mdblist', now, future, JSON.stringify({ critics: [{ source: 'tomatoes', score: 92, votes: 180 }] }),
  );
  db.prepare('INSERT OR REPLACE INTO recommendation_evidence VALUES(?,?,?,?,?)').run(
    'Movie:101', 'wikidata', now, future, JSON.stringify({ awards: 4, wikidataId: 'Q12345' }),
  );

  // Warm-start from viewing history + cached TMDB/Trakt/MDBList/Wikidata/MiniLM -> creates checkpoint and updates Two-Tower weights
  const warm = standaloneRecommender.warmStartProfile('nathan', now);
  assert.ok(warm.harvestedCatalog >= 2, 'should harvest cached TMDB + Trakt titles');
  assert.ok(warm.evidenceEnriched >= 1, 'should train with cached MDBList + Wikidata evidence');
  assert.ok(warm.embeddingsMatched >= 2, 'should train with cached MiniLM embeddings');
  assert.equal(warm.positivesUsed, 2);
  assert.ok(warm.negativesUsed >= 2);
  assert.ok(warm.updates > 0);
  assert.ok(warm.checkpointId.startsWith('ckpt_'));

  // Preview standalone Two-Tower retrieval without calling TMDB/Trakt: Sci-Fi picks must outrank Romcoms!
  const preview = standaloneRecommender.previewRetrieval('nathan', 4);
  assert.equal(preview.candidates.length, 4);
  assert.ok(['Movie:201', 'Movie:202'].includes(preview.candidates[0].contentKey));

  // Verify checkpoint rollback and JSONL dataset export
  const ckpt = standaloneRecommender.createCheckpoint('nathan', 'Pre-experiment');
  const rb = standaloneRecommender.rollbackToCheckpoint(ckpt.checkpointId);
  assert.equal(rb.ok, true);
  const jsonl = standaloneRecommender.exportDatasetJsonl(50);
  assert.ok(jsonl.split('\n').filter(Boolean).length >= 3);

  // Verify admin-only /api/v1/recommender endpoints (blocks kids with 403)
  const app = createApp();
  try {
    const adminTok = await createSession({ id: 'nathan', name: 'Nathan', admin: true }, 'web');
    const kidTok = await createSession({ id: 'kid-1', name: 'Kid', admin: false }, 'web');

    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/recommender', headers: { cookie: `homeflix_session=${adminTok}` } });
    assert.equal(statusRes.statusCode, 200);
    const statusJson = statusRes.json();
    assert.equal(statusJson.paramCount, 13882);
    assert.equal(statusJson.featureCount, 24);
    assert.ok(statusJson.dataset.catalogSize >= 6);

    const exportRes = await app.inject({ method: 'GET', url: '/api/v1/recommender?export=jsonl', headers: { cookie: `homeflix_session=${adminTok}` } });
    assert.equal(exportRes.statusCode, 200);
    assert.match(String(exportRes.headers['content-type']), /ndjson/);

    const stageRes = await app.inject({
      method: 'POST',
      url: '/api/v1/recommender',
      headers: { cookie: `homeflix_session=${adminTok}` },
      payload: { action: 'set-stage', stage: 'blended', blendWeight: 0.25 },
    });
    assert.equal(stageRes.statusCode,409);
    assert.match(stageRes.json().error,/Learning-only/);

    // Reset back to shadow
    await app.inject({
      method: 'POST',
      url: '/api/v1/recommender',
      headers: { cookie: `homeflix_session=${adminTok}` },
      payload: { action: 'set-stage', stage: 'shadow' },
    });

    const kidRes = await app.inject({ method: 'GET', url: '/api/v1/recommender?userId=kid-1', headers: { cookie: `homeflix_session=${kidTok}` } });
    assert.equal(kidRes.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('built-in zero-storage text encoder captures plot/genre similarity and shadows MiniLM without duplicating embedding rows', () => {
  const db = stateDatabase();
  const beforeRows = Number((db.prepare('SELECT COUNT(*) n FROM recommendation_embeddings').get() as { n: number }).n);

  const crimeA = encodeTextBuiltIn384({
    title: 'Detective Noir',
    overview: 'A gritty homicide detective investigates a serial killer across rainy London streets.',
    genres: ['Crime', 'Thriller'],
  });
  const crimeB = encodeTextBuiltIn384({
    title: 'London Murder Case',
    overview: 'An investigative detective tracks a serial killer through dark London alleys.',
    genres: ['Crime', 'Mystery'],
  });
  const cartoon = encodeTextBuiltIn384({
    title: 'Happy Puppies',
    overview: 'Animated puppies sing colorful songs at a sunny farm festival.',
    genres: ['Animation', 'Family'],
  });

  assert.equal(crimeA.length, 384);
  assert.ok(cosine(crimeA, crimeB) > 0.35, 'similar crime plots should score high similarity');
  assert.ok(cosine(crimeA, crimeB) > cosine(crimeA, cartoon) + 0.25, 'similar plots must beat unrelated cartoon');

  // Shadow comparison recorded during warm-start / feed scoring must NOT add any rows to recommendation_embeddings
  const status = standaloneRecommender.status();
  assert.ok(status.textEncoderShadow.length >= 1, 'text encoder shadow comparison should be recorded');
  assert.equal(
    Number((db.prepare('SELECT COUNT(*) n FROM recommendation_embeddings').get() as { n: number }).n),
    beforeRows,
    'built-in text encoder must not duplicate MiniLM rows in recommendation_embeddings',
  );
});

test('kids local retrieval uses verified per-profile certification, not genres', async () => {
  const { cachedCatalogCertification } = await import('@/lib/parental-ratings');
  const { catalogAllowedForProfile } = await import('@/recommender/retrieval');
  cachedCatalogCertification(991, 'movie');
  const db = stateDatabase();
  writeState('profiles', [{ id: 'young', name: 'Young', isKids: true, kidsRating: 'U' }, { id: 'older', name: 'Older', isKids: true, kidsRating: '12' }]);
  indexCatalogItems([{ id: 'tmdb-movie-991', tmdbId: 991, type: 'Movie', title: 'Adult animation', genres: ['Animation', 'Comedy'], overview: '', posterUrl: '', backdropUrl: '', source: 'tmdb', status: 'not_requested' }]);
  assert.equal(catalogAllowedForProfile('Movie:991', 'young'), false);
  db.prepare('INSERT OR REPLACE INTO parental_certifications VALUES(?,?,?)').run('movie:991', '12', Date.now() + 10000);
  assert.equal(catalogAllowedForProfile('Movie:991', 'young'), false);
  assert.equal(catalogAllowedForProfile('Movie:991', 'older'), true);
  db.prepare('UPDATE parental_certifications SET expires=0').run();
  assert.equal(catalogAllowedForProfile('Movie:991', 'older'), false);
});

test('real playback watch ticks train in the worker using immutable exposure features', async () => {
  const { recordLearningProgress } = await import('@/lib/recommendation-signals');
  const { loadModelV2 } = await import('@/recommender/registry');
  writeState('profiles', [{ id: 'session-test', name: 'Test', isKids: false }]);
  const movie = { id: 'tmdb-movie-98811', tmdbId: 98811, type: 'Movie' as const, title: 'Immutable pick', year: 2024,
    genres: ['Drama'], overview: '', source: 'tmdb' as const, status: 'not_requested' as const, posterUrl: '', backdropUrl: '' };
  const makeFeed = (score: number) => standaloneRecommender.indexAndScoreFeed('session-test', [{ id: 'recommended-for-you', title: 'Picks', items: [movie] }], {
    signals: recommendationSignals('session-test'), fusionScores: new Map([['Movie:98811', score]]), metadataSupport: new Map(),
  });
  const initial = makeFeed(1)[0].items[0];
  const db = stateDatabase();
  const first = db.prepare('SELECT features_json FROM recommender_exposures WHERE recommendation_id=?').get(initial.recommendation!.id) as {features_json:string};
  const second = makeFeed(0.1)[0].items[0];
  assert.notEqual(initial.recommendation!.id, second.recommendation!.id);
  const before = loadModelV2('session-test').updates;
  const start = Date.now() - 300000;
  const observation = { sessionId: 'actual-playback', recommendation: initial.recommendation };
  for (let tick = 0; tick <= 2; tick++) recordLearningProgress('session-test', movie, tick * 60, 7200, viewingContext(), start + tick * 60000, observation);
  assert.equal(loadModelV2('session-test').updates, before, 'API must not train synchronously');
  standaloneRecommender.processObservations(50);
  const summary = db.prepare('SELECT features_json,watch_seconds,sample_weight FROM recommender_events WHERE recommendation_id=?').get(initial.recommendation!.id) as {features_json:string;watch_seconds:number;sample_weight:number};
  assert.equal(summary.features_json, first.features_json);
  assert.equal(summary.watch_seconds, 120);
  assert.equal(summary.sample_weight, 0.85);
  assert.ok(loadModelV2('session-test').updates > before);
  const after = loadModelV2('session-test').updates;
  standaloneRecommender.processObservations(50);
  assert.equal(loadModelV2('session-test').updates, after, 'reprocessing must be idempotent');
  const count = (db.prepare('SELECT COUNT(*) n FROM recommender_observations').get() as {n:number}).n;
  standaloneRecommender.observeOutcome('wrong-profile', 'Movie:98811', initial.recommendation, 'complete');
  standaloneRecommender.observeOutcome('session-test', 'Movie:98811', {id:'unknown',rowId:'recommended-for-you'}, 'complete');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM recommender_observations').get() as {n:number}).n,count);
});

test('NDCG groups exposed candidates and uncertainty gates promotion; baseline is not a probability', async () => {
  const { summarizeRankingObservations, promotionGate } = await import('@/recommender/registry');
  const row = { profile_id:'metrics', context_json:JSON.stringify({feedId:'one'}),row_id:'row',created_at:Date.now(),v1_prob:0.5 };
  const metrics = summarizeRankingObservations([
    {...row,label:1,baseline_prob:0.9,v2_prob:0.8,baseline_rank:1,v2_rank:2},
    {...row,label:1,baseline_prob:0.7,v2_prob:0.9,baseline_rank:3,v2_rank:1},
    {...row,label:0,baseline_prob:0.8,v2_prob:0.1,baseline_rank:2,v2_rank:3},
  ]);
  assert.equal(metrics.v2Ndcg10,1);
  assert.ok(metrics.baselineNdcg10! < 1);
  assert.equal(metrics.opportunities,1);
  assert.equal(metrics.baselineBrier,null);
  assert.equal(promotionGate('session-test').eligible,false);
  for (const line of standaloneRecommender.exportDatasetJsonl(20).split('\n').filter(Boolean)) {
    const event=JSON.parse(line); assert.equal(event.kind,'observation'); assert.ok(event.model_version); assert.ok(event.feed_id);
  }
});

test('historical taste excludes target and future watches; provider dropout preserves local features', async () => {
  const { historicalSignals }=await import('@/recommender/training-data');
  const { extractFeatures24 }=await import('@/recommender/features');
  const { withoutProviderFeatures,PROVIDER_FEATURE_INDICES }=await import('@/recommender/model-v2');
  const base=recommendationSignals('session-test');
  const target={id:'tmdb-movie-771',tmdbId:771,title:'Future-only taste',type:'Movie' as const,genres:['Horror'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const};
  base.recentItems=[target];base.genreWeights.set('horror',100);
  const past=historicalSignals(base,[]);
  const features=extractFeatures24(target,{signals:past,fusionScore:0,maxFusionScore:1,sourceCount:0,metadataSupport:0,semanticMax:0,semanticMean:0,rowPosition:0,maxGenreWeight:1});
  assert.equal(features.genre,0);assert.equal(features.rewatchAffinity,0);
  const original=new Float32Array(24).fill(0.75);
  const masked=withoutProviderFeatures(original);
  for(const index of PROVIDER_FEATURE_INDICES)assert.equal(masked[index],0);
  assert.equal(masked[9],0.75);assert.equal(masked[1],0.75);assert.equal(original[0],0.75);
});

test('automatic training schedules all accounts/profiles once and keeps adult/kids priors isolated', async () => {
  const { loadProfileModelWithPrior }=await import('@/recommender/registry');
  writeState('profiles',[
    {id:'account-a-profile',historyUserId:'history-a',name:'A',isKids:false},
    {id:'account-b-profile',historyUserId:'history-b',name:'B',isKids:false},
    {id:'child-profile',historyUserId:'child-history',name:'Child',isKids:true,kidsRating:'PG'},
    {id:'cold-profile',name:'Cold',isKids:false},
  ]);
  for(const profile of ['history-a','history-b','child-history'])for(const id of [8891,8892])for(let tick=0;tick<2;tick++){
    recordRecommendationEvent(profile,{id:`tmdb-movie-${id}`,tmdbId:id,type:'Movie',title:'History',genres:['Family'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb',status:'not_requested'},'watch',viewingContext(),'','',60);
  }
  standaloneRecommender.scheduleProfileTraining();
  standaloneRecommender.scheduleProfileTraining();
  const jobs=stateDatabase().prepare("SELECT profile_id,COUNT(*) n FROM recommender_training_jobs WHERE state='queued' GROUP BY profile_id").all() as Array<{profile_id:string;n:number}>;
  for(const profile of ['history-a','history-b','child-history'])assert.equal(jobs.find(j=>j.profile_id===profile)?.n,1);
  assert.equal(jobs.some(j=>j.profile_id==='cold-profile'),false);
  assert.notEqual(loadProfileModelWithPrior('history-a').sharedId,loadProfileModelWithPrior('child-history').sharedId);
  assert.equal(standaloneRecommender.status().trainingOnly,true);
  assert.equal(standaloneRecommender.processTrainingJob(),true);
});

test('embedding loader rejects incompatible models, changed text and malformed vectors', async () => {
  const {loadLatestEmbeddings}=await import('@/recommender/retrieval');
  const item={id:'tmdb-movie-99921',tmdbId:99921,type:'Movie' as const,title:'Fingerprint',genres:['Drama'],overview:'A long enough description of a detective searching for answers.',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const};
  indexCatalogItems([item]);
  const db=stateDatabase();
  const hash=(db.prepare('SELECT embedding_hash FROM recommender_catalog WHERE content_key=?').get('Movie:99921') as {embedding_hash:string}).embedding_hash;
  const insert=(model:string,vector:number[])=>db.prepare('INSERT OR REPLACE INTO recommendation_embeddings VALUES(?,?,?,?,?)')
    .run('Movie:99921',model,hash,JSON.stringify(vector),Date.now()+100000);
  insert('incompatible-encoder',unitVec(384,1));
  assert.equal(loadLatestEmbeddings(['Movie:99921']).size,0);
  insert(SEMANTIC_ENCODER_VERSION,unitVec(384,1));
  assert.equal(loadLatestEmbeddings(['Movie:99921']).size,1);
  indexCatalogItems([{...item,overview:item.overview+' A completely different plot unfolds.'}]);
  assert.equal(loadLatestEmbeddings(['Movie:99921']).size,0);
});

test('model writes reject stale trainers and checkpoints restore optimizer state', async () => {
  const {loadModelV2,saveModelV2}=await import('@/recommender/registry');
  const first=loadModelV2('cas-profile'),stale=loadModelV2('cas-profile');
  first.updates++;first.adam.step=17;saveModelV2(first);
  stale.updates++;
  assert.throws(()=>saveModelV2(stale),/changed during training/);
  const checkpoint=standaloneRecommender.createCheckpoint('cas-profile');
  const next=loadModelV2('cas-profile');next.updates++;next.adam.step=99;saveModelV2(next);
  assert.equal(standaloneRecommender.rollbackToCheckpoint(checkpoint.checkpointId).ok,true);
  assert.equal(loadModelV2('cas-profile').adam.step,17);
  assert.equal(loadModelV2('cas-profile').updates,first.updates);
});

test('shared system boundary shadows related titles and automatic policy without changing their decisions', async () => {
  const {systemRecommender}=await import('@/recommender/system');
  const item=(id:number)=>({id:`tmdb-movie-${id}`,tmdbId:id,title:'Related pick',type:'Movie' as const,genres:['Drama'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const});
  const input=[item(99031),item(99032)];
  const related=await systemRecommender.related('account-b-profile',input,null);
  assert.deepEqual(related.map(i=>i.tmdbId),input.map(i=>i.tmdbId));
  assert.ok(related.every(i=>i.recommendation?.id));
  const db=stateDatabase();
  const before=(db.prepare('SELECT COUNT(*) n FROM recommender_observations').get() as {n:number}).n;
  systemRecommender.recordPolicyCandidate('history-b',related[0],1.5);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM recommender_observations').get() as {n:number}).n,before,'automatic choices are not user feedback');
});

test('training leases recover and a former owner cannot release the new lease',async()=>{
  const {claimTrainingLock,ownsTrainingLock,releaseTrainingLock}=await import('@/recommender/observations');
  const first=claimTrainingLock()!;assert.ok(first);assert.equal(claimTrainingLock(),undefined);
  stateDatabase().prepare('UPDATE recommender_training_lock SET expires=0').run();
  const second=claimTrainingLock()!;assert.ok(second);assert.notEqual(first,second);
  assert.equal(ownsTrainingLock(first),false);releaseTrainingLock(first);assert.equal(ownsTrainingLock(second),true);
  releaseTrainingLock(second);
});

test('AUC compares within each opportunity instead of unrelated score scales',async()=>{
  const {summarizeRankingObservations}=await import('@/recommender/registry');
  const item=(feedId:string,label:number,prob:number,rank:number)=>({profile_id:'auc',row_id:'row',context_json:JSON.stringify({feedId}),created_at:Date.now(),label,baseline_prob:prob,v1_prob:0,v2_prob:prob,baseline_rank:rank,v2_rank:rank});
  const metrics=summarizeRankingObservations([item('a',1,0.2,1),item('a',0,0.1,2),item('b',1,0.9,1),item('b',0,0.8,2)]);
  assert.equal(metrics.baselineAuc,1);assert.equal(metrics.v2Auc,1);assert.equal(metrics.v1Auc,null);
});

test('position-bias debiasing neutralizes rowPosition at inference while preserving observed rank in logs', async () => {
  const { loadModelV2 } = await import('@/recommender/registry');
  const db = stateDatabase();
  const profile = 'pos-bias-test';
  writeState('profiles', [{ id: profile, name: 'Position Bias' }]);
  const mk = (tmdbId: number) => ({
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie' as const,
    title: `Identical Title ${tmdbId}`,
    year: 2024,
    genres: ['Drama'],
    communityRating: 7.8,
    overview: 'Same overview text for position bias check.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const target = mk(71001);
  const fillers = Array.from({ length: 14 }, (_, i) => mk(71100 + i));
  const signals = recommendationSignals(profile);
  const fusion = new Map<string, number>([[`Movie:${target.tmdbId}`, 0.5], ...fillers.map(f => [`Movie:${f.tmdbId}`, 0.5] as [string, number])]);

  const feed1 = standaloneRecommender.indexAndScoreFeed(profile, [{ id: 'recommended-for-you', title: 'Picks', items: [target, ...fillers] }], {
    signals, fusionScores: fusion, metadataSupport: new Map(), evaluateLocal: false,
  });
  const feed15 = standaloneRecommender.indexAndScoreFeed(profile, [{ id: 'recommended-for-you', title: 'Picks', items: [...fillers, target] }], {
    signals, fusionScores: fusion, metadataSupport: new Map(), evaluateLocal: false,
  });
  const rec1 = feed1[0].items[0].recommendation!;
  const rec15 = feed15[0].items[14].recommendation!;
  const exp1 = db.prepare('SELECT features_json, v2_prob FROM recommender_exposures WHERE recommendation_id=?').get(rec1.id) as { features_json: string; v2_prob: number };
  const exp15 = db.prepare('SELECT features_json, v2_prob FROM recommender_exposures WHERE recommendation_id=?').get(rec15.id) as { features_json: string; v2_prob: number };
  const f1 = JSON.parse(exp1.features_json) as number[];
  const f15 = JSON.parse(exp15.features_json) as number[];

  assert.ok(f1[16] > f15[16], 'logged rowPosition feature must retain true slot position');
  assert.ok(Math.abs(exp1.v2_prob - exp15.v2_prob) < 1e-6, `serve-time prob must not depend on baseline slot (got ${exp1.v2_prob} vs ${exp15.v2_prob})`);
  assert.ok(loadModelV2(profile).weights.wideW[16] !== 0);
});

test('multi-interest Two-Tower scoring matches orthogonal taste cluster #2 over unrelated title', () => {
  const db = stateDatabase();
  const profile = 'multi-interest-test';
  writeState('profiles', [{ id: profile, name: 'Multi Interest' }]);
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_embeddings (
    content_key TEXT NOT NULL, model TEXT NOT NULL, text_hash TEXT NOT NULL, vector TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(content_key, model))`);
  const future = Date.now() + 7 * 86_400_000;
  const mk = (tmdbId: number, title: string, genres: string[]) => ({
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie' as const,
    title,
    year: 2024,
    genres,
    communityRating: 7.5,
    overview: 'A rich plot overview with plenty of characters for semantic embedding testing.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const wA1 = mk(72001, 'Space Epic 1', ['Science Fiction']);
  const wA2 = mk(72002, 'Space Epic 2', ['Science Fiction']);
  const wB1 = mk(72003, 'Jazz Doc 1', ['Documentary']);
  const wB2 = mk(72004, 'Jazz Doc 2', ['Documentary']);
  const candB = mk(72010, 'Blues Documentary', ['Documentary']);
  const candUnrel = mk(72011, 'Slasher Horror', ['Horror']);
  indexCatalogItems([wA1, wA2, wB1, wB2, candB, candUnrel]);

  const setEmb = (key: string, peak: number) => {
    const hash = (db.prepare('SELECT embedding_hash FROM recommender_catalog WHERE content_key=?').get(key) as { embedding_hash: string }).embedding_hash;
    db.prepare('INSERT OR REPLACE INTO recommendation_embeddings VALUES(?,?,?,?,?)').run(key, SEMANTIC_ENCODER_VERSION, hash, JSON.stringify(unitVec(EMB_IN_DIM, peak)), future);
  };
  setEmb('Movie:72001', 10);
  setEmb('Movie:72002', 10);
  setEmb('Movie:72003', 150);
  setEmb('Movie:72004', 150);
  setEmb('Movie:72010', 150);
  setEmb('Movie:72011', 280);

  for (const w of [wA1, wA2, wB1, wB2]) {
    for (let i = 0; i < 3; i++) recordRecommendationEvent(profile, w, 'watch', viewingContext(), '', '', 60);
  }
  const scored = standaloneRecommender.indexAndScoreFeed(profile, [{ id: 'recommended-for-you', title: 'Picks', items: [candUnrel, candB] }], {
    signals: recommendationSignals(profile),
    fusionScores: new Map([['Movie:72010', 0.5], ['Movie:72011', 0.5]]),
    metadataSupport: new Map(),
    watchedItems: [wA1, wA2, wB1, wB2],
  });
  const idB = scored[0].items.find(i => i.tmdbId === 72010)!.recommendation!.id;
  const idU = scored[0].items.find(i => i.tmdbId === 72011)!.recommendation!.id;
  const pB = (db.prepare('SELECT v2_prob FROM recommender_exposures WHERE recommendation_id=?').get(idB) as { v2_prob: number }).v2_prob;
  const pU = (db.prepare('SELECT v2_prob FROM recommender_exposures WHERE recommendation_id=?').get(idU) as { v2_prob: number }).v2_prob;
  assert.ok(pB > pU + 0.05, `cluster #2 match (${pB}) should substantially outscore unrelated item (${pU})`);
});

test('same-opportunity skipped-above hard-negative BPR raises watched-over-skipped margin and detects quick bounces', async () => {
  const { loadModelV2 } = await import('@/recommender/registry');
  const db = stateDatabase();
  const profile = 'bpr-bounce-test';
  writeState('profiles', [{ id: profile, name: 'BPR Bounce' }]);
  const mk = (tmdbId: number, genres: string[], rating: number) => ({
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie' as const,
    title: `BPR Title ${tmdbId}`,
    year: 2024,
    genres,
    communityRating: rating,
    overview: 'Plot summary for pairwise BPR ranking and quick bounce testing.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const skippedTop = mk(73001, ['Comedy'], 6.5);
  const bounceItem = mk(73002, ['Action'], 6.8);
  const watchedLow = mk(73003, ['Thriller'], 8.6);
  const passiveMiss = mk(73004, ['Horror'], 6.1);

  const feed = standaloneRecommender.indexAndScoreFeed(profile, [{ id: 'recommended-for-you', title: 'Picks', items: [skippedTop, bounceItem, watchedLow, passiveMiss] }], {
    signals: recommendationSignals(profile),
    fusionScores: new Map([['Movie:73001', 0.9], ['Movie:73002', 0.7], ['Movie:73003', 0.4], ['Movie:73004', 0.2]]),
    metadataSupport: new Map(),
    evaluateLocal: false,
  });
  const origOf = (tmdbId: number) => feed[0].items.find(i => i.tmdbId === tmdbId)!.recommendation!;
  const beforeModel = loadModelV2(profile);
  const fSkipped = new Float32Array(JSON.parse((db.prepare('SELECT features_json FROM recommender_exposures WHERE recommendation_id=?').get(origOf(73001).id) as { features_json: string }).features_json));
  const fWatched = new Float32Array(JSON.parse((db.prepare('SELECT features_json FROM recommender_exposures WHERE recommendation_id=?').get(origOf(73003).id) as { features_json: string }).features_json));
  const beforeMargin = forwardV2(beforeModel.weights, fWatched).logit - forwardV2(beforeModel.weights, fSkipped).logit;

  const now = Date.now();
  standaloneRecommender.observeOutcome(profile, 'Movie:73001', origOf(73001), 'impression', 0, now - 20 * 60_000);
  standaloneRecommender.observeOutcome(profile, 'Movie:73002', origOf(73002), 'play', 0, now - 20 * 60_000);
  standaloneRecommender.observeOutcome(profile, 'Movie:73002', origOf(73002), 'watch', 30, now - 19 * 60_000); // quick bounce <90s
  standaloneRecommender.observeOutcome(profile, 'Movie:73003', origOf(73003), 'watch', 60, now - 18 * 60_000);
  standaloneRecommender.observeOutcome(profile, 'Movie:73003', origOf(73003), 'watch', 60, now - 17 * 60_000);
  standaloneRecommender.observeOutcome(profile, 'Movie:73004', origOf(73004), 'impression', 0, now - 20 * 60_000);

  standaloneRecommender.processObservations(25);
  const afterModel = loadModelV2(profile);
  const afterMargin = forwardV2(afterModel.weights, fWatched).logit - forwardV2(afterModel.weights, fSkipped).logit;
  assert.ok(afterMargin > beforeMargin, `watched-over-skipped margin should increase (${beforeMargin} -> ${afterMargin})`);

  // Settle unclicked impressions and quick bounce (note: watch 30s has settled=0 because weight < 0.85)
  standaloneRecommender.processPendingNegatives(now, 10);
  const bounceRow = db.prepare('SELECT label, sample_weight FROM recommender_events WHERE recommendation_id=?').get(origOf(73002).id) as { label: number; sample_weight: number };
  const passiveRow = db.prepare('SELECT label, sample_weight FROM recommender_events WHERE recommendation_id=?').get(origOf(73004).id) as { label: number; sample_weight: number };
  assert.equal(bounceRow.label, 0);
  assert.equal(bounceRow.sample_weight, 0.25, 'quick bounce (<90s) should settle with 0.25 negative weight');
  assert.equal(passiveRow.label, 0);
  assert.equal(passiveRow.sample_weight, 0.06, 'passive unclicked impression should settle with 0.06 negative weight');
});

test('calibrated warm-start uses explicit likes/dislikes and avoids saturating probabilities near 1.0', async () => {
  const { setTitleRating } = await import('@/lib/recommendation-signals');
  const { loadModelV2 } = await import('@/recommender/registry');
  const { extractFeatures24 } = await import('@/recommender/features');
  const { featuresToArray } = await import('@/recommender/model-v2');
  const profile = 'warm-cal-test';
  writeState('profiles', [{ id: profile, name: 'Warm Cal' }]);
  const mk = (tmdbId: number, genres: string[], type: 'Movie' | 'Series' = 'Movie') => ({
    id: `tmdb-${type === 'Series' ? 'tv' : 'movie'}-${tmdbId}`,
    tmdbId,
    type,
    title: `Cal Title ${tmdbId}`,
    year: 2023,
    genres,
    communityRating: 7.5,
    overview: 'Overview text for calibrated warm-start testing.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const w1 = mk(74001, ['Drama', 'Crime']);
  const w2 = mk(74002, ['Drama', 'Thriller']);
  const disliked = mk(74003, ['Horror']);
  const loved = mk(74004, ['Science Fiction']);
  const fillerNegs = Array.from({ length: 10 }, (_, i) => mk(74100 + i, ['Comedy'], i % 2 === 0 ? 'Movie' : 'Series'));
  for (const w of [w1, w2]) {
    for (let i = 0; i < 3; i++) recordRecommendationEvent(profile, w, 'watch', viewingContext(), '', '', 60);
  }
  setTitleRating(profile, disliked, -1);
  setTitleRating(profile, loved, 2);
  indexCatalogItems([w1, w2, disliked, loved, ...fillerNegs]);

  const res = standaloneRecommender.warmStartProfile(profile, Date.now());
  assert.ok(res.positivesUsed >= 3, 'warm-start should include loved explicit rating');
  const model = loadModelV2(profile);
  const sig = recommendationSignals(profile);
  const f = featuresToArray(extractFeatures24(mk(74999, ['Drama']), {
    signals: sig, fusionScore: 0.5, maxFusionScore: 1, sourceCount: 1, metadataSupport: 0.2, semanticMax: 0.5, semanticMean: 0.3, rowPosition: 0, maxGenreWeight: 5,
  }));
  const prob = forwardV2(model.weights, f).prob;
  assert.ok(prob > 0.05 && prob < 0.95, `warm-started probability should remain calibrated (got ${prob})`);
});

test('multi-cluster balanced retrieval applies fatigue decay and respects per-cluster caps', async () => {
  const { retrieveTopKLocal } = await import('@/recommender/retrieval');
  const db = stateDatabase();
  const profile = 'balanced-retrieval-test';
  writeState('profiles', [{ id: profile, name: 'Balanced Retrieval' }]);
  const future = Date.now() + 7 * 86_400_000;
  const mk = (tmdbId: number, genres: string[], rating = 7.5) => ({
    id: `tmdb-movie-${tmdbId}`,
    tmdbId,
    type: 'Movie' as const,
    title: `Ret ${tmdbId}`,
    year: 2024,
    genres,
    communityRating: rating,
    overview: 'A detailed plot overview for balanced multi-cluster retrieval test.',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const seedA = mk(75001, ['Sci-Fi']);
  const seedB = mk(75002, ['Documentary']);
  const candsA = Array.from({ length: 6 }, (_, i) => mk(75100 + i, ['Sci-Fi'], 8.2));
  const candsB = Array.from({ length: 3 }, (_, i) => mk(75200 + i, ['Documentary'], 8.0));
  indexCatalogItems([seedA, seedB, ...candsA, ...candsB]);
  const setEmb = (key: string, peak: number) => {
    const hash = (db.prepare('SELECT embedding_hash FROM recommender_catalog WHERE content_key=?').get(key) as { embedding_hash: string }).embedding_hash;
    db.prepare('INSERT OR REPLACE INTO recommendation_embeddings VALUES(?,?,?,?,?)').run(key, SEMANTIC_ENCODER_VERSION, hash, JSON.stringify(unitVec(EMB_IN_DIM, peak)), future);
  };
  setEmb('Movie:75001', 10);
  setEmb('Movie:75002', 180);
  for (const c of candsA) setEmb(`Movie:${c.tmdbId}`, 10);
  for (const c of candsB) setEmb(`Movie:${c.tmdbId}`, 180);

  const signals = recommendationSignals(profile);
  signals.recentItems = [seedA, seedB];
  signals.ignored.set('Movie:75100', 8);
  const w = createInitialWeights(profile, false);
  const result = retrieveTopKLocal(signals, w, { limit: 5, profileId: profile });
  const keys = result.candidates.map(c => c.contentKey);
  const fromB = keys.filter(k => k.startsWith('Movie:7520')).length;
  assert.ok(fromB >= 1, 'multi-cluster cap must preserve representation from cluster B');
  const fatigued = result.candidates.find(c => c.contentKey === 'Movie:75100');
  const fresh = result.candidates.find(c => c.contentKey === 'Movie:75101');
  if (fatigued && fresh) {
    assert.ok(fresh.towerScore > fatigued.towerScore, 'fatigued item must score below identical fresh item');
  }
});

test('rerankLearnedRow applies MMR diversity, impression fatigue, and controlled exploration without disturbing slot #1', async () => {
  const { rerankLearnedRow } = await import('@/recommender/ranking');
  const mk = (id: number, title: string, genres: string[]) => ({
    id: `tmdb-movie-${id}`,
    tmdbId: id,
    type: 'Movie' as const,
    title,
    genres,
    year: 2024,
    communityRating: 8.0,
    overview: '',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  });
  const items = [
    mk(1, 'Mission Impossible One', ['Action', 'Thriller']),
    mk(2, 'Mission Impossible Two', ['Action', 'Thriller']),
    mk(3, 'Mission Impossible Three', ['Action', 'Thriller']),
    mk(4, 'Quiet Drama Film', ['Drama']),
    mk(5, 'Fatigued Action Hit', ['Action', 'Thriller']),
    mk(6, 'Fresh Mystery Gem', ['Mystery', 'Crime']),
    mk(7, 'Documentary Study', ['Documentary']),
  ];
  const probs = new Map<string, number>([
    ['tmdb-movie-1', 0.90],
    ['tmdb-movie-2', 0.89],
    ['tmdb-movie-3', 0.88],
    ['tmdb-movie-4', 0.84],
    ['tmdb-movie-5', 0.87],
    ['tmdb-movie-6', 0.78],
    ['tmdb-movie-7', 0.76],
  ]);
  const row = { id: 'recommended-for-you', title: 'For You', items };
  const reranked = rerankLearnedRow(row, probs, i => i.id, 1, {
    ignored: new Map([['tmdb-movie-5', 10]]),
    exposureCounts: new Map([
      ['tmdb-movie-1', 50], ['tmdb-movie-2', 50], ['tmdb-movie-3', 50],
      ['tmdb-movie-4', 50], ['tmdb-movie-5', 50], ['tmdb-movie-6', 0], ['tmdb-movie-7', 50],
    ]),
    variant: 'explore',
    enableExploration: true,
  });
  assert.equal(reranked.items[0].id, 'tmdb-movie-1', 'slot #1 must remain pure exploitation');
  assert.equal(reranked.items[1].id, 'tmdb-movie-4', 'MMR should diversify slot #2 away from identical franchise/genres');
  const idxFatigued = reranked.items.findIndex(i => i.id === 'tmdb-movie-5');
  assert.ok(idxFatigued >= 4, `fatigued item should be demoted (got index ${idxFatigued})`);
  assert.equal(reranked.items[4].id, 'tmdb-movie-6', 'unexplored high-potential item should win exploration slot #5');
});

test('extractFeatures24 incorporates peopleWeights, negative genre penalties, and context.language', async () => {
  const { extractFeatures24 } = await import('@/recommender/features');
  const sig = recommendationSignals('feat-test', { period: 'evening', device: 'desktop', language: 'ja-JP' });
  sig.genreWeights.set('drama', 10);
  sig.genreWeights.set('horror', -8);
  sig.peopleWeights.set('christopher nolan', 10);
  const itemA = {
    id: 'tmdb-movie-76001',
    tmdbId: 76001,
    type: 'Movie' as const,
    title: 'Nolan Drama',
    year: 2025,
    genres: ['Drama'],
    director: 'Christopher Nolan',
    originalLanguage: 'ja',
    overview: '',
    posterUrl: '',
    backdropUrl: '',
    source: 'tmdb' as const,
    status: 'not_requested' as const,
  };
  const itemB = {
    ...itemA,
    id: 'tmdb-movie-76002',
    tmdbId: 76002,
    genres: ['Drama', 'Horror'],
    director: 'Unknown Person',
    originalLanguage: 'fr',
  };
  const fA = extractFeatures24(itemA, {
    signals: sig, fusionScore: 0.5, maxFusionScore: 1, sourceCount: 1, metadataSupport: 0, semanticMax: 0, semanticMean: 0, rowPosition: 1, maxGenreWeight: 10,
  });
  const fB = extractFeatures24(itemB, {
    signals: sig, fusionScore: 0.5, maxFusionScore: 1, sourceCount: 1, metadataSupport: 0, semanticMax: 0, semanticMean: 0, rowPosition: 1, maxGenreWeight: 10,
  });
  assert.ok(fA.castCreator > 0.5 && fB.castCreator === 0, 'peopleWeights must drive castCreator');
  assert.ok(fA.genre > fB.genre, 'negative genre weight must penalize horror-tagged item');
  assert.equal(fA.languageMatch, 1, 'context.language must match originalLanguage');
  assert.equal(fB.languageMatch, 0);
});
