import { createHash } from 'node:crypto';
import type { MediaItem, MediaRowSection } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { recommendationKey, selectRecommendationRows, type RecommendationRow } from '@/lib/recommendation-rows';
import { rerankLearnedRow } from './ranking';
import { rerankLearnedRows2D } from './slate';

export const REPLAY_VERSION = 'homepage-ranking-replay-v1';
export const OUTCOME_WINDOW_MS = 86400000;
export const ARMS = ['baseline', 'minilm', 'learned'] as const;
export type EvaluationArm = typeof ARMS[number];
type SerializedSignals = {
  peopleWeights: Array<[string, number]>; boosts: Array<[string, number]>; genreWeights: Array<[string, number]>;
  ignored: Array<[string, number]>; blocked: string[]; failed: string[];
  context: RecommendationSignals['context']; variant: RecommendationSignals['variant'];
};
export interface RankingSnapshot {
  schemaVersion: 1; pipeline: string; id: string; profileId: string; profileKey: string; isKids: boolean; createdAt: number;
  horizonMs: number; model: string; learnedModel: string; inputHash: string;
  genres: string[]; rows: Array<Omit<RecommendationRow, 'evidence'> & { evidence?: Array<[string, number]> }>;
  signals: SerializedSignals; metadataSupport: Array<[string, number]>; semanticSupport: Array<[string, number]>;
  learnedScores: Array<[string, Array<[string, number]>]>; allowedKeys: string[];
  servingHash: string; semanticCoverage: number; modelScoreMs: number;
}
export interface RankingOutcome { profileId: string; key: string; at: number; startedAt: number; sessionId: string; }

/** Only fields actually used by homepage ranking; no artwork URLs, full reviews, tokens or embeddings. */
function rankingItem(item: MediaItem): MediaItem {
  const { id, type, tmdbId, title, genres, communityRating, source, year, releaseDate, originalLanguage, director, cast, seriesId } = item;
  return { id, type, tmdbId, title, genres, communityRating, source, year, releaseDate, originalLanguage, director, cast,
    ...(seriesId ? { seriesId } : {}),
    overview: '', posterUrl: '', backdropUrl: '', status: 'not_requested' };
}
export const rankingHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const feedOrder = (rows: MediaRowSection[]) => rows.map(row => ({ id: row.id, keys: row.items.map(recommendationKey) }));

export function makeRankingSnapshot(params: {
  id: string; profileId: string; profileKey?: string; isKids: boolean; createdAt: number; model: string; learnedModel: string;
  rows: RecommendationRow[]; genres: string[]; signals: RecommendationSignals;
  metadataSupport: Map<string, number>; semanticSupport: Map<string, number>;
  learnedScores: Map<string, Map<string, number>>; allowedKeys: Set<string>;
  servingRows: MediaRowSection[]; modelScoreMs: number;
}): RankingSnapshot {
  const { signals } = params;
  const uniqueItems = new Map<string, MediaItem>();
  for (const row of params.rows) for (const item of row.items) uniqueItems.set(recommendationKey(item), item);
  const snapshot: RankingSnapshot = {
    schemaVersion: 1, pipeline: REPLAY_VERSION, id: params.id, profileId: params.profileId, profileKey: params.profileKey ?? params.profileId, isKids: params.isKids,
    createdAt: params.createdAt, horizonMs: OUTCOME_WINDOW_MS, model: params.model, learnedModel: params.learnedModel,
    inputHash: '', genres: [...params.genres],
    rows: params.rows.map(row => ({ ...row, items: row.items.map(rankingItem), evidence: row.evidence ? [...row.evidence] : undefined })),
    signals: { peopleWeights: [...signals.peopleWeights], boosts: [...signals.boosts], genreWeights: [...signals.genreWeights],
      ignored: [...signals.ignored], blocked: [...signals.blocked], failed: [...signals.failed], context: { ...signals.context }, variant: signals.variant },
    metadataSupport: [...params.metadataSupport], semanticSupport: [...params.semanticSupport],
    learnedScores: [...params.learnedScores].map(([row, scores]) => [row, [...scores]]), allowedKeys: [...params.allowedKeys].sort(),
    servingHash: rankingHash(feedOrder(params.servingRows)),
    semanticCoverage: uniqueItems.size
      ? [...uniqueItems.values()].filter(item => params.semanticSupport.has(contentKey(item)) || params.semanticSupport.has(recommendationKey(item))).length / uniqueItems.size
      : 0,
    modelScoreMs: params.modelScoreMs,
  };
  snapshot.inputHash = rankingHash({ ...snapshot, inputHash: '' });
  return snapshot;
}

/** No database reads, provider requests, clock reads or training. Scores were frozen before outcomes. */
export function replayRanking(snapshot: RankingSnapshot, arm: EvaluationArm): MediaRowSection[] {
  if (snapshot.schemaVersion !== 1 || snapshot.pipeline !== REPLAY_VERSION
    || snapshot.inputHash !== rankingHash({ ...snapshot, inputHash: '' })) throw Error('Unsupported or modified ranking snapshot');
  const s = snapshot.signals;
  const signals: RecommendationSignals = { ...s, peopleWeights: new Map(s.peopleWeights), boosts: new Map(s.boosts),
    genreWeights: new Map(s.genreWeights), ignored: new Map(s.ignored), blocked: new Set(s.blocked), failed: new Set(s.failed),
    recentItems: [], peerItems: [], ratedItems: [] };
  const support = new Map(snapshot.metadataSupport);
  if (arm === 'minilm') for (const [key, value] of snapshot.semanticSupport) support.set(key, (support.get(key) || 0) + value);
  const rows = selectRecommendationRows(snapshot.rows.map(row => ({ ...row, evidence: row.evidence ? new Map(row.evidence) : undefined })),
    snapshot.genres, snapshot.profileKey, { now: snapshot.createdAt, signals, support });
  const allowed = new Set(snapshot.allowedKeys);
  const filtered = rows.map(row => ({ ...row, items: row.items.filter(item => allowed.has(contentKey(item)) || allowed.has(recommendationKey(item))) }));
  if (arm !== 'learned') return filtered;
  const scores = new Map(snapshot.learnedScores.map(([id, values]) => [id, new Map(values)]));
  const lookupKey = (rowScores: Map<string, number>, item: MediaItem) => {
    const ck = contentKey(item);
    if (rowScores.has(ck)) return ck;
    return recommendationKey(item);
  };
  const reranked = filtered.map(row => {
    if (!row.items.length) return row;
    const rowScores = scores.get(row.id);
    if (!rowScores || row.items.some(item => !rowScores.has(lookupKey(rowScores, item)))) throw Error('Incomplete frozen learned scores');
    return rerankLearnedRow(row, rowScores, item => lookupKey(rowScores, item), 1, {
      ignored: signals.ignored,
      variant: signals.variant,
    });
  });
  return rerankLearnedRows2D(reranked, scores, item => {
    const ck = contentKey(item);
    return ck || recommendationKey(item);
  }, { isKids: snapshot.isKids });
}

/** Round-robin row/column traversal models a two-dimensional homepage; duplicates count only once. */
export function homepageOrder(rows: MediaRowSection[]): MediaItem[] {
  const seen = new Set<string>(), output: MediaItem[] = [];
  const columns = Math.max(0, ...rows.map(row => row.items.length));
  for (let column = 0; column < columns; column++) for (const row of rows) {
    const item = row.items[column];
    if (item && !seen.has(recommendationKey(item))) { seen.add(recommendationKey(item)); output.push(item); }
  }
  return output;
}
function metrics(rows: MediaRowSection[], relevant: Set<string>) {
  const ranked = homepageOrder(rows), keys = ranked.map(recommendationKey);
  const isRelevant = (item: MediaItem) => relevant.has(contentKey(item)) || relevant.has(recommendationKey(item));
  const recall = (k: number) => relevant.size ? ranked.slice(0, k).filter(isRelevant).length / relevant.size : null;
  const relevantCount = Math.min(10, relevant.size);
  const ideal = Array.from({ length: relevantCount }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
  const ndcg10 = ideal ? ranked.slice(0, 10).reduce((sum, item, index) => sum + (isRelevant(item) ? 1 / Math.log2(index + 2) : 0), 0) / ideal : null;
  const head = ranked.slice(0, 50), genres = new Set(head.flatMap(item => item.genres));
  const placements = rows.reduce((sum, row) => sum + row.items.length, 0);
  return { recall20: recall(20), recall50: recall(50), ndcg10, uniqueTitles: keys.length, rows: rows.length,
    genreCoverage50: genres.size, duplicateFraction: placements ? 1 - keys.length / placements : 0 };
}
type Metrics = ReturnType<typeof metrics>;
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
function summarize(values: Metrics[]) {
  return Object.fromEntries((['recall20', 'recall50', 'ndcg10', 'uniqueTitles', 'rows', 'genreCoverage50', 'duplicateFraction'] as const)
    .map(key => [key, mean(values.map(row => row[key]).filter((value): value is number => value !== null))])) as Record<keyof Metrics, number | null>;
}
function interval(values: number[]) {
  if (values.length < 5) return null;
  let seed = 1979;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const samples = Array.from({ length: 1000 }, () => mean(values.map(() => values[Math.floor(random() * values.length)]))!)
    .sort((a, b) => a - b);
  return { lower: samples[24], upper: samples[974], unit: 'profile-day', samples: values.length };
}

export function evaluateRanking(snapshots: RankingSnapshot[], outcomes: RankingOutcome[], now: number) {
  const start = performance.now(), rssBefore = process.memoryUsage().rss;
  const seen = new Set<string>(), lastEnd = new Map<string, number>();
  const records: Array<{ snapshot: RankingSnapshot; holdout: number; misses: number; parity: boolean; arms: Record<EvaluationArm, Metrics>; times: Record<EvaluationArm, number> }> = [];
  let pending = 0, skipped = 0;
  for (const snapshot of [...snapshots].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    // One non-overlapping 24h opportunity per profile; no counting the same outcome many times.
    if (!Number.isFinite(snapshot.createdAt) || snapshot.horizonMs !== OUTCOME_WINDOW_MS) throw Error('Invalid replay window');
    if (snapshot.createdAt < (lastEnd.get(snapshot.profileId) || 0)) throw Error('Overlapping profile holdout windows');
    lastEnd.set(snapshot.profileId, snapshot.createdAt + snapshot.horizonMs);
    if (snapshot.createdAt + snapshot.horizonMs > now) { pending++; continue; }
    const targets = new Set(outcomes.filter(o => o.profileId === snapshot.profileId && o.at > snapshot.createdAt
      && o.at <= snapshot.createdAt + snapshot.horizonMs && o.startedAt >= snapshot.createdAt && o.startedAt <= o.at)
      .map(o => o.key).filter(key => !seen.has(`${snapshot.profileId}:${key}`)));
    targets.forEach(key => seen.add(`${snapshot.profileId}:${key}`));
    const allowed = new Set(snapshot.allowedKeys);
    const relevant = new Set([...targets].filter(key => allowed.has(key)));
    const arms = {} as Record<EvaluationArm, Metrics>, times = {} as Record<EvaluationArm, number>;
    let parity = false;
    for (const arm of ARMS) {
      const before = performance.now(), rows = replayRanking(snapshot, arm);
      times[arm] = performance.now() - before;
      arms[arm] = metrics(rows, relevant);
      if (arm === 'baseline') parity = rankingHash(feedOrder(rows)) === snapshot.servingHash;
    }
    if (!relevant.size) skipped++;
    records.push({ snapshot, holdout: relevant.size, misses: targets.size - relevant.size, parity, arms, times });
  }
  const profiles = [...new Set(records.map(record => record.snapshot.profileId))].map(profileId => {
    const profile = records.filter(record => record.snapshot.profileId === profileId);
    return { profileId, isKids: profile[0].snapshot.isKids, opportunities: profile.length, evaluated: profile.filter(row => row.holdout).length,
      heldoutTitles: profile.reduce((sum, row) => sum + row.holdout, 0), arms: Object.fromEntries(ARMS.map(arm => [arm, summarize(profile.map(row => row.arms[arm]))])) };
  });
  const labeled = records.filter(record => record.holdout > 0);
  const differences = labeled.map(row => row.arms.minilm.recall50! - row.arms.baseline.recall50!);
  const recallLift95 = interval(differences);
  const learnedRecallLift95 = interval(labeled.map(row => row.arms.learned.recall50! - row.arms.baseline.recall50!));
  const learnedNdcgLift95 = interval(labeled.map(row => (row.arms.learned.ndcg10 ?? 0) - (row.arms.baseline.ndcg10 ?? 0)));
  const holdoutTitles = labeled.reduce((sum, row) => sum + row.holdout, 0);
  const arms = Object.fromEntries(ARMS.map(arm => [arm, { ...summarize(records.map(row => row.arms[arm])),
    replayMs: mean(records.map(row => row.times[arm])), maxReplayMs: Math.max(0, ...records.map(row => row.times[arm])) }])) as Record<EvaluationArm, ReturnType<typeof summarize> & { replayMs: number | null; maxReplayMs: number }>;
  const models = [...new Set(records.map(record => record.snapshot.model))];
  const parity = records.length > 0 && records.every(row => row.parity);
  const cohortRegressions = profiles.some(profile => profile.heldoutTitles >= 5
    && profile.arms.minilm.recall50 !== null && profile.arms.baseline.recall50 !== null
    && profile.arms.minilm.recall50 < profile.arms.baseline.recall50);
  const reasons: string[] = [];
  if (holdoutTitles < 20 || labeled.length < 5) reasons.push('Need at least 20 distinct held-out profile/title pairs across 5 mature profile-days');
  if (!parity) reasons.push('No complete serving-parity check, or baseline replay differs from the served ranking');
  if (models.length !== 1) reasons.push('Evaluate one MiniLM version at a time');
  if (!recallLift95 || recallLift95.lower <= 0) reasons.push('Recall@50 improvement is not reliably positive');
  if (arms.minilm.ndcg10 !== null && arms.baseline.ndcg10 !== null && arms.minilm.ndcg10 < arms.baseline.ndcg10) reasons.push('MiniLM NDCG@10 regressed');
  if (cohortRegressions) reasons.push('A profile with at least 5 held-out titles regressed');
  if (mean(records.map(row => row.snapshot.semanticCoverage))! < 0.95) reasons.push('MiniLM candidate coverage is below 95%');
  return { schemaVersion: 1, scope: 'end-to-end-ranking', pipeline: REPLAY_VERSION, generatedAt: now, passed: reasons.length === 0,
    status: reasons.length ? 'insufficient-evidence-or-regression' : 'offline-pass-live-trial-required', reasons,
    model: models.length === 1 ? models[0] : null, holdoutTitles, recallAt: 50,
    baselineRecall: arms.baseline.recall50, semanticRecall: arms.minilm.recall50,
    opportunities: records.length, evaluated: labeled.length, pending, withoutEligibleOutcomes: skipped,
    candidateMisses: records.reduce((sum, row) => sum + row.misses, 0), servingParity: parity,
    semanticCoverage: mean(records.map(row => row.snapshot.semanticCoverage)), recallLift95, learnedRecallLift95, learnedNdcgLift95, arms, profiles,
    dataset: { firstSnapshotAt: records[0]?.snapshot.createdAt ?? null, lastSnapshotAt: records.at(-1)?.snapshot.createdAt ?? null,
      inputHashes: records.map(row => ({ id: row.snapshot.id, hash: row.snapshot.inputHash, learnedModel: row.snapshot.learnedModel })) },
    runtime: { totalMs: performance.now() - start, rssBeforeMb: rssBefore / 1048576, rssAfterMb: process.memoryUsage().rss / 1048576,
      learnedScoringMs: mean(records.map(row => row.snapshot.modelScoreMs)) },
    limitations: ['Prospective replay on frozen provider candidates; does not evaluate external candidate retrieval or new catalogue coverage.',
      'Observed watches are influenced by the production feed; this is not a randomised causal experiment.',
      'Homepage metrics use unique titles in round-robin row/column order, not a calibrated user scroll model.',
      'Replay timings exclude provider retrieval and embedding inference; learner scores were computed at capture time.',
      'Missing watches are unlabelled, not dislikes. Offline pass never changes learning-only mode.'],
  };
}
export type RankingReport = ReturnType<typeof evaluateRanking>;
