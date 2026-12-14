import { randomUUID } from 'node:crypto';
import { readState, stateDatabase } from '@/state/database';
import { HOUSEHOLD_PRIOR_ID, KIDS_PRIOR_ID } from '@/lib/recommendation-online-ranker';
import {
  DEFAULT_STAGE_CONFIG,
  MODEL_ARCH_V2,
  MODEL_SCHEMA_VERSION,
  type AdamState,
  type CheckpointSummary,
  type ModelStage,
  type RecommenderStageConfig,
  type TrainingEventExport,
  type WideDeepFMWeights,
} from './types';
import {
  TOTAL_V2_PARAMS,
  cloneWeights,
  createAdamState,
  createInitialWeights,
  deserializeAdamState,
  deserializeWeights,
  serializeAdamState,
  serializeWeights,
} from './model-v2';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const MAX_REPLAY_PER_PROFILE = 1500;
const MAX_EVENTS_RETAINED = 50000;

export function ensureRegistryTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommender_models_v2 (
        profile_id TEXT PRIMARY KEY,
        architecture TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        param_count INTEGER NOT NULL,
        weights_blob BLOB NOT NULL,
        adam_blob BLOB NOT NULL,
        updates INTEGER NOT NULL DEFAULT 0,
        positives INTEGER NOT NULL DEFAULT 0,
        negatives INTEGER NOT NULL DEFAULT 0,
        shadow_evaluated INTEGER NOT NULL DEFAULT 0,
        v2_wins INTEGER NOT NULL DEFAULT 0,
        baseline_wins INTEGER NOT NULL DEFAULT 0,
        ties INTEGER NOT NULL DEFAULT 0,
        v2_brier_sum REAL NOT NULL DEFAULT 0,
        baseline_brier_sum REAL NOT NULL DEFAULT 0,
        warm_started_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recommender_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        architecture TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        param_count INTEGER NOT NULL,
        updates INTEGER NOT NULL,
        note TEXT NOT NULL,
        metrics_json TEXT NOT NULL,
        weights_blob BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rec_ckpt_profile ON recommender_checkpoints(profile_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS recommender_candidates_v2 (
        profile_id TEXT NOT NULL,
        row_id TEXT NOT NULL,
        content_key TEXT NOT NULL,
        features_json TEXT NOT NULL,
        baseline_rank INTEGER NOT NULL,
        v2_rank INTEGER NOT NULL,
        baseline_prob REAL NOT NULL,
        v2_prob REAL NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id, row_id, content_key)
      );

      CREATE TABLE IF NOT EXISTS recommender_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schema_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        profile_id TEXT NOT NULL,
        recommendation_id TEXT NOT NULL,
        row_id TEXT NOT NULL,
        content_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        label INTEGER NOT NULL DEFAULT -1,
        sample_weight REAL NOT NULL DEFAULT 0,
        watch_seconds INTEGER NOT NULL DEFAULT 0,
        context_json TEXT NOT NULL DEFAULT '{}',
        features_json TEXT NOT NULL,
        baseline_prob REAL NOT NULL,
        v1_prob REAL NOT NULL DEFAULT 0,
        v2_prob REAL NOT NULL,
        baseline_rank INTEGER NOT NULL,
        v2_rank INTEGER NOT NULL,
        settled INTEGER NOT NULL DEFAULT 0,
        evaluated INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rec_events_lookup ON recommender_events(profile_id, recommendation_id, content_key);
      CREATE INDEX IF NOT EXISTS idx_rec_events_pending ON recommender_events(settled, created_at);
      CREATE INDEX IF NOT EXISTS idx_rec_events_eval ON recommender_events(profile_id, evaluated, created_at DESC);

      CREATE TABLE IF NOT EXISTS recommender_replay (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id TEXT NOT NULL,
        content_key TEXT NOT NULL,
        row_id TEXT NOT NULL,
        label INTEGER NOT NULL,
        sample_weight REAL NOT NULL,
        features_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rec_replay_profile ON recommender_replay(profile_id, label, created_at DESC);
    `);
    ready.add(db);
  }
  return db;
}

export function isKidsProfile(profileId: string): boolean {
  if (profileId === KIDS_PRIOR_ID) return true;
  if (profileId === HOUSEHOLD_PRIOR_ID) return false;
  const profiles = readState<Array<{ id: string; historyUserId?: string; isKids?: boolean }>>('profiles', []);
  return Boolean(profiles.find(p => p.id === profileId || p.historyUserId === profileId)?.isKids);
}

export function tierPriorIdFor(profileId: string): string {
  return isKidsProfile(profileId) ? KIDS_PRIOR_ID : HOUSEHOLD_PRIOR_ID;
}

export interface StoredModelV2 {
  profileId: string;
  weights: WideDeepFMWeights;
  adam: AdamState;
  updates: number;
  positives: number;
  negatives: number;
  shadowEvaluated: number;
  v2Wins: number;
  baselineWins: number;
  ties: number;
  v2BrierSum: number;
  baselineBrierSum: number;
  warmStartedAt: number;
  updatedAt: number;
}

export function loadModelV2(profileId: string, fallbackWeights?: WideDeepFMWeights): StoredModelV2 {
  const db = ensureRegistryTables();
  const pid = (profileId || 'default').trim() || 'default';
  const row = db.prepare('SELECT * FROM recommender_models_v2 WHERE profile_id=?').get(pid) as Record<string, unknown> | undefined;
  if (row && Number(row.schema_version) === MODEL_SCHEMA_VERSION && Number(row.param_count) === TOTAL_V2_PARAMS) {
    return {
      profileId: pid,
      weights: deserializeWeights(row.weights_blob as Uint8Array),
      adam: deserializeAdamState(row.adam_blob as Uint8Array),
      updates: Number(row.updates || 0),
      positives: Number(row.positives || 0),
      negatives: Number(row.negatives || 0),
      shadowEvaluated: Number(row.shadow_evaluated || 0),
      v2Wins: Number(row.v2_wins || 0),
      baselineWins: Number(row.baseline_wins || 0),
      ties: Number(row.ties || 0),
      v2BrierSum: Number(row.v2_brier_sum || 0),
      baselineBrierSum: Number(row.baseline_brier_sum || 0),
      warmStartedAt: Number(row.warm_started_at || 0),
      updatedAt: Number(row.updated_at || Date.now()),
    };
  }

  const weights = fallbackWeights ? cloneWeights(fallbackWeights) : createInitialWeights(pid, isKidsProfile(pid));
  const adam = createAdamState();
  const now = Date.now();
  db.prepare(`
    INSERT OR REPLACE INTO recommender_models_v2
    (profile_id, architecture, schema_version, param_count, weights_blob, adam_blob,
     updates, positives, negatives, shadow_evaluated, v2_wins, baseline_wins, ties,
     v2_brier_sum, baseline_brier_sum, warm_started_at, updated_at)
    VALUES (?,?,?,?,?,?,0,0,0,0,0,0,0,0,0,0,?)
  `).run(pid, MODEL_ARCH_V2, MODEL_SCHEMA_VERSION, TOTAL_V2_PARAMS, serializeWeights(weights), serializeAdamState(adam), now);

  return {
    profileId: pid,
    weights,
    adam,
    updates: 0,
    positives: 0,
    negatives: 0,
    shadowEvaluated: 0,
    v2Wins: 0,
    baselineWins: 0,
    ties: 0,
    v2BrierSum: 0,
    baselineBrierSum: 0,
    warmStartedAt: 0,
    updatedAt: now,
  };
}

export function loadProfileModelWithPrior(profileId: string): {
  model: StoredModelV2;
  priorModel: StoredModelV2;
  sharedId: string;
} {
  const sharedId = tierPriorIdFor(profileId);
  const priorModel = loadModelV2(sharedId);
  const model = loadModelV2(profileId, priorModel.weights);
  return { model, priorModel, sharedId };
}

export function saveModelV2(model: StoredModelV2): void {
  const db = ensureRegistryTables();
  db.prepare(`
    UPDATE recommender_models_v2
    SET weights_blob=?, adam_blob=?, updates=?, positives=?, negatives=?,
        shadow_evaluated=?, v2_wins=?, baseline_wins=?, ties=?,
        v2_brier_sum=?, baseline_brier_sum=?, warm_started_at=?, updated_at=?
    WHERE profile_id=?
  `).run(
    serializeWeights(model.weights),
    serializeAdamState(model.adam),
    model.updates,
    model.positives,
    model.negatives,
    model.shadowEvaluated,
    model.v2Wins,
    model.baselineWins,
    model.ties,
    model.v2BrierSum,
    model.baselineBrierSum,
    model.warmStartedAt,
    model.updatedAt,
    model.profileId,
  );
}

export function getStageConfig(): RecommenderStageConfig {
  const db = ensureRegistryTables();
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE name='recommender_stage_config'").get() as { value?: string } | undefined;
    if (!row?.value) return { ...DEFAULT_STAGE_CONFIG };
    const parsed = JSON.parse(row.value) as Partial<RecommenderStageConfig>;
    const stage: ModelStage = parsed.stage === 'blended' || parsed.stage === 'live' ? parsed.stage : 'shadow';
    const blendWeight = typeof parsed.blendWeight === 'number' && Number.isFinite(parsed.blendWeight)
      ? Math.max(0.05, Math.min(1, parsed.blendWeight))
      : DEFAULT_STAGE_CONFIG.blendWeight;
    const minEval = typeof parsed.minEvaluatedForAutoPromote === 'number' && Number.isFinite(parsed.minEvaluatedForAutoPromote)
      ? Math.max(5, Math.round(parsed.minEvaluatedForAutoPromote))
      : DEFAULT_STAGE_CONFIG.minEvaluatedForAutoPromote;
    return { stage, blendWeight, minEvaluatedForAutoPromote: minEval };
  } catch {
    return { ...DEFAULT_STAGE_CONFIG };
  }
}

export function saveStageConfig(patch: Partial<RecommenderStageConfig>): RecommenderStageConfig {
  const cur = getStageConfig();
  const next: RecommenderStageConfig = {
    stage: patch.stage === 'shadow' || patch.stage === 'blended' || patch.stage === 'live' ? patch.stage : cur.stage,
    blendWeight: typeof patch.blendWeight === 'number' && Number.isFinite(patch.blendWeight)
      ? Math.max(0.05, Math.min(1, Number(patch.blendWeight.toFixed(2))))
      : cur.blendWeight,
    minEvaluatedForAutoPromote: typeof patch.minEvaluatedForAutoPromote === 'number' && Number.isFinite(patch.minEvaluatedForAutoPromote)
      ? Math.max(5, Math.round(patch.minEvaluatedForAutoPromote))
      : cur.minEvaluatedForAutoPromote,
  };
  ensureRegistryTables().prepare(
    "INSERT INTO metadata(name,value) VALUES('recommender_stage_config',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
  ).run(JSON.stringify(next));
  return next;
}

export function createCheckpoint(profileId: string, note = 'Manual checkpoint'): CheckpointSummary {
  const db = ensureRegistryTables();
  const model = loadModelV2(profileId);
  const rankMetrics = computeRankingMetrics(profileId);
  const checkpointId = `ckpt_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = Date.now();
  const metrics = {
    brier: model.shadowEvaluated > 0 ? model.v2BrierSum / model.shadowEvaluated : null,
    auc: rankMetrics.v2Auc,
    ndcg10: rankMetrics.v2Ndcg10,
    evaluated: model.shadowEvaluated,
  };
  db.prepare(`
    INSERT INTO recommender_checkpoints
    (checkpoint_id, profile_id, architecture, schema_version, param_count, updates, note, metrics_json, weights_blob, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    checkpointId, model.profileId, MODEL_ARCH_V2, MODEL_SCHEMA_VERSION,
    TOTAL_V2_PARAMS, model.updates, note.slice(0, 140), JSON.stringify(metrics),
    serializeWeights(model.weights), now,
  );
  // Keep latest 25 checkpoints per profile
  db.prepare(`
    DELETE FROM recommender_checkpoints
    WHERE profile_id=? AND checkpoint_id NOT IN (
      SELECT checkpoint_id FROM recommender_checkpoints WHERE profile_id=? ORDER BY created_at DESC LIMIT 25
    )
  `).run(model.profileId, model.profileId);

  return {
    checkpointId,
    profileId: model.profileId,
    architecture: MODEL_ARCH_V2,
    paramCount: TOTAL_V2_PARAMS,
    updates: model.updates,
    note: note.slice(0, 140),
    brier: metrics.brier,
    auc: metrics.auc,
    createdAt: now,
  };
}

export function listCheckpoints(profileId?: string): CheckpointSummary[] {
  const db = ensureRegistryTables();
  const rows = (profileId
    ? db.prepare('SELECT checkpoint_id, profile_id, architecture, param_count, updates, note, metrics_json, created_at FROM recommender_checkpoints WHERE profile_id=? ORDER BY created_at DESC LIMIT 30').all(profileId)
    : db.prepare('SELECT checkpoint_id, profile_id, architecture, param_count, updates, note, metrics_json, created_at FROM recommender_checkpoints ORDER BY created_at DESC LIMIT 40').all()
  ) as Array<Record<string, unknown>>;

  return rows.map(r => {
    let parsed: { brier?: number | null; auc?: number | null } = {};
    try { parsed = JSON.parse(String(r.metrics_json || '{}')); } catch {}
    return {
      checkpointId: String(r.checkpoint_id),
      profileId: String(r.profile_id),
      architecture: String(r.architecture),
      paramCount: Number(r.param_count || TOTAL_V2_PARAMS),
      updates: Number(r.updates || 0),
      note: String(r.note || ''),
      brier: parsed.brier ?? null,
      auc: parsed.auc ?? null,
      createdAt: Number(r.created_at || 0),
    };
  });
}

export function rollbackToCheckpoint(checkpointId: string): { ok: boolean; profileId?: string; updates?: number } {
  const db = ensureRegistryTables();
  const row = db.prepare('SELECT * FROM recommender_checkpoints WHERE checkpoint_id=?').get(checkpointId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false };
  const profileId = String(row.profile_id);
  const weights = deserializeWeights(row.weights_blob as Uint8Array);
  const current = loadModelV2(profileId);
  current.weights = weights;
  current.adam = createAdamState();
  current.updates = Number(row.updates || current.updates);
  current.updatedAt = Date.now();
  saveModelV2(current);
  return { ok: true, profileId, updates: current.updates };
}

export function addReplayExample(
  profileId: string,
  contentKey: string,
  rowId: string,
  label: 0 | 1,
  sampleWeight: number,
  features: number[],
  nowMs = Date.now(),
): void {
  const db = ensureRegistryTables();
  db.prepare(
    'INSERT INTO recommender_replay (profile_id, content_key, row_id, label, sample_weight, features_json, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(profileId, contentKey, rowId, label, sampleWeight, JSON.stringify(features), nowMs);

  const count = Number((db.prepare('SELECT COUNT(*) n FROM recommender_replay WHERE profile_id=?').get(profileId) as { n: number }).n || 0);
  if (count > MAX_REPLAY_PER_PROFILE + 100) {
    db.prepare(`
      DELETE FROM recommender_replay
      WHERE profile_id=? AND id NOT IN (
        SELECT id FROM recommender_replay WHERE profile_id=? ORDER BY created_at DESC LIMIT ?
      )
    `).run(profileId, profileId, MAX_REPLAY_PER_PROFILE);
  }
}

export function sampleReplayBatch(profileId: string, label: 0 | 1, limit: number): Array<{
  contentKey: string;
  rowId: string;
  label: 0 | 1;
  sampleWeight: number;
  features: number[];
}> {
  const db = ensureRegistryTables();
  const rows = db.prepare(
    'SELECT content_key, row_id, label, sample_weight, features_json FROM recommender_replay WHERE profile_id=? AND label=? ORDER BY RANDOM() LIMIT ?',
  ).all(profileId, label, limit) as Array<{
    content_key: string; row_id: string; label: number; sample_weight: number; features_json: string;
  }>;
  return rows.map(r => ({
    contentKey: r.content_key,
    rowId: r.row_id,
    label: r.label ? 1 : 0,
    sampleWeight: r.sample_weight,
    features: JSON.parse(r.features_json) as number[],
  }));
}

export function pruneEventLog(): void {
  const db = ensureRegistryTables();
  const count = Number((db.prepare('SELECT COUNT(*) n FROM recommender_events').get() as { n: number }).n || 0);
  if (count > MAX_EVENTS_RETAINED) {
    db.prepare('DELETE FROM recommender_events WHERE id NOT IN (SELECT id FROM recommender_events ORDER BY id DESC LIMIT ?)').run(MAX_EVENTS_RETAINED);
  }
}

/** Exact ROC-AUC via Mann-Whitney U statistic over labeled probability pairs. */
export function computeAuc(samples: Array<{ label: number; prob: number }>): number | null {
  const pos = samples.filter(s => s.label === 1).map(s => s.prob);
  const neg = samples.filter(s => s.label === 0).map(s => s.prob);
  if (pos.length < 2 || neg.length < 2) return null;
  let concordant = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) concordant += 1;
      else if (p === n) concordant += 0.5;
    }
  }
  return concordant / (pos.length * neg.length);
}

/** Exact AUC and NDCG@10 from evaluated append-only `recommender_events`. */
export function computeRankingMetrics(profileId?: string): {
  evaluatedCount: number;
  baselineAuc: number | null;
  v1Auc: number | null;
  v2Auc: number | null;
  baselineNdcg10: number | null;
  v2Ndcg10: number | null;
} {
  const db = ensureRegistryTables();
  const rows = (profileId
    ? db.prepare('SELECT label, baseline_prob, v1_prob, v2_prob, baseline_rank, v2_rank FROM recommender_events WHERE profile_id=? AND evaluated=1 AND label IN (0,1) ORDER BY created_at DESC LIMIT 2000').all(profileId)
    : db.prepare('SELECT label, baseline_prob, v1_prob, v2_prob, baseline_rank, v2_rank FROM recommender_events WHERE evaluated=1 AND label IN (0,1) ORDER BY created_at DESC LIMIT 2000').all()
  ) as Array<{
    label: number; baseline_prob: number; v1_prob: number; v2_prob: number; baseline_rank: number; v2_rank: number;
  }>;

  if (!rows.length) {
    return { evaluatedCount: 0, baselineAuc: null, v1Auc: null, v2Auc: null, baselineNdcg10: null, v2Ndcg10: null };
  }

  const baselineAuc = computeAuc(rows.map(r => ({ label: r.label, prob: r.baseline_prob })));
  const v1Samples = rows.filter(r => r.v1_prob > 0).map(r => ({ label: r.label, prob: r.v1_prob }));
  const v1Auc = computeAuc(v1Samples);
  const v2Auc = computeAuc(rows.map(r => ({ label: r.label, prob: r.v2_prob })));

  // NDCG@10 over positive watch events: 1 / log2(rank + 1) for rank <= 10, 0 otherwise
  const positives = rows.filter(r => r.label === 1);
  let baseNdcgSum = 0;
  let v2NdcgSum = 0;
  for (const p of positives) {
    baseNdcgSum += p.baseline_rank >= 1 && p.baseline_rank <= 10 ? 1 / Math.log2(p.baseline_rank + 1) : 0;
    v2NdcgSum += p.v2_rank >= 1 && p.v2_rank <= 10 ? 1 / Math.log2(p.v2_rank + 1) : 0;
  }

  return {
    evaluatedCount: rows.length,
    baselineAuc,
    v1Auc,
    v2Auc,
    baselineNdcg10: positives.length ? baseNdcgSum / positives.length : null,
    v2Ndcg10: positives.length ? v2NdcgSum / positives.length : null,
  };
}

export function exportTrainingDatasetJsonl(limit = 5000): string {
  const db = ensureRegistryTables();
  const safeLimit = Math.max(1, Math.min(25000, Math.round(limit)));
  const rows = db.prepare(
    'SELECT * FROM recommender_events WHERE label IN (0,1) ORDER BY id DESC LIMIT ?',
  ).all(safeLimit) as Array<Record<string, unknown>>;

  return rows.map(r => {
    const rec: TrainingEventExport = {
      schemaVersion: Number(r.schema_version || MODEL_SCHEMA_VERSION),
      id: Number(r.id),
      createdAt: Number(r.created_at),
      profileId: String(r.profile_id),
      recommendationId: String(r.recommendation_id),
      rowId: String(r.row_id),
      contentKey: String(r.content_key),
      eventType: String(r.event_type),
      label: Number(r.label),
      sampleWeight: Number(r.sample_weight),
      watchSeconds: Number(r.watch_seconds || 0),
      context: JSON.parse(String(r.context_json || '{}')),
      features: JSON.parse(String(r.features_json || '[]')),
      baselineProb: Number(r.baseline_prob || 0),
      v1Prob: Number(r.v1_prob || 0),
      v2Prob: Number(r.v2_prob || 0),
      baselineRank: Number(r.baseline_rank || 0),
      v2Rank: Number(r.v2_rank || 0),
    };
    return JSON.stringify(rec);
  }).join('\n');
}

export function resetProfileV2(profileId: string): void {
  const db = ensureRegistryTables();
  const pid = (profileId || 'default').trim() || 'default';
  db.prepare('DELETE FROM recommender_models_v2 WHERE profile_id=?').run(pid);
  db.prepare('DELETE FROM recommender_candidates_v2 WHERE profile_id=?').run(pid);
  db.prepare('DELETE FROM recommender_replay WHERE profile_id=?').run(pid);
}
