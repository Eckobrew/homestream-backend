import { readState, stateDatabase, stateWriteBatches } from '@/state/database';
import type { SQLInputValue } from 'node:sqlite';
import type { MediaItem, MediaRowSection } from '@/types';
import type { RecommendationOrigin, RecommendationSignals } from './recommendation-signals';
import { candidateKey } from './recommendation-fusion';
import { observeRecommendation } from './recommendation-observability';

export type RankerFeature = 'bias' | 'fusion' | 'genre' | 'metadata' | 'semantic' | 'recency' | 'community' | 'local';
export type FeatureVector = Record<RankerFeature, number>;

export const HOUSEHOLD_PRIOR_ID = '__household__';
export const KIDS_PRIOR_ID = '__kids__';

export const FEATURE_NAMES: readonly RankerFeature[] = [
  'bias', 'fusion', 'genre', 'metadata', 'semantic', 'recency', 'community', 'local',
];

export const PRIOR_WEIGHTS: Readonly<FeatureVector> = {
  bias: -1.5,
  fusion: 0.9,
  genre: 0.8,
  metadata: 0.4,
  semantic: 0.5,
  recency: 0.2,
  community: 0.3,
  local: 0.2,
};

/** Kids profiles weight local/genre/theme familiarity higher and adult critic/box-office signals lower. */
export const KIDS_PRIOR_WEIGHTS: Readonly<FeatureVector> = {
  bias: -1.5,
  fusion: 0.8,
  genre: 1.0,
  metadata: 0.1,
  semantic: 0.6,
  recency: 0.1,
  community: 0.2,
  local: 0.5,
};

const WEIGHT_BOUNDS: Record<RankerFeature, [number, number]> = {
  bias: [-3.5, 1.0],
  fusion: [-0.5, 2.5],
  genre: [-0.5, 2.5],
  metadata: [-0.5, 2.0],
  semantic: [-0.5, 2.0],
  recency: [-1.0, 1.5],
  community: [-0.5, 1.5],
  local: [-0.5, 1.5],
};

const L2_PRIOR_LAMBDA = 0.05;
const NEGATIVE_SETTLE_MS = 15 * 60_000; // Wait 15m before treating an unclicked impression as a weak negative.
const MAX_NEG_PER_POS_RATIO = 4;

const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (!initialized.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS recommendation_online_model (
      profile_id TEXT PRIMARY KEY,
      weights_json TEXT NOT NULL,
      updates INTEGER NOT NULL DEFAULT 0,
      positives INTEGER NOT NULL DEFAULT 0,
      negatives INTEGER NOT NULL DEFAULT 0,
      shadow_evaluated INTEGER NOT NULL DEFAULT 0,
      online_wins INTEGER NOT NULL DEFAULT 0,
      baseline_wins INTEGER NOT NULL DEFAULT 0,
      ties INTEGER NOT NULL DEFAULT 0,
      online_brier_sum REAL NOT NULL DEFAULT 0,
      baseline_brier_sum REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recommendation_online_candidates (
      profile_id TEXT NOT NULL, row_id TEXT NOT NULL, content_key TEXT NOT NULL,
      features_json TEXT NOT NULL, baseline_rank INTEGER NOT NULL, online_rank INTEGER NOT NULL,
      baseline_prob REAL NOT NULL, online_prob REAL NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id, row_id, content_key)
    );
    CREATE TABLE IF NOT EXISTS recommendation_online_examples (
      profile_id TEXT NOT NULL, recommendation_id TEXT NOT NULL, content_key TEXT NOT NULL, row_id TEXT NOT NULL,
      features_json TEXT NOT NULL, baseline_rank INTEGER NOT NULL, online_rank INTEGER NOT NULL,
      baseline_prob REAL NOT NULL, online_prob REAL NOT NULL,
      exposed_at INTEGER NOT NULL, positive_strength REAL NOT NULL DEFAULT 0,
      trained_weight REAL NOT NULL DEFAULT 0, trained_label INTEGER NOT NULL DEFAULT -1,
      evaluated INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id, recommendation_id, content_key)
    );
    CREATE INDEX IF NOT EXISTS recommendation_online_examples_pending
      ON recommendation_online_examples(trained_label, exposed_at);`);
    const modelCols = new Set((db.prepare('PRAGMA table_info(recommendation_online_model)').all() as Array<{ name: string }>).map(c => c.name));
    if (!modelCols.has('positive_evaluated')) {
      db.exec('ALTER TABLE recommendation_online_model ADD COLUMN positive_evaluated INTEGER NOT NULL DEFAULT 0');
    }
    if (!modelCols.has('positive_brier_sum')) {
      db.exec('ALTER TABLE recommendation_online_model ADD COLUMN positive_brier_sum REAL NOT NULL DEFAULT 0');
    }
    initialized.add(db);
  }
  return db;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const sigmoid = (z: number) => 1 / (1 + Math.exp(-clamp(z, -20, 20)));

export function predictProbability(weights: FeatureVector, features: FeatureVector): number {
  let dot = 0;
  for (const name of FEATURE_NAMES) dot += (weights[name] ?? PRIOR_WEIGHTS[name]) * (features[name] ?? 0);
  return sigmoid(dot);
}

interface ModelRow {
  profile_id: string;
  weights_json: string;
  updates: number;
  positives: number;
  negatives: number;
  shadow_evaluated: number;
  online_wins: number;
  baseline_wins: number;
  ties: number;
  online_brier_sum: number;
  baseline_brier_sum: number;
  positive_evaluated: number;
  positive_brier_sum: number;
  updated_at: number;
}

function isKidsProfileId(profileId: string): boolean {
  if (profileId === KIDS_PRIOR_ID) return true;
  if (profileId === HOUSEHOLD_PRIOR_ID) return false;
  const profiles = readState<Array<{ id: string; historyUserId?: string; isKids?: boolean }>>('profiles', []);
  return Boolean(profiles.find(p => p.id === profileId || p.historyUserId === profileId)?.isKids);
}

function tierPriorId(profileId: string): string {
  return isKidsProfileId(profileId) ? KIDS_PRIOR_ID : HOUSEHOLD_PRIOR_ID;
}

function staticPriorFor(profileId: string): Readonly<FeatureVector> {
  return isKidsProfileId(profileId) ? KIDS_PRIOR_WEIGHTS : PRIOR_WEIGHTS;
}

function loadModel(profileId: string, initialWeights?: Readonly<FeatureVector>): { weights: FeatureVector; row: ModelRow } {
  const db = database();
  const pid = (profileId || 'default').trim() || 'default';
  const fallback = initialWeights || staticPriorFor(pid);
  const existing = db.prepare('SELECT * FROM recommendation_online_model WHERE profile_id=?').get(pid) as ModelRow | undefined;
  if (existing) {
    const parsed = JSON.parse(existing.weights_json) as Partial<FeatureVector>;
    const weights = Object.fromEntries(FEATURE_NAMES.map(k => [k, Number.isFinite(parsed[k]) ? parsed[k]! : fallback[k]])) as FeatureVector;
    return { weights, row: existing };
  }
  const now = Date.now();
  const row: ModelRow = {
    profile_id: pid,
    weights_json: JSON.stringify(fallback),
    updates: 0,
    positives: 0,
    negatives: 0,
    shadow_evaluated: 0,
    online_wins: 0,
    baseline_wins: 0,
    ties: 0,
    online_brier_sum: 0,
    baseline_brier_sum: 0,
    positive_evaluated: 0,
    positive_brier_sum: 0,
    updated_at: now,
  };
  db.prepare(`INSERT OR IGNORE INTO recommendation_online_model
    (profile_id, weights_json, updates, positives, negatives, shadow_evaluated, online_wins, baseline_wins, ties,
     online_brier_sum, baseline_brier_sum, positive_evaluated, positive_brier_sum, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.profile_id, row.weights_json, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now
  );
  return { weights: { ...fallback }, row };
}

/** Load a profile's model, warm-starting from its tier's shared prior (adult household or kids) if new. */
function loadProfileWithPrior(profileId: string): { weights: FeatureVector; row: ModelRow; priorWeights: FeatureVector; sharedId: string } {
  const sharedId = tierPriorId(profileId);
  const { weights: sharedWeights } = loadModel(sharedId, staticPriorFor(sharedId));
  const { weights, row } = loadModel(profileId, sharedWeights);
  return { weights, row, priorWeights: sharedWeights, sharedId };
}

export function extractCandidateFeatures(
  item: MediaItem,
  context: {
    signals: RecommendationSignals;
    fusionScore: number;
    maxFusionScore: number;
    metadataSupport: number;
    semanticSimilarity: number;
    maxGenreWeight: number;
    currentYear: number;
  },
): FeatureVector {
  const genres = item.genres || [];
  let posSum = 0;
  let posMax = 0;
  let posHits = 0;
  let negSum = 0;
  for (const g of genres) {
    const w = context.signals.genreWeights.get(g.toLowerCase()) || 0;
    if (w > 0) {
      posSum += w;
      if (w > posMax) posMax = w;
      posHits++;
    } else if (w < 0) {
      negSum += w;
    }
  }
  const posScore = posHits > 0 && context.maxGenreWeight > 0
    ? (0.6 * posMax + 0.4 * (posSum / Math.min(3, posHits))) / context.maxGenreWeight
    : 0;
  const negPenalty = negSum < 0 && context.maxGenreWeight > 0
    ? Math.min(0.8, Math.abs(negSum) / (context.maxGenreWeight * 2))
    : 0;
  const genreAffinity = clamp(posScore - negPenalty, 0, 1);
  const year = item.year || 0;
  const recency = year > 0 ? clamp(Math.exp(-Math.max(0, context.currentYear - year) / 8), 0, 1) : 0;
  const rating = item.communityRating || 0;
  const community = rating > 0 ? clamp((rating - 5) / 5, 0, 1) : 0.35;
  return {
    bias: 1,
    fusion: context.maxFusionScore > 0 ? clamp(context.fusionScore / context.maxFusionScore, 0, 1) : 0,
    genre: genreAffinity,
    metadata: clamp(context.metadataSupport / 1.5, 0, 1),
    semantic: clamp(context.semanticSimilarity, 0, 1),
    recency,
    community,
    local: item.source === 'native' ? 1 : 0,
  };
}

/**
 * Snapshot candidate features and shadow ranks at feed-build time.
 * Strictly shadow mode: never modifies live row ordering or returned items.
 */
export function rememberOnlineCandidates(
  profileId: string,
  rows: MediaRowSection[],
  params: {
    signals: RecommendationSignals;
    fusionScores: Map<string, number>;
    metadataSupport: Map<string, number>;
    semanticScores: Map<string, number>;
  },
) {
  const started = performance.now();
  try {
    const db = database();
    const pid = (profileId || 'default').trim() || 'default';
    const now = Date.now();
    const { weights } = loadProfileWithPrior(pid);
    const baselinePrior = staticPriorFor(pid);
    const maxFusionScore = Math.max(1e-6, ...params.fusionScores.values());
    const maxGenreWeight = Math.max(1e-6, ...params.signals.genreWeights.values());
    const currentYear = new Date(now).getFullYear();

    db.prepare('DELETE FROM recommendation_online_candidates WHERE created_at<?').run(now - 86_400_000);
    const upsert = db.prepare(`INSERT INTO recommendation_online_candidates VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(profile_id, row_id, content_key) DO UPDATE SET
        features_json=excluded.features_json, baseline_rank=excluded.baseline_rank, online_rank=excluded.online_rank,
        baseline_prob=excluded.baseline_prob, online_prob=excluded.online_prob, created_at=excluded.created_at`);

    const writes: SQLInputValue[][] = [];
    for (const row of rows) {
      if (!row.items.length) continue;
      const scored = row.items.map((item, baselineIdx) => {
        const key = candidateKey(item);
        const features = extractCandidateFeatures(item, {
          signals: params.signals,
          fusionScore: params.fusionScores.get(key) || 0,
          maxFusionScore,
          metadataSupport: params.metadataSupport.get(key) || 0,
          semanticSimilarity: params.semanticScores.get(key) || 0,
          maxGenreWeight,
          currentYear,
        });
        const baselineProb = predictProbability(baselinePrior, features);
        const onlineProb = predictProbability(weights, features);
        return { key, features, baselineRank: baselineIdx + 1, baselineProb, onlineProb };
      });

      const byOnline = [...scored].sort((a, b) => b.onlineProb - a.onlineProb || a.baselineRank - b.baselineRank);
      const onlineRankMap = new Map(byOnline.map((entry, idx) => [entry.key, idx + 1]));

      for (const entry of scored) {
        writes.push([
          pid, row.id, entry.key, JSON.stringify(entry.features),
          entry.baselineRank, onlineRankMap.get(entry.key) || entry.baselineRank,
          entry.baselineProb, entry.onlineProb, now,
        ]);
      }
    }
    stateWriteBatches(db, writes, values => { upsert.run(...values); });
    observeRecommendation('online-ranker', 'shadow', performance.now() - started);
  } catch {
    observeRecommendation('online-ranker', 'failed', performance.now() - started);
  }
}

function applyModelUpdate(
  targetId: string,
  priorWeights: Readonly<FeatureVector>,
  features: FeatureVector,
  label: 0 | 1,
  sampleWeight: number,
  evalInfo?: { baselineRank: number; onlineRank: number; baselineProb: number; onlineProb: number },
) {
  const db = database();
  const { weights, row } = loadModel(targetId, priorWeights);
  const pred = predictProbability(weights, features);
  const lr = 0.08 / Math.sqrt(1 + row.updates / 20);
  const err = label - pred;

  for (const name of FEATURE_NAMES) {
    const [minW, maxW] = WEIGHT_BOUNDS[name];
    const grad = err * (features[name] ?? 0) - L2_PRIOR_LAMBDA * (weights[name] - priorWeights[name]);
    weights[name] = clamp(weights[name] + lr * sampleWeight * grad, minW, maxW);
  }

  let shadowEvaluated = row.shadow_evaluated;
  let onlineWins = row.online_wins;
  let baselineWins = row.baseline_wins;
  let ties = row.ties;
  let onlineBrierSum = row.online_brier_sum;
  let baselineBrierSum = row.baseline_brier_sum;
  let positiveEvaluated = row.positive_evaluated || 0;
  let positiveBrierSum = row.positive_brier_sum || 0;

  if (evalInfo) {
    shadowEvaluated += 1;
    onlineBrierSum += (label - evalInfo.onlineProb) ** 2;
    baselineBrierSum += (label - evalInfo.baselineProb) ** 2;
    if (label === 1) {
      positiveEvaluated += 1;
      positiveBrierSum += (1 - evalInfo.onlineProb) ** 2;
      if (evalInfo.onlineRank < evalInfo.baselineRank) onlineWins += 1;
      else if (evalInfo.baselineRank < evalInfo.onlineRank) baselineWins += 1;
      else ties += 1;
    }
  }

  db.prepare(`UPDATE recommendation_online_model SET
    weights_json=?, updates=updates+1, positives=positives+?, negatives=negatives+?,
    shadow_evaluated=?, online_wins=?, baseline_wins=?, ties=?,
    online_brier_sum=?, baseline_brier_sum=?, positive_evaluated=?, positive_brier_sum=?, updated_at=?
    WHERE profile_id=?`).run(
    JSON.stringify(weights),
    label === 1 ? 1 : 0,
    label === 0 ? 1 : 0,
    shadowEvaluated, onlineWins, baselineWins, ties,
    onlineBrierSum, baselineBrierSum, positiveEvaluated, positiveBrierSum, Date.now(), targetId,
  );
}

function applySgdStep(
  profileId: string,
  features: FeatureVector,
  label: 0 | 1,
  sampleWeight: number,
  evalInfo?: { baselineRank: number; onlineRank: number; baselineProb: number; onlineProb: number },
) {
  const { priorWeights, sharedId } = loadProfileWithPrior(profileId);
  // 1) Update the profile's own weights regularized toward its tier's shared prior.
  applyModelUpdate(profileId, priorWeights, features, label, sampleWeight, evalInfo);
  // 2) Gently update the tier's shared prior (anonymous signal weights only; adults and kids stay strictly separate).
  if (profileId !== sharedId) {
    applyModelUpdate(sharedId, staticPriorFor(sharedId), features, label, sampleWeight * 0.5);
  }
}

/**
 * Record an attributed recommendation event for shadow online learning.
 * Impressions snapshot the candidate; plays and 2+ min watches perform incremental SGD updates.
 */
export function recordOnlineOutcome(
  profileId: string,
  key: string,
  origin: RecommendationOrigin,
  event: string,
  seconds = 0,
  snapshot?: { features_json: string; baseline_rank: number; online_rank: number; baseline_prob: number; online_prob: number },
  observedAt = Date.now(),
) {
  try {
    const db = database();
    const pid = (profileId || 'default').trim() || 'default';
    const now = Number.isFinite(observedAt) && observedAt > 0 ? observedAt : Date.now();

    let example = db.prepare(
      'SELECT * FROM recommendation_online_examples WHERE profile_id=? AND recommendation_id=? AND content_key=?'
    ).get(pid, origin.id, key) as {
      features_json: string; baseline_rank: number; online_rank: number;
      baseline_prob: number; online_prob: number;
      positive_strength: number; trained_weight: number; trained_label: number; evaluated: number;
    } | undefined;

    if (!example) {
      const candidate = snapshot || db.prepare(
        'SELECT features_json, baseline_rank, online_rank, baseline_prob, online_prob FROM recommendation_online_candidates WHERE profile_id=? AND row_id=? AND content_key=? AND created_at>?'
      ).get(pid, origin.rowId, key, now - 86_400_000) as {
        features_json: string; baseline_rank: number; online_rank: number; baseline_prob: number; online_prob: number;
      } | undefined;
      if (!candidate) return;
      db.prepare(`INSERT OR IGNORE INTO recommendation_online_examples
        (profile_id, recommendation_id, content_key, row_id, features_json, baseline_rank, online_rank, baseline_prob, online_prob, exposed_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        pid, origin.id, key, origin.rowId,
        candidate.features_json, candidate.baseline_rank, candidate.online_rank,
        candidate.baseline_prob, candidate.online_prob, now, now,
      );
      example = {
        ...candidate, positive_strength: 0, trained_weight: 0, trained_label: -1, evaluated: 0,
      };
    }

    let targetStrength = example.positive_strength;
    if (event === 'play') targetStrength = Math.max(targetStrength, 0.5);
    else if (event === 'complete' || (event === 'watch' && seconds >= 120)) targetStrength = Math.max(targetStrength, 1.0);

    if (targetStrength > example.positive_strength) {
      const deltaWeight = targetStrength - (example.trained_label === 1 ? example.trained_weight : 0);
      if (deltaWeight > 0) {
        const features = JSON.parse(example.features_json) as FeatureVector;
        const evalInfo = example.evaluated === 0
          ? { baselineRank: example.baseline_rank, onlineRank: example.online_rank, baselineProb: example.baseline_prob, onlineProb: example.online_prob }
          : undefined;
        applySgdStep(pid, features, 1, deltaWeight, evalInfo);
        db.prepare(`UPDATE recommendation_online_examples
          SET positive_strength=?, trained_weight=?, trained_label=1, evaluated=1, updated_at=?
          WHERE profile_id=? AND recommendation_id=? AND content_key=?`).run(
          targetStrength, targetStrength, now, pid, origin.id, key,
        );
      }
    }
  } catch {
    // Shadow learning must never interrupt browsing or playback.
  }
}

/**
 * Process settled unclicked impressions (>15m old) as bounded weak negatives so the
 * online ranker learns both what gets watched and what consistently gets ignored.
 */
export function processPendingOnlineNegatives(nowMs = Date.now(), limit = 25): number {
  try {
    const db = database();
    db.prepare('DELETE FROM recommendation_online_examples WHERE updated_at<?').run(nowMs - 90 * 86_400_000);
    const pending = db.prepare(`SELECT profile_id, recommendation_id, content_key, features_json, baseline_rank, online_rank, baseline_prob, online_prob
      FROM recommendation_online_examples
      WHERE trained_label=-1 AND positive_strength=0 AND exposed_at<=?
      ORDER BY exposed_at ASC LIMIT ?`).all(nowMs - NEGATIVE_SETTLE_MS, limit) as Array<{
        profile_id: string; recommendation_id: string; content_key: string; features_json: string;
        baseline_rank: number; online_rank: number; baseline_prob: number; online_prob: number;
      }>;

    let processed = 0;
    const modelCache = new Map<string, { positives: number; negatives: number }>();
    for (const row of pending) {
      let counts = modelCache.get(row.profile_id);
      if (!counts) {
        const { row: model } = loadModel(row.profile_id);
        counts = { positives: model.positives, negatives: model.negatives };
        modelCache.set(row.profile_id, counts);
      }
      // Keep negative updates balanced against positives (with a small floor of 8 negatives) so pure scrolling doesn't collapse weights.
      const maxNegatives = Math.max(8, counts.positives * MAX_NEG_PER_POS_RATIO);
      if (counts.negatives >= maxNegatives) {
        db.prepare('UPDATE recommendation_online_examples SET trained_label=-2, updated_at=? WHERE profile_id=? AND recommendation_id=? AND content_key=?')
          .run(nowMs, row.profile_id, row.recommendation_id, row.content_key);
        continue;
      }
      const features = JSON.parse(row.features_json) as FeatureVector;
      applySgdStep(row.profile_id, features, 0, 0.15, {
        baselineRank: row.baseline_rank, onlineRank: row.online_rank,
        baselineProb: row.baseline_prob, onlineProb: row.online_prob,
      });
      counts.negatives += 1;
      db.prepare('UPDATE recommendation_online_examples SET trained_label=0, trained_weight=0.15, evaluated=1, updated_at=? WHERE profile_id=? AND recommendation_id=? AND content_key=?')
        .run(nowMs, row.profile_id, row.recommendation_id, row.content_key);
      processed++;
    }
    return processed;
  } catch {
    return 0;
  }
}

export function resetOnlineRanker(profileId: string) {
  const db = database();
  const pid = (profileId || 'default').trim() || 'default';
  for (const table of ['recommendation_online_model', 'recommendation_online_candidates', 'recommendation_online_examples']) {
    db.prepare(`DELETE FROM ${table} WHERE profile_id=?`).run(pid);
  }
}

export function onlineRankerDiagnostics(profiles: Array<{ id: string; historyUserId?: string; name: string }>) {
  const db = database();
  const models = db.prepare('SELECT * FROM recommendation_online_model ORDER BY updated_at DESC').all() as unknown as ModelRow[];
  const pendingCount = Number((db.prepare('SELECT COUNT(*) n FROM recommendation_online_examples WHERE trained_label=-1').get() as { n: number } | undefined)?.n || 0);
  return {
    mode: 'shadow',
    pendingExposures: pendingCount,
    profiles: models.map(m => {
      const parsed = JSON.parse(m.weights_json) as Partial<FeatureVector>;
      const priorRef = staticPriorFor(m.profile_id);
      const name = m.profile_id === HOUSEHOLD_PRIOR_ID
        ? 'Household prior (adults, shared)'
        : m.profile_id === KIDS_PRIOR_ID
          ? 'Kids prior (shared)'
          : profiles.find(p => p.id === m.profile_id || p.historyUserId === m.profile_id)?.name || 'Other profile';
      return {
        profile: name,
        updates: m.updates,
        positives: m.positives,
        negatives: m.negatives,
        shadowEvaluated: m.shadow_evaluated,
        onlineWins: m.online_wins,
        baselineWins: m.baseline_wins,
        ties: m.ties,
        onlineBrier: m.shadow_evaluated > 0 ? m.online_brier_sum / m.shadow_evaluated : null,
        baselineBrier: m.shadow_evaluated > 0 ? m.baseline_brier_sum / m.shadow_evaluated : null,
        positiveBrier: (m.positive_evaluated || 0) > 0 ? (m.positive_brier_sum || 0) / m.positive_evaluated : null,
        updatedAt: m.updated_at,
        weights: FEATURE_NAMES.map(feature => ({
          feature,
          weight: Number((parsed[feature] ?? priorRef[feature]).toFixed(3)),
          prior: priorRef[feature],
        })),
      };
    }),
  };
}
