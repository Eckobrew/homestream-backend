import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { closeStateDatabases, stateDatabase, writeState } from '@/state/database';
import { recommendationKey, selectRecommendationRows, type RecommendationRow } from '@/lib/recommendation-rows';
import { recordLearningProgress, type RecommendationSignals } from '@/lib/recommendation-signals';
import { makeRankingSnapshot, replayRanking, evaluateRanking, rankingHash, homepageOrder, feedOrder, OUTCOME_WINDOW_MS } from '@/recommender/ranking-evaluation';
import { evaluationDatabase, needsRankingSnapshot, saveRankingSnapshot, recordRankingOutcome, rankingEvaluationDataset,
  refreshRankingReport, rankingReportStatus, resetRankingEvaluation } from '@/recommender/ranking-evaluation-store';
import { indexAndScoreFeedV2 } from '@/recommender/engine';
import { main } from '../scripts/evaluate-ranking';
import type { MediaItem } from '@/types';

const directory = mkdtempSync(join(tmpdir(), 'ranking-evaluation-'));
const previousDir = process.env.DATA_DIR;
process.env.DATA_DIR = directory;
test.after(() => { closeStateDatabases(); if (previousDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDir; rmSync(directory, { recursive: true, force: true }); });
const day = OUTCOME_WINDOW_MS;
const epoch = Date.UTC(2026, 11, 1);
const signals = (): RecommendationSignals => ({ peopleWeights: new Map(), boosts: new Map(), genreWeights: new Map([['drama', 3]]),
  ignored: new Map(), blocked: new Set(), failed: new Set(), recentItems: [], ratedItems: [], peerItems: [],
  variant: 'balanced', context: { period: 'evening', device: 'desktop', language: 'en-GB' } });
function fixture(id = 'fixture', at = epoch, profile = 'adult', offset = 0) {
  const items: MediaItem[] = Array.from({ length: 90 }, (_, i) => ({ id: `tmdb-movie-${offset + i + 1}`, tmdbId: offset + i + 1,
    title: `Title ${offset + i + 1}`, type: 'Movie', genres: ['Drama'], communityRating: 9 - i * 0.02, source: 'tmdb',
    overview: 'This plot and its artwork must not be copied into evaluation snapshots.', posterUrl: 'https://image.tmdb.org/example.jpg', backdropUrl: '', status: 'not_requested' }));
  const rows: RecommendationRow[] = [{ id: 'recommended-for-you', title: 'For you', purpose: 'personal', items }];
  const s = signals(), genres = ['Drama'];
  const baseline = selectRecommendationRows(rows, genres, profile, { now: at, signals: s });
  const targets = baseline[0].items.slice(50, 54).map(recommendationKey);
  const snapshot = makeRankingSnapshot({ id, profileId: profile, isKids: false, createdAt: at,
    model: 'test-minilm-v1', learnedModel: '3:100:frozen', rows, genres, signals: s, metadataSupport: new Map(),
    semanticSupport: new Map(items.map(item => [recommendationKey(item), targets.includes(recommendationKey(item)) ? 0.5 : 0])),
    learnedScores: new Map([[rows[0].id, new Map(baseline[0].items.map((item, index) => [recommendationKey(item), index / 100]))]]),
    allowedKeys: new Set(items.map(recommendationKey)), servingRows: baseline, modelScoreMs: 4 });
  const outcomes = targets.map((key, index) => ({ profileId: profile, key, sessionId: `${id}-${index}`, at: at + 3600000, startedAt: at + 3500000 }));
  return { snapshot, outcomes, baseline, rows, s };
}

test('replay reproduces production row selection, keeps immutable inputs and evaluates learned shadow separately', () => {
  const { snapshot, outcomes, baseline } = fixture();
  const frozen = JSON.stringify(snapshot);
  assert.deepEqual(feedOrder(replayRanking(snapshot, 'baseline')), feedOrder(baseline));
  assert.equal(snapshot.rows[0].items[0].overview, '');
  assert.equal(snapshot.rows[0].items[0].posterUrl, '');
  const learned = replayRanking(snapshot, 'learned');
  assert.equal(learned[0].items[0].id, baseline[0].items.at(-1)!.id);
  const report = evaluateRanking([snapshot], outcomes, epoch + day);
  assert.equal(report.servingParity, true);
  assert.equal(report.arms.baseline.recall50, 0);
  assert.equal(report.arms.minilm.recall50, 1);
  assert.equal(report.holdoutTitles, 4);
  assert.equal(report.passed, false);
  assert.equal(JSON.stringify(snapshot), frozen);
});

test('chronological windows exclude incomplete, future, wrong-profile and already-started watches; pool misses remain visible', () => {
  const { snapshot, outcomes } = fixture();
  assert.equal(evaluateRanking([snapshot], outcomes, epoch + day - 1).pending, 1);
  const invalid = [
    { ...outcomes[0], profileId: 'someone-else' },
    { ...outcomes[1], at: epoch + day + 1 },
    { ...outcomes[2], at: epoch - 1 },
    { ...outcomes[3], startedAt: epoch - 1 },
  ];
  const report = evaluateRanking([snapshot], [...invalid, { ...outcomes[0], key: 'Movie:99999' }], epoch + day);
  assert.equal(report.holdoutTitles, 0);
  assert.equal(report.candidateMisses, 1);
  assert.equal(report.arms.baseline.recall50, null);
  assert.equal(report.arms.minilm.ndcg10, null);
  assert.equal(report.passed, false);
});

test('uncertainty uses profile-day opportunities, repeat episodes do not inflate evidence, and profile regressions block approval', () => {
  const fixtures = Array.from({ length: 5 }, (_, i) => fixture(`day-${i}`, epoch + i * day, 'adult', i * 100));
  const report = evaluateRanking(fixtures.map(f => f.snapshot), fixtures.flatMap(f => f.outcomes), epoch + 5 * day);
  assert.equal(report.holdoutTitles, 20);
  assert.equal(report.recallLift95?.samples, 5);
  assert.equal(report.recallLift95?.lower, 1);
  assert.ok(report.learnedRecallLift95 && report.learnedRecallLift95.samples === 5);
  assert.ok(report.learnedNdcgLift95 && report.learnedNdcgLift95.samples === 5);
  assert.equal(report.passed, true);
  const next = fixture('repeat', epoch + 5 * day);
  const repeatOutcomes = fixtures[0].outcomes.map(o => ({ ...o, at: epoch + 5 * day + 1000, startedAt: epoch + 5 * day, sessionId: `repeat-${o.sessionId}` }));
  const repeatReport = evaluateRanking([...fixtures.map(f => f.snapshot), next.snapshot], [...fixtures.flatMap(f => f.outcomes), ...repeatOutcomes], epoch + 6 * day);
  assert.equal(repeatReport.holdoutTitles, 20);
  const same = evaluateRanking(fixtures.map(f => f.snapshot), fixtures.flatMap(f => f.outcomes), epoch + 5 * day);
  assert.deepEqual(report.recallLift95, same.recallLift95);
  assert.deepEqual(report.dataset, same.dataset);
  const kids = fixture('kids', epoch, 'kid', 600);
  kids.snapshot.isKids = true;
  kids.snapshot.inputHash = rankingHash({ ...kids.snapshot, inputHash: '' });
  const mixed = evaluateRanking([fixtures[0].snapshot, kids.snapshot], [...fixtures[0].outcomes, ...kids.outcomes], epoch + day);
  assert.equal(mixed.profiles.length, 2);
  assert.equal(mixed.profiles.find(p => p.profileId === 'kid')?.isKids, true);
  const regressed = kids.baseline[0].items.slice(45, 50).map((item, i) => ({ ...kids.outcomes[0], key: recommendationKey(item), sessionId: `kid-${i}` }));
  const gate = evaluateRanking([...fixtures.map(f => f.snapshot), kids.snapshot], [...fixtures.flatMap(f => f.outcomes), ...regressed], epoch + 5 * day);
  assert.equal(gate.passed, false);
  assert.ok(gate.reasons.some(reason => reason.includes('profile')));
});

test('modified snapshots, overlapping windows and serving-parity mismatches cannot approve a model', () => {
  const { snapshot, outcomes } = fixture();
  const changed = structuredClone(snapshot); changed.genres.push('Comedy');
  assert.throws(() => replayRanking(changed, 'minilm'), /modified/);
  const duplicate = { ...snapshot, id: 'duplicate' };
  duplicate.inputHash = rankingHash({ ...duplicate, inputHash: '' });
  assert.throws(() => evaluateRanking([snapshot, duplicate], outcomes, epoch + day), /Overlapping/);
  const mismatched = { ...snapshot, servingHash: 'not-the-served-ranking' };
  mismatched.inputHash = rankingHash({ ...mismatched, inputHash: '' });
  const report = evaluateRanking([mismatched], outcomes, epoch + day);
  assert.equal(report.servingParity, false);
  assert.equal(report.passed, false);
  assert.ok(report.reasons.some(reason => reason.includes('parity')));
});

test('policy exclusions and round-robin deduplication survive replay', () => {
  const { snapshot, baseline } = fixture();
  snapshot.allowedKeys = snapshot.allowedKeys.filter(key => key !== recommendationKey(baseline[0].items[0]));
  snapshot.inputHash = rankingHash({ ...snapshot, inputHash: '' });
  assert.ok(!replayRanking(snapshot, 'baseline')[0].items.some(item => item.id === baseline[0].items[0].id));
  const items = baseline[0].items;
  const ordered = homepageOrder([{ id: 'one', title: 'One', items: [items[0], items[1]] }, { id: 'two', title: 'Two', items: [items[2], items[0]] }]);
  assert.deepEqual(ordered.map(item => item.id), [items[0].id, items[2].id, items[1].id]);
});

test('multi-row replay includes purpose ordering, blocked titles and page-wide repeat limits', () => {
  const f = fixture('multi-row');
  const items = f.rows[0].items;
  f.s.blocked.add(recommendationKey(items[0]));
  const rows: RecommendationRow[] = [f.rows[0],
    { id: 'recommended-rated', title: 'Rated', purpose: 'rated', items: items.slice(30, 70) },
    { id: 'recommended-genre-drama', title: 'Drama', purpose: 'genre', items: items.slice(10, 40), affinityGenres: ['Drama'] },
    { id: 'recommended-new', title: 'New', purpose: 'recent', items: items.slice(55).map((item, i) => ({ ...item, year: 2020 + i % 5 })) },
  ];
  const served = selectRecommendationRows(rows, ['Drama'], 'adult', { now: epoch, signals: f.s });
  const snap = makeRankingSnapshot({ id: 'multi', profileId: 'adult', createdAt: epoch, isKids: false, model: 'test', learnedModel: 'frozen',
    rows, genres: ['Drama'], signals: f.s, metadataSupport: new Map(), semanticSupport: new Map(),
    learnedScores: new Map(served.map(row => [row.id, new Map(row.items.map((item, i) => [recommendationKey(item), i / 100]))])),
    allowedKeys: new Set(items.map(recommendationKey)), servingRows: served, modelScoreMs: 0 });
  const replay = replayRanking(snap, 'baseline');
  assert.deepEqual(feedOrder(replay), feedOrder(served));
  const appearances = new Map<string, number>();
  for (const item of replay.flatMap(row => row.items)) appearances.set(recommendationKey(item), (appearances.get(recommendationKey(item)) || 0) + 1);
  assert.ok([...appearances.values()].every(value => value <= 2));
  assert.ok(!appearances.has(recommendationKey(items[0])));
  const learned = replayRanking(snap, 'learned');
  assert.deepEqual(learned.find(row => row.id === 'recommended-rated'), replay.find(row => row.id === 'recommended-rated'));
});

test('snapshot persistence is immutable, read-only offline replay makes no model changes, reset clears profile evidence', async () => {
  const { snapshot, outcomes } = fixture('stored');
  assert.equal(needsRankingSnapshot('adult', epoch), true);
  assert.equal(saveRankingSnapshot(snapshot), true);
  assert.equal(needsRankingSnapshot('adult', epoch + 10), false);
  assert.equal(saveRankingSnapshot({ ...snapshot, id: 'must-not-replace' }), false);
  for (const o of outcomes) { recordRankingOutcome(o.profileId, o.sessionId, o.key, o.startedAt, o.at); recordRankingOutcome(o.profileId, o.sessionId, o.key, o.startedAt, o.at); }
  const db = evaluationDatabase();
  const before = db.prepare('SELECT COUNT(*) n FROM recommender_ranking_outcomes').get();
  const readOnly = new DatabaseSync(join(directory, 'homestream.sqlite'), { readOnly: true });
  try {
    const dataset = rankingEvaluationDataset(readOnly, epoch + day);
    assert.equal(dataset.snapshots.length, 1);
    assert.equal(dataset.outcomes.length, 4);
    assert.equal(evaluateRanking(dataset.snapshots, dataset.outcomes, epoch + day).holdoutTitles, 4);
  } finally { readOnly.close(); }
  assert.deepEqual(db.prepare('SELECT COUNT(*) n FROM recommender_ranking_outcomes').get(), before);
  const output = join(directory, 'offline-report.json');
  await main(['--database', join(directory, 'homestream.sqlite'), '--output', output, '--as-of', new Date(epoch + day).toISOString()]);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).holdoutTitles, 4);
  await assert.rejects(main(['--database', join(directory, 'homestream.sqlite'), '--output', output]), /exist/);
  const report = refreshRankingReport(epoch + day, true);
  assert.equal(report?.holdoutTitles, 4);
  assert.equal(rankingReportStatus().report?.servingParity, true);
  resetRankingEvaluation('adult');
  assert.equal(rankingReportStatus().snapshots, 0);
  assert.equal(rankingReportStatus().report, null);
  assert.equal(existsSync(output), true);
});

test('production captures the real baseline and trained model version without promoting or polluting observations', () => {
  const now = Date.now(), f = fixture('production', now, 'history-owner');
  writeState('profiles', [{ id: 'profile-id', historyUserId: 'history-owner', name: 'Adult' }]);
  const rows = selectRecommendationRows(f.rows, ['Drama'], 'profile-id', { now, signals: f.s });
  indexAndScoreFeedV2('profile-id', rows, { signals: f.s, fusionScores: new Map(), metadataSupport: new Map(), evaluateLocal: false,
    rankingReplay: { rows: f.rows, genres: ['Drama'], at: now, profileKey: 'profile-id' } });
  const db = stateDatabase(), dataset = rankingEvaluationDataset(db, now);
  const snapshot = dataset.snapshots.find(s => s.profileId === 'history-owner');
  assert.ok(snapshot);
  assert.equal(snapshot.profileKey, 'profile-id');
  assert.deepEqual(feedOrder(replayRanking(snapshot, 'baseline')), feedOrder(rows));
  assert.ok(snapshot.learnedModel.startsWith('3:'));
  const model = db.prepare('SELECT weights_blob FROM recommender_models_v2 WHERE profile_id=?').get('history-owner');
  const observations = db.prepare('SELECT COUNT(*) n FROM recommender_observations').get();
  evaluateRanking([snapshot], [], now + day);
  assert.deepEqual(db.prepare('SELECT weights_blob FROM recommender_models_v2 WHERE profile_id=?').get('history-owner'), model);
  assert.deepEqual(db.prepare('SELECT COUNT(*) n FROM recommender_observations').get(), observations);
});

test('only seek-safe 120-second viewing milestones enter the outcome ledger', () => {
  const item = fixture().rows[0].items[0], context = signals().context;
  const at = Date.now(), profile = 'milestone';
  const progress = (position: number, ms: number, sessionId: string) => recordLearningProgress(profile, item, position, 3600, context, at + ms, { sessionId });
  progress(0, 0, 'seek'); progress(3500, 10000, 'seek');
  assert.equal(rankingEvaluationDataset(stateDatabase(), at + 20000).outcomes.filter(o => o.profileId === profile).length, 0);
  progress(0, 0, 'watch'); progress(60, 60000, 'watch'); progress(120, 120000, 'watch'); progress(180, 180000, 'watch');
  const outcomes = rankingEvaluationDataset(stateDatabase(), at + 180000).outcomes.filter(o => o.profileId === profile);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].at, at + 120000);
  assert.equal(outcomes[0].startedAt, at);
});
