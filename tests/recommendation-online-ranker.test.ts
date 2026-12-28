import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStateDatabases, writeState } from '@/state/database';
import {
  PRIOR_WEIGHTS,
  KIDS_PRIOR_WEIGHTS,
  rememberOnlineCandidates,
  recordOnlineOutcome,
  processPendingOnlineNegatives,
  onlineRankerDiagnostics,
  resetOnlineRanker,
} from '@/lib/recommendation-online-ranker';
import { recommendationSignals } from '@/lib/recommendation-signals';
import type { MediaItem, MediaRowSection } from '@/types';

const dir = mkdtempSync(join(tmpdir(), 'homestream-online-ranker-'));
const prevDir = process.env.DATA_DIR;
process.env.DATA_DIR = dir;

test.after(() => {
  closeStateDatabases();
  if (prevDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

const mkItem = (id: number, genres: string[], year = 2025, rating = 8.2): MediaItem => ({
  id: `tmdb-movie-${id}`,
  tmdbId: id,
  title: `Title ${id}`,
  type: 'Movie',
  genres,
  year,
  communityRating: rating,
  overview: 'A detailed plot overview for semantic scoring.',
  posterUrl: '',
  backdropUrl: '',
  source: 'tmdb',
  status: 'not_requested',
});

test('shadow online ranker records candidates, updates weights incrementally from plays/watches and settled negatives, and resets cleanly', () => {
  const profile = 'nathan-test';
  const signals = recommendationSignals(profile);
  signals.genreWeights.set('thriller', 10);

  const highSem = mkItem(1, ['Thriller']);
  const lowSem = mkItem(2, ['Comedy'], 2010, 6.0);
  const rows: MediaRowSection[] = [
    { id: 'recommended-for-you', title: 'Recommended for You', items: [lowSem, highSem] },
  ];

  // Snapshot candidates in shadow mode (lowSem is baseline rank #1, highSem is baseline rank #2)
  rememberOnlineCandidates(profile, rows, {
    signals,
    fusionScores: new Map([['Movie:1', 1.0], ['Movie:2', 0.2]]),
    metadataSupport: new Map([['Movie:1', 0.9], ['Movie:2', 0.0]]),
    semanticScores: new Map([['Movie:1', 0.95], ['Movie:2', 0.05]]),
  });

  // Record impression + play + 2+ min sustained watch on highSem
  const origin1 = { id: 'rec-1', rowId: 'recommended-for-you', artwork: '' };
  recordOnlineOutcome(profile, 'Movie:1', origin1, 'impression');
  recordOnlineOutcome(profile, 'Movie:1', origin1, 'play');
  recordOnlineOutcome(profile, 'Movie:1', origin1, 'watch', 180);
  // Repeating watch should not double-train
  recordOnlineOutcome(profile, 'Movie:1', origin1, 'watch', 240);

  // Record unclicked impression on lowSem
  const origin2 = { id: 'rec-2', rowId: 'recommended-for-you', artwork: '' };
  recordOnlineOutcome(profile, 'Movie:2', origin2, 'impression');

  // Before 15m settle window, negative should remain pending
  assert.equal(processPendingOnlineNegatives(Date.now()), 0);
  // After 20m settle window, unclicked impression trains once as a bounded weak negative
  assert.equal(processPendingOnlineNegatives(Date.now() + 20 * 60_000), 1);
  assert.equal(processPendingOnlineNegatives(Date.now() + 25 * 60_000), 0);

  const diag = onlineRankerDiagnostics([{ id: profile, name: 'Nathan' }]);
  assert.equal(diag.mode, 'shadow');
  const p = diag.profiles.find(entry => entry.profile === 'Nathan')!;
  const shared = diag.profiles.find(entry => entry.profile === 'Household prior (adults, shared)')!;
  assert.ok(p);
  assert.ok(shared);
  assert.equal(p.positives, 2); // play (0.5) + watch upgrade (+0.5 delta)
  assert.equal(p.negatives, 1);
  assert.equal(p.shadowEvaluated, 2);
  // highSem had stronger features so online ranker ranked it #1 vs baseline #2 -> online win
  assert.equal(p.onlineWins, 1);
  assert.equal(p.baselineWins, 0);

  const semWeight = p.weights.find(w => w.feature === 'semantic')!;
  const sharedSem = shared.weights.find(w => w.feature === 'semantic')!;
  assert.ok(semWeight.weight > PRIOR_WEIGHTS.semantic, 'semantic weight should increase after watching high-semantic title');
  assert.ok(sharedSem.weight > PRIOR_WEIGHTS.semantic, 'shared household adult prior should also learn from adult updates');

  resetOnlineRanker(profile);
  assert.equal(onlineRankerDiagnostics([{ id: profile, name: 'Nathan' }]).profiles.some(entry => entry.profile === 'Nathan'), false);
});

test('adult household prior warm-starts new adult profiles while kids profiles stay isolated on their own prior', () => {
  writeState('profiles', [
    { id: 'adult-1', name: 'Alice', isKids: false },
    { id: 'adult-2', name: 'Bob', isKids: false },
    { id: 'kid-1', name: 'Leo', isKids: true, kidsRating: 'PG' },
  ]);
  const a1 = recommendationSignals('adult-1');
  const a2 = recommendationSignals('adult-2');
  const k1 = recommendationSignals('kid-1');
  const title = mkItem(42, ['Family', 'Animation']);
  const rows: MediaRowSection[] = [{ id: 'recommended-for-you', title: 'Picks', items: [title] }];

  // Adult-1 watches a high-semantic title -> updates shared adult household prior
  rememberOnlineCandidates('adult-1', rows, {
    signals: a1,
    fusionScores: new Map([['Movie:42', 0.8]]),
    metadataSupport: new Map([['Movie:42', 0.9]]),
    semanticScores: new Map([['Movie:42', 1.0]]),
  });
  recordOnlineOutcome('adult-1', 'Movie:42', { id: 'a1-rec', rowId: 'recommended-for-you', artwork: '' }, 'watch', 300);

  // New adult-2 snapshots candidates -> warm-starts from learned household prior (semantic > static prior)
  rememberOnlineCandidates('adult-2', rows, {
    signals: a2,
    fusionScores: new Map([['Movie:42', 0.8]]),
    metadataSupport: new Map([['Movie:42', 0.9]]),
    semanticScores: new Map([['Movie:42', 1.0]]),
  });

  // Kids profile snapshots candidates -> warm-starts from KIDS_PRIOR_WEIGHTS, NOT adult household prior
  rememberOnlineCandidates('kid-1', rows, {
    signals: k1,
    fusionScores: new Map([['Movie:42', 0.8]]),
    metadataSupport: new Map([['Movie:42', 0.9]]),
    semanticScores: new Map([['Movie:42', 1.0]]),
  });

  const diag = onlineRankerDiagnostics([
    { id: 'adult-1', name: 'Alice' },
    { id: 'adult-2', name: 'Bob' },
    { id: 'kid-1', name: 'Leo' },
  ]);
  const bob = diag.profiles.find(entry => entry.profile === 'Bob')!;
  const leo = diag.profiles.find(entry => entry.profile === 'Leo')!;
  const kidsPrior = diag.profiles.find(entry => entry.profile === 'Kids prior (shared)')!;
  assert.ok(bob.weights.find(w => w.feature === 'semantic')!.weight > PRIOR_WEIGHTS.semantic);
  assert.equal(leo.weights.find(w => w.feature === 'metadata')!.weight, KIDS_PRIOR_WEIGHTS.metadata);
  assert.equal(leo.weights.find(w => w.feature === 'local')!.weight, KIDS_PRIOR_WEIGHTS.local);
  assert.equal(kidsPrior.updates, 0);
});

test('v1 online ranker uses observedAt timestamps, smooth features, neutral missing ratings, and reports positiveBrier', async () => {
  const { extractCandidateFeatures } = await import('@/lib/recommendation-online-ranker');
  const profile = 'v1-features-test';
  const signals = recommendationSignals(profile);
  signals.genreWeights.set('thriller', 10);

  const singleGenre = mkItem(901, ['Thriller'], 2025, 0);
  const multiGenre = mkItem(902, ['Thriller', 'Drama', 'Mystery'], 2021, 5.0);
  const oldItem = mkItem(903, ['Comedy'], 2005, 8.0);
  const fSingle = extractCandidateFeatures(singleGenre, {
    signals, fusionScore: 0.5, maxFusionScore: 1, metadataSupport: 0, semanticSimilarity: 0.5, maxGenreWeight: 10, currentYear: 2026,
  });
  const fMulti = extractCandidateFeatures(multiGenre, {
    signals, fusionScore: 0.5, maxFusionScore: 1, metadataSupport: 0, semanticSimilarity: 0.5, maxGenreWeight: 10, currentYear: 2026,
  });
  const fOld = extractCandidateFeatures(oldItem, {
    signals, fusionScore: 0.5, maxFusionScore: 1, metadataSupport: 0, semanticSimilarity: 0.5, maxGenreWeight: 10, currentYear: 2026,
  });

  // Neutral missing rating (0.35) vs 5.0 rating (0.0)
  assert.equal(fSingle.community, 0.35);
  assert.equal(fMulti.community, 0);
  // Multi-genre blend avoids brutal 1/3 dilution (0.6*1 + 0.4*1 = 1.0 vs 0.6*1 + 0.4*(1/3) = 0.733)
  assert.ok(fMulti.genre > 0.7, `multi-genre affinity should not collapse to 1/3 (got ${fMulti.genre})`);
  // Smooth continuous recency decay
  assert.ok(fSingle.recency > fMulti.recency && fMulti.recency > fOld.recency && fOld.recency > 0);

  // Backdated observedAt settles immediately when >15m ago
  const rows: MediaRowSection[] = [{ id: 'recommended-for-you', title: 'Picks', items: [singleGenre, multiGenre] }];
  rememberOnlineCandidates(profile, rows, {
    signals,
    fusionScores: new Map([['Movie:901', 0.8], ['Movie:902', 0.4]]),
    metadataSupport: new Map(),
    semanticScores: new Map(),
  });
  const twentyMinAgo = Date.now() - 20 * 60_000;
  recordOnlineOutcome(profile, 'Movie:902', { id: 'old-obs', rowId: 'recommended-for-you', artwork: '' }, 'impression', 0, undefined, twentyMinAgo);
  recordOnlineOutcome(profile, 'Movie:901', { id: 'pos-obs', rowId: 'recommended-for-you', artwork: '' }, 'play', 0, undefined, twentyMinAgo);
  assert.equal(processPendingOnlineNegatives(Date.now(), 25), 1, 'backdated impression should settle immediately');

  const diag = onlineRankerDiagnostics([{ id: profile, name: 'V1 Test' }]);
  const entry = diag.profiles.find(p => p.profile === 'V1 Test')!;
  assert.ok(entry.positiveBrier !== null && entry.positiveBrier >= 0 && entry.positiveBrier <= 1, 'positiveBrier should be reported');
});
