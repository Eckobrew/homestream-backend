import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = mkdtempSync(join(tmpdir(), 'homestream-netflix-suite-'));
const prevDir = process.env.DATA_DIR;
const prevLlmUrl = process.env.RECOMMENDER_LLM_URL;
const prevLlmModel = process.env.RECOMMENDER_LLM_MODEL;
const prevHostFile = process.env.HOMESTREAM_HOST_TELEMETRY_FILE;
process.env.DATA_DIR = dir;

const { closeStateDatabases, stateDatabase, writeState } = await import('@/state/database');
const {
  collaborativeScoresForKeys,
  collaborativeStats,
  refreshLocalCollaborativeGraph,
  retrieveCollaborativeCandidates,
  saveCollaborativeNeighbors,
} = await import('@/recommender/collaborative');
const { buildSequenceProfile, scoreSequenceFit } = await import('@/recommender/sequence');
const {
  buildDynamicMicroRows,
  computeCalibratedMatchPercentages,
  rerankLearnedRows2D,
  selectPersonalizedHero,
} = await import('@/recommender/slate');
const { checkHostHeadroom, hostGuardStatus } = await import('@/recommender/host-guard');
const { getProfileLlmAdjustments, getTitleVibes, runLlmCriticForProfile, warmLlmVibeStep } = await import('@/recommender/llm-critic');
const { indexCatalogItems } = await import('@/recommender/retrieval');
const { semanticText, releaseIdleSemanticModel } = await import('@/lib/recommendation-semantic');
const { personalisedArtwork } = await import('@/lib/recommendation-artwork');
const { recordRecommendationEvent, recommendationSignals, setTitleRating, viewingContext } = await import('@/lib/recommendation-signals');
const { standaloneRecommender } = await import('@/recommender/engine');
const { TmdbClient } = await import('@/lib/tmdb');
import type { MediaItem } from '@/types';

test.after(() => {
  closeStateDatabases();
  if (prevDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prevDir;
  if (prevLlmUrl === undefined) delete process.env.RECOMMENDER_LLM_URL; else process.env.RECOMMENDER_LLM_URL = prevLlmUrl;
  if (prevLlmModel === undefined) delete process.env.RECOMMENDER_LLM_MODEL; else process.env.RECOMMENDER_LLM_MODEL = prevLlmModel;
  if (prevHostFile === undefined) delete process.env.HOMESTREAM_HOST_TELEMETRY_FILE; else process.env.HOMESTREAM_HOST_TELEMETRY_FILE = prevHostFile;
  rmSync(dir, { recursive: true, force: true });
});

const mkMovie = (tmdbId: number, title: string, genres: string[], extra: Partial<MediaItem> = {}): MediaItem => ({
  id: `tmdb-movie-${tmdbId}`,
  tmdbId,
  type: 'Movie',
  title,
  year: 2023,
  genres,
  overview: 'A richly detailed plot overview with well over forty characters for testing purposes.',
  communityRating: 8.0,
  posterUrl: '/poster.jpg',
  backdropUrl: '/backdrop.jpg',
  source: 'tmdb',
  status: 'not_requested',
  ...extra,
});

function unitVec(dim: number, peak: number): number[] {
  const v = new Array<number>(dim).fill(0);
  v[peak % dim] = 0.85;
  v[(peak + 13) % dim] = 0.52678268764;
  return v;
}

function writeTelemetry(filePath: string, overrides: Record<string, unknown> = {}) {
  const snap = {
    observedAt: Date.now(),
    cpuCount: 16,
    cpuPercent: 18,
    load1: 1.5,
    load5: 1.2,
    memTotalBytes: 64 * 1024 ** 3,
    memAvailableBytes: 28 * 1024 ** 3,
    effectiveAvailableBytes: 32 * 1024 ** 3,
    memUsedPercent: 50,
    swapUsedBytes: 0,
    cpuPsiAvg10: 0.2,
    memPsiAvg10: 0.1,
    ...overrides,
  };
  writeFileSync(filePath, JSON.stringify(snap));
  return snap;
}

test('collaborative EASE^R engine scores neighbors, enforces fatigue and kids certification, and refreshes local graph', () => {
  const db = stateDatabase();
  writeState('profiles', [
    { id: 'cf-adult', name: 'Adult', isKids: false },
    { id: 'cf-kid', name: 'Kid', isKids: true, kidsRating: 'PG' },
  ]);
  const seed = mkMovie(5001, 'Severance-Like', ['Thriller', 'Sci-Fi']);
  const nbrGood = mkMovie(5002, 'Devs-Like', ['Thriller', 'Sci-Fi']);
  const nbrFatigued = mkMovie(5003, 'Fatigued Pick', ['Thriller']);
  const nbrAdultOnly = mkMovie(5004, 'Mature Thriller', ['Thriller']);
  indexCatalogItems([seed, nbrGood, nbrFatigued, nbrAdultOnly]);

  db.exec('CREATE TABLE IF NOT EXISTS parental_certifications (content_key TEXT PRIMARY KEY, rating TEXT NOT NULL, expires INTEGER NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO parental_certifications VALUES(?,?,?)').run('movie:5002', 'PG', Date.now() + 60_000);
  db.prepare('INSERT OR REPLACE INTO parental_certifications VALUES(?,?,?)').run('movie:5004', '18', Date.now() + 60_000);

  saveCollaborativeNeighbors('movielens_ease', [
    { sourceKey: 'Movie:5001', targetKey: 'Movie:5002', weight: 0.45 },
    { sourceKey: 'Movie:5001', targetKey: 'Movie:5003', weight: 0.45 },
    { sourceKey: 'Movie:5001', targetKey: 'Movie:5004', weight: 0.50 },
  ]);

  const adultSig = recommendationSignals('cf-adult');
  adultSig.recentItems = [seed];
  adultSig.ignored.set('Movie:5003', 8);

  const scores = collaborativeScoresForKeys(adultSig, ['Movie:5002', 'Movie:5003', 'Movie:5004']);
  assert.ok((scores.get('Movie:5002')?.score || 0) > 0.2);
  assert.deepEqual(scores.get('Movie:5002')?.becauseOf, ['Movie:5001']);

  const cands = retrieveCollaborativeCandidates(adultSig, { limit: 10 });
  const goodC = cands.find(c => c.contentKey === 'Movie:5002')!;
  const fatC = cands.find(c => c.contentKey === 'Movie:5003')!;
  assert.ok(goodC.cfScore > fatC.cfScore, 'fatigued CF candidate must score lower');

  // Kids retrieval must fail closed on uncertified (5003) and 18-rated (5004) titles
  const kidSig = recommendationSignals('cf-kid');
  kidSig.recentItems = [seed];
  const kidCands = retrieveCollaborativeCandidates(kidSig, { limit: 10, isKids: true, profileId: 'cf-kid' });
  assert.deepEqual(kidCands.map(c => c.contentKey), ['Movie:5002']);

  // Refresh local graph from watch baskets
  for (const p of ['p1', 'p2']) {
    for (const m of [seed, nbrGood]) {
      for (let i = 0; i < 3; i++) recordRecommendationEvent(p, m, 'watch', viewingContext(), '', '', 60);
    }
  }
  const localStats = refreshLocalCollaborativeGraph();
  assert.ok(localStats.edges >= 2);
  assert.ok(collaborativeStats().movielensEdges >= 3);
  assert.ok(collaborativeStats().localEdges >= 2);
});

test('offline Python scripts/build-cf-ease.py computes real EASE^R neighbors into SQLite', () => {
  const mlDir = mkdtempSync(join(tmpdir(), 'ml-synth-'));
  const dbPath = join(mlDir, 'cf-test.sqlite');
  try {
    writeFileSync(
      join(mlDir, 'links.csv'),
      'movieId,imdbId,tmdbId\n1,0001,1001\n2,0002,1002\n3,0003,1003\n4,0004,1004\n',
    );
    const lines = ['userId,movieId,rating,timestamp'];
    for (let u = 1; u <= 20; u++) {
      // Users 1-10 love movies 1 & 2; users 11-20 love movies 3 & 4
      if (u <= 10) {
        lines.push(`${u},1,5.0,100`);
        lines.push(`${u},2,4.5,101`);
      } else {
        lines.push(`${u},3,5.0,100`);
        lines.push(`${u},4,4.5,101`);
      }
    }
    writeFileSync(join(mlDir, 'ratings.csv'), lines.join('\n') + '\n');

    const out = execFileSync(
      'python3',
      [
        join(process.cwd(), 'scripts/build-cf-ease.py'),
        '--movielens-dir', mlDir,
        '--sqlite', dbPath,
        '--min-ratings', '5',
        '--min-rating', '3.5',
        '--lambda', '2.0',
        '--top-k', '3',
      ],
      { encoding: 'utf8' },
    );
    const summary = JSON.parse(out.trim()) as { items: number; edges: number };
    assert.equal(summary.items, 4);
    assert.ok(summary.edges >= 4);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const topFor1 = db.prepare(
        "SELECT target_key, weight FROM recommender_cf_neighbors WHERE source='movielens_ease' AND source_key='Movie:1001' ORDER BY weight DESC LIMIT 1",
      ).get() as { target_key: string; weight: number };
      assert.equal(topFor1.target_key, 'Movie:1002');
      assert.ok(topFor1.weight > 0.1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(mlDir, { recursive: true, force: true });
  }
});

test('sequence model learns chronological transitions, device/period context fit, and causal attention vector', () => {
  const profile = 'seq-profile';
  const thriller = mkMovie(6001, 'Heavy Thriller', ['Thriller'], { durationMinutes: 130 });
  const comedy = mkMovie(6002, 'Crisp Comedy', ['Comedy'], { durationMinutes: 88 });
  const thriller2 = mkMovie(6003, 'Dark Thriller', ['Thriller'], { durationMinutes: 125 });
  const mobileCtx = { period: 'night' as const, device: 'mobile' as const, language: 'en' };

  const tvCtx = { period: 'evening' as const, device: 'tv' as const, language: 'en' };
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    recordRecommendationEvent(profile, thriller, 'watch', tvCtx, '', '', 60);
    recordRecommendationEvent(profile, comedy, 'watch', mobileCtx, '', '', 60);
    recordRecommendationEvent(profile, thriller2, 'watch', tvCtx, '', '', 60);
  }
  // Ensure strict chronological order: thriller -> comedy -> thriller2
  stateDatabase().prepare('UPDATE recommendation_activity SET viewed_at=? WHERE profile_id=? AND content_key=?').run(now - 30_000, profile, 'Movie:6001');
  stateDatabase().prepare('UPDATE recommendation_activity SET viewed_at=? WHERE profile_id=? AND content_key=?').run(now - 20_000, profile, 'Movie:6002');
  stateDatabase().prepare('UPDATE recommendation_activity SET viewed_at=? WHERE profile_id=? AND content_key=?').run(now - 10_000, profile, 'Movie:6003');
  const sig = recommendationSignals(profile, mobileCtx);
  sig.recentItems = [thriller2, comedy, thriller];

  const embeddings = new Map<string, number[]>([
    ['Movie:6001', unitVec(384, 5)],
    ['Movie:6002', unitVec(384, 40)],
    ['Movie:6003', unitVec(384, 5)],
    ['Movie:6004', unitVec(384, 40)],
    ['Movie:6005', unitVec(384, 200)],
  ]);
  const seq = buildSequenceProfile(profile, sig, embeddings);
  assert.ok(seq.attentionVector && seq.attentionVector.length === 384);
  assert.ok(seq.nextGenreProbs.get('comedy')! > 0);
  assert.ok(seq.contextGenreBoosts.get('comedy')! > 0.5);

  const goodCand = mkMovie(6004, 'Late Night Comedy', ['Comedy'], { durationMinutes: 85 });
  const badCand = mkMovie(6005, 'Long Historical Epic', ['History'], { durationMinutes: 180 });
  const goodFit = scoreSequenceFit(goodCand, seq, embeddings.get('Movie:6004'));
  const badFit = scoreSequenceFit(badCand, seq, embeddings.get('Movie:6005'));
  assert.ok(goodFit.score > badFit.score + 0.3, `context+transition match (${goodFit.score}) should beat mismatch (${badFit.score})`);
  assert.ok(goodFit.reason);
});

test('slate module calibrates match %, creates metadata-backed micro-rows, ranks 2D rows, and diversifies personalized hero', () => {
  // 1. Calibrated match percentages
  const matches = computeCalibratedMatchPercentages([
    { key: 'low', rawScore: 0.1 },
    { key: 'mid', rawScore: 0.5 },
    { key: 'high', rawScore: 0.9 },
  ]);
  assert.ok(matches.get('high')! > matches.get('mid')! && matches.get('mid')! > matches.get('low')!);
  assert.ok(matches.get('low')! >= 55 && matches.get('high')! <= 99);

  // 2. Dynamic micro-rows (creator + decade + context + hidden gems)
  const sig = recommendationSignals('slate-user', { period: 'night', device: 'mobile', language: 'en' });
  sig.peopleWeights.set('denis villeneuve', 8);
  sig.genreWeights.set('science fiction', 10);
  sig.recentItems = [mkMovie(7000, 'Blade Runner 2049', ['Science Fiction'], { year: 2017 })];
  const ranked = Array.from({ length: 6 }, (_, i) => mkMovie(7010 + i, `Sci-Fi ${i}`, ['Science Fiction'], {
    year: 2015, director: 'Denis Villeneuve', durationMinutes: 90,
  }));
  const microAdult = buildDynamicMicroRows(ranked, sig, { isKids: false, cfItems: ranked.slice(0, 5) });
  assert.ok(microAdult.some(r => r.title === 'More from Denis Villeneuve'));
  assert.ok(microAdult.some(r => r.title === '2010s Science Fiction Picks'));
  assert.ok(microAdult.some(r => r.title === 'Quick Picks Under 95 Minutes'));
  assert.ok(microAdult.some(r => r.title === 'Hidden Gems for Your Taste'));

  // 3. 2D row ranking keeps recommended-for-you pinned and floats higher-scoring rows up
  const lowRow = { id: 'recommended-genre-low', title: 'Low', items: [mkMovie(1, 'L1', ['Drama']), mkMovie(2, 'L2', ['Drama'])] };
  const highRow = { id: 'recommended-genre-high', title: 'High', items: [mkMovie(3, 'H1', ['Comedy']), mkMovie(4, 'H2', ['Comedy'])] };
  const anchorRow = { id: 'recommended-for-you', title: 'For You', items: [mkMovie(5, 'A1', ['Sci-Fi']), mkMovie(6, 'A2', ['Sci-Fi'])] };
  const scoreMap = new Map([
    ['recommended-genre-low', new Map([['Movie:1', 0.2], ['Movie:2', 0.1]])],
    ['recommended-genre-high', new Map([['Movie:3', 0.95], ['Movie:4', 0.90]])],
    ['recommended-for-you', new Map([['Movie:5', 0.8], ['Movie:6', 0.7]])],
  ]);
  const ordered = rerankLearnedRows2D([lowRow, highRow, anchorRow], scoreMap, i => `Movie:${i.tmdbId}`);
  assert.equal(ordered[0].id, 'recommended-for-you');
  assert.equal(ordered[1].id, 'recommended-genre-high');

  // 4. Personalized hero picks high-taste playable items and diversifies genres/franchises
  const heroPool = [
    mkMovie(8001, 'Dune Messiah One', ['Science Fiction'], { source: 'native', matchPercentage: 98 }),
    mkMovie(8002, 'Dune Messiah Two', ['Science Fiction'], { source: 'native', matchPercentage: 97 }),
    mkMovie(8003, 'Fatigued Title', ['Drama'], { source: 'native', matchPercentage: 99 }),
    mkMovie(8004, 'Cozy Comedy', ['Comedy'], { source: 'native', matchPercentage: 90 }),
    mkMovie(8005, 'Mystery Series', ['Mystery'], { type: 'Series', source: 'native', matchPercentage: 89 }),
  ];
  sig.ignored.set('Movie:8003', 10);
  const hero = selectPersonalizedHero(heroPool, { profileId: 'slate-user', signals: sig, limit: 3 });
  assert.equal(hero.length, 3);
  assert.equal(hero[0].tmdbId, 8001);
  assert.ok(!hero.some(h => h.tmdbId === 8002), 'duplicate franchise slide should be diversified away');
});

test('semanticText enriches metadata without breaking title-invariance or empty-overview rules, and artwork rotates stale posters', async () => {
  const base = mkMovie(9001, 'Title A', ['Sci-Fi'], { director: 'Denis Villeneuve', cast: [{ name: 'Actor One', role: '' }], year: 1998, originalLanguage: 'en' });
  const t1 = semanticText(base);
  const t2 = semanticText({ ...base, title: 'Completely Different Display Title' });
  assert.equal(t1, t2, 'display title must not change semanticText hash');
  assert.match(t1, /Director: Denis Villeneuve\./);
  assert.match(t1, /Cast: Actor One\./);
  assert.match(t1, /Era: 1990s\./);
  assert.equal(semanticText({ ...base, overview: 'Too short' }), '');
  assert.equal(await releaseIdleSemanticModel(true), false);

  // Artwork fatigue rotates stale poster with >=3 impressions & 0 clicks, rewards plays
  const origVariants = TmdbClient.prototype.getArtworkVariants;
  TmdbClient.prototype.getArtworkVariants = async () => ({
    posters: [
      { file_path: '/stale1.jpg', vote_average: 9.0 },
      { file_path: '/fresh2.jpg', vote_average: 8.5 },
    ],
    backdrops: [],
  });
  const tmdb = new TmdbClient('fixture-key');
  try {
    const profile = 'artwork-fatigue';
    for (let i = 0; i < 6; i++) recordRecommendationEvent(profile, base, 'impression', viewingContext(), 'recommended-for-you', '/stale1.jpg');
    const picked = await personalisedArtwork(profile, base, viewingContext(), tmdb);
    assert.equal(picked?.posterArtwork, '/fresh2.jpg', 'stale poster with 6 impressions and 0 clicks must rotate');

    for (let i = 0; i < 2; i++) recordRecommendationEvent(profile, base, 'play', viewingContext(), 'recommended-for-you', '/stale1.jpg');
    const pickedAfterPlay = await personalisedArtwork(profile, base, viewingContext(), tmdb);
    assert.equal(pickedAfterPlay?.posterArtwork, '/stale1.jpg', 'plays should strongly reward winning poster');
  } finally {
    TmdbClient.prototype.getArtworkVariants = origVariants;
  }
});

test('Proxmox host-guard enforces whole-node CPU/RAM/PSI/swap limits and fails closed for LLM when missing or stale', () => {
  const telemetryFile = join(dir, 'host-telemetry.json');
  process.env.HOMESTREAM_HOST_TELEMETRY_FILE = telemetryFile;

  // Missing file -> fails closed for both LLM and explicitly configured ML
  rmSync(telemetryFile, { force: true });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.equal(checkHostHeadroom('llm').source, 'missing');
  assert.equal(checkHostHeadroom('ml').allowed, false);

  // Stale file (>60s) -> fails closed
  writeTelemetry(telemetryFile, { observedAt: Date.now() - 120_000 });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.match(checkHostHeadroom('llm').reason, /stale/i);

  // Healthy host -> allows LLM & ML with sensible recommendedThreads
  writeTelemetry(telemetryFile);
  const okLlm = checkHostHeadroom('llm');
  assert.equal(okLlm.allowed, true);
  assert.equal(okLlm.source, 'proxmox-host');
  assert.ok(okLlm.recommendedThreads >= 1 && okLlm.recommendedThreads <= 4);

  // High CPU -> denies LLM
  writeTelemetry(telemetryFile, { cpuPercent: 72 });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.match(checkHostHeadroom('llm').reason, /CPU/);
  assert.equal(checkHostHeadroom('ml').allowed, true);

  // Low effective RAM -> denies LLM
  writeTelemetry(telemetryFile, { memAvailableBytes: 2 * 1024 ** 3, effectiveAvailableBytes: 3 * 1024 ** 3 });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.match(checkHostHeadroom('llm').reason, /RAM/);

  // High RAM PSI -> denies LLM
  writeTelemetry(telemetryFile, { memPsiAvg10: 8.5 });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.match(checkHostHeadroom('llm').reason, /PSI/);

  // Active swap -> denies LLM
  writeTelemetry(telemetryFile, { swapUsedBytes: 1024 * 1024 ** 2 });
  assert.equal(checkHostHeadroom('llm').allowed, false);
  assert.match(checkHostHeadroom('llm').reason, /swap/i);

  // ZFS ARC reclaimable memory keeps host admitted when raw memAvailable is below floor
  writeTelemetry(telemetryFile, { memAvailableBytes: 4 * 1024 ** 3, effectiveAvailableBytes: 10 * 1024 ** 3, memUsedPercent: 60 });
  assert.equal(checkHostHeadroom('llm').allowed, true);
  assert.equal(hostGuardStatus().telemetryFresh, true);
});

test('host-aware LLM critic tags vibes, stores explanations, caps threads, and aborts+unloads immediately on mid-batch host spike', async () => {
  const telemetryFile = join(dir, 'llm-host-telemetry.json');
  process.env.HOMESTREAM_HOST_TELEMETRY_FILE = telemetryFile;
  process.env.RECOMMENDER_LLM_URL = 'http://127.0.0.1:11434';
  process.env.RECOMMENDER_LLM_MODEL = 'qwen2.5:3b';

  const t1 = mkMovie(9501, 'Mind Bender', ['Sci-Fi', 'Thriller']);
  const t2 = mkMovie(9502, 'Quiet Drama', ['Drama']);
  indexCatalogItems([t1, t2]);

  // Healthy run: tag 1 title and run critic
  writeTelemetry(telemetryFile);
  const calls: Array<{ url: string; body: Record<string, any> }> = [];
  const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url: String(url), body });
    if (String(body.prompt).includes('Tag this title')) {
      return new Response(JSON.stringify({ response: JSON.stringify({ vibes: ['mind-bending', 'tense'], pacing: 'slow-burn', mood: 'surreal' }) }), { status: 200 });
    }
    if (String(body.prompt).includes('Viewer recently enjoyed')) {
      return new Response(JSON.stringify({ response: JSON.stringify([{ key: 'Movie:9501', adjustment: 0.12, reason: 'Matches your tense sci-fi taste' }]) }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };

  const tagRes = await warmLlmVibeStep(1, { fetchFn: mockFetch as typeof fetch, telemetryFile });
  assert.equal(tagRes.tagged, 1);
  assert.equal(tagRes.pausedReason, null);
  assert.ok(calls[0].body.options.num_thread >= 1 && calls[0].body.options.num_thread <= 4);
  const vibes = getTitleVibes(['Movie:9501', 'Movie:9502']);
  assert.ok(vibes.size === 1);

  const sig = recommendationSignals('llm-profile');
  sig.recentItems = [mkMovie(9500, 'Dark Seed', ['Sci-Fi'])];
  const criticRes = await runLlmCriticForProfile('llm-profile', [t1, t2], sig, { fetchFn: mockFetch as typeof fetch, telemetryFile });
  assert.equal(criticRes.scored, 1);
  const adjs = getProfileLlmAdjustments('llm-profile', ['Movie:9501']);
  assert.equal(adjs.get('Movie:9501')?.delta, 0.12);

  // Mid-batch preemption test: clear vibes for fresh run, flip telemetry to busy right after first item!
  stateDatabase().prepare('DELETE FROM recommender_llm_vibes').run();
  writeTelemetry(telemetryFile, { cpuPercent: 20 });
  let requestCount = 0;
  let unloaded = false;
  const preemptFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (body.keep_alive === 0) {
      unloaded = true;
      return new Response('{}', { status: 200 });
    }
    requestCount++;
    // Simulate a build spiking Proxmox host CPU immediately after item #1 starts
    writeTelemetry(telemetryFile, { cpuPercent: 85 });
    return new Response(JSON.stringify({ response: JSON.stringify({ vibes: ['gripping'], pacing: 'brisk', mood: 'tense' }) }), { status: 200 });
  };

  const preemptRes = await warmLlmVibeStep(2, { fetchFn: preemptFetch as typeof fetch, telemetryFile });
  assert.equal(requestCount, 1, 'batch must stop after first item when host spikes');
  assert.equal(preemptRes.tagged, 1);
  assert.ok(preemptRes.pausedReason?.includes('CPU'));
  assert.equal(unloaded, true, 'must send keep_alive: 0 to immediately unload LLM from host RAM');
});

test('end-to-end indexAndScoreFeedV2 attaches calibrated matchPercentage (55..99) in shadow mode and runs nightly calibration', () => {
  const telemetryFile = join(dir, 'nightly-host.json');
  process.env.HOMESTREAM_HOST_TELEMETRY_FILE = telemetryFile;
  writeTelemetry(telemetryFile);

  const profile = 'e2e-netflix-profile';
  writeState('profiles', [{ id: profile, name: 'E2E Netflix' }]);
  const items = [
    mkMovie(9801, 'Top Pick', ['Thriller', 'Sci-Fi'], { communityRating: 8.8 }),
    mkMovie(9802, 'Mid Pick', ['Drama'], { communityRating: 7.2 }),
    mkMovie(9803, 'Low Pick', ['Romance'], { communityRating: 5.8 }),
  ];
  setTitleRating(profile, items[0], 2);
  const sig = recommendationSignals(profile);
  const scored = standaloneRecommender.indexAndScoreFeed(profile, [{ id: 'recommended-for-you', title: 'For You', items: [items[2], items[1], items[0]] }], {
    signals: sig,
    fusionScores: new Map([['Movie:9801', 1.0], ['Movie:9802', 0.5], ['Movie:9803', 0.1]]),
    metadataSupport: new Map(),
    evaluateLocal: false,
  });
  // Shadow mode must preserve exact baseline ordering
  assert.deepEqual(scored[0].items.map(i => i.tmdbId), [9803, 9802, 9801]);
  for (const item of scored[0].items) {
    assert.ok(item.matchPercentage !== undefined && item.matchPercentage >= 55 && item.matchPercentage <= 99);
  }
  assert.ok(scored[0].items[2].matchPercentage! > scored[0].items[0].matchPercentage!);

  const nightly = standaloneRecommender.runNightlyCalibration();
  assert.equal(nightly.pausedReason, undefined);
  const status = standaloneRecommender.status();
  assert.ok(status.collaborative !== undefined);
  assert.equal(status.sequence.enabled, true);
  assert.equal(status.hostGuard.telemetryFresh, true);
  assert.ok(status.llmCritic !== undefined);
});
