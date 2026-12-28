import { observationDatabase, pruneUnobservedExposures } from './observations';
import { resetRankingEvaluation } from './ranking-evaluation-store';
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
      CREATE TABLE IF NOT EXISTS recommender_checkpoint_state (
        checkpoint_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, adam_blob BLOB NOT NULL);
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

      CREATE TABLE IF NOT EXISTS recommender_replay_context (
        replay_id INTEGER PRIMARY KEY, item_embedding TEXT, user_embedding TEXT, opportunity TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS idx_rec_replay_opp ON recommender_replay_context(opportunity);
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
  revision:number;
}

export function loadModelV2(profileId: string, fallbackWeights?: WideDeepFMWeights): StoredModelV2 {
  const db = ensureRegistryTables();
  const pid = (profileId || 'default').trim() || 'default';
  const row = db.prepare('SELECT * FROM recommender_models_v2 WHERE profile_id=?').get(pid) as Record<string, unknown> | undefined;
  let decoded: {weights:WideDeepFMWeights;adam:AdamState}|undefined;
  if(row && Number(row.schema_version)===MODEL_SCHEMA_VERSION && Number(row.param_count)===TOTAL_V2_PARAMS){
    try{
      const weights=deserializeWeights(row.weights_blob as Uint8Array),adam=deserializeAdamState(row.adam_blob as Uint8Array);
      const finite=Object.values(weights).every(value=>typeof value==='number'?Number.isFinite(value):value.every(Number.isFinite));
      if(finite&&Number.isSafeInteger(adam.step)&&adam.step>=0&&adam.m.every(Number.isFinite)&&adam.v.every(v=>Number.isFinite(v)&&v>=0))decoded={weights,adam};
    }catch{/* Quarantine incompatible/corrupt artifacts; live fallback remains usable. */}
  }
  if (row && decoded) {
    return {
      profileId: pid,
      weights:decoded.weights,
      adam:decoded.adam,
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
      revision:Number(row.updated_at),
    };
  }

  if (row) {
    db.exec('CREATE TABLE IF NOT EXISTS recommender_legacy_models AS SELECT * FROM recommender_models_v2 WHERE 0');
    db.prepare('INSERT INTO recommender_legacy_models SELECT * FROM recommender_models_v2 WHERE profile_id=?').run(pid);
    db.prepare('DELETE FROM recommender_replay WHERE profile_id=?').run(pid);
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
    revision:now,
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
  model.updatedAt=Math.max(model.updatedAt,model.revision+1);
  const written=db.prepare(`
    UPDATE recommender_models_v2
    SET weights_blob=?, adam_blob=?, updates=?, positives=?, negatives=?,
        shadow_evaluated=?, v2_wins=?, baseline_wins=?, ties=?,
        v2_brier_sum=?, baseline_brier_sum=?, warm_started_at=?, updated_at=?
    WHERE profile_id=? AND updated_at=?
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
    model.revision,
  );
  if(!written.changes)throw new Error('Model changed during training; retry from latest checkpoint');
  model.revision=model.updatedAt;
}

export function getStageConfig(): RecommenderStageConfig {
  const db = ensureRegistryTables();
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE name='recommender_stage_config'").get() as { value?: string } | undefined;
    if (!row?.value) return { ...DEFAULT_STAGE_CONFIG };
    const parsed = JSON.parse(row.value) as Partial<RecommenderStageConfig>;
    const stage: ModelStage = process.env.RECOMMENDER_ALLOW_PROMOTION==='1' && (parsed.stage === 'blended' || parsed.stage === 'live') ? parsed.stage : 'shadow';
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
  if(patch.stage && patch.stage!=='shadow' && process.env.RECOMMENDER_ALLOW_PROMOTION!=='1')throw new Error('Learning-only mode: live promotion is disabled');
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
  const {weights: _weights, adam: _adam, ...state} = model;
  db.prepare('INSERT INTO recommender_checkpoint_state VALUES(?,?,?)').run(checkpointId,JSON.stringify(state),serializeAdamState(model.adam));
  // Keep latest 25 checkpoints per profile
  db.prepare(`
    DELETE FROM recommender_checkpoints
    WHERE profile_id=? AND checkpoint_id NOT IN (
      SELECT checkpoint_id FROM recommender_checkpoints WHERE profile_id=? ORDER BY created_at DESC LIMIT 25
    )
  `).run(model.profileId, model.profileId);

  db.prepare('DELETE FROM recommender_checkpoint_state WHERE checkpoint_id NOT IN (SELECT checkpoint_id FROM recommender_checkpoints)').run();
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
  if (!row || Number(row.schema_version) !== MODEL_SCHEMA_VERSION || Number(row.param_count) !== TOTAL_V2_PARAMS) return { ok: false };
  const profileId = String(row.profile_id);
  const weights = deserializeWeights(row.weights_blob as Uint8Array);
  const state = db.prepare('SELECT * FROM recommender_checkpoint_state WHERE checkpoint_id=?').get(checkpointId) as {state_json:string;adam_blob:Uint8Array}|undefined;
  if (!state) return {ok:false};
  const latest=loadModelV2(profileId);
  const current = { ...latest, ...JSON.parse(state.state_json), profileId,revision:latest.revision } as StoredModelV2;
  current.weights = weights;
  current.adam = deserializeAdamState(state.adam_blob);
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
  context?: {itemEmb?:ArrayLike<number>|null;userCentroid?:ArrayLike<number>|null;opportunity?:string},
): void {
  const db = ensureRegistryTables();
  const inserted = db.prepare(
    'INSERT INTO recommender_replay (profile_id, content_key, row_id, label, sample_weight, features_json, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(profileId, contentKey, rowId, label, sampleWeight, JSON.stringify(features), nowMs);
  if(context)db.prepare('INSERT INTO recommender_replay_context VALUES(?,?,?,?)').run(Number(inserted.lastInsertRowid),
    context.itemEmb?JSON.stringify(Array.from(context.itemEmb)):null,context.userCentroid?JSON.stringify(Array.from(context.userCentroid)):null,context.opportunity||'');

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
  itemEmb:number[]|null;userCentroid:number[]|null;opportunity:string;
}> {
  const db = ensureRegistryTables();
  const rows = db.prepare(
    'SELECT r.*,c.item_embedding,c.user_embedding,c.opportunity FROM recommender_replay r LEFT JOIN recommender_replay_context c ON c.replay_id=r.id WHERE profile_id=? AND label=? ORDER BY RANDOM() LIMIT ?',
  ).all(profileId, label, limit) as Array<{
    content_key: string; row_id: string; label: number; sample_weight: number; features_json: string;item_embedding:string|null;user_embedding:string|null;opportunity:string|null;
  }>;
  return rows.map(r => ({
    contentKey: r.content_key,
    rowId: r.row_id,
    label: r.label ? 1 : 0,
    sampleWeight: r.sample_weight,
    features: JSON.parse(r.features_json) as number[],
    itemEmb:r.item_embedding?JSON.parse(r.item_embedding):null,userCentroid:r.user_embedding?JSON.parse(r.user_embedding):null,opportunity:r.opportunity||'',
  }));
}

export function sampleOpportunityReplayPairs(profileId: string, label: 0 | 1, opportunity: string, limit: number): Array<{
  contentKey: string;
  rowId: string;
  label: 0 | 1;
  sampleWeight: number;
  features: number[];
  itemEmb: number[] | null;
  userCentroid: number[] | null;
  opportunity: string;
}> {
  if (!opportunity) return [];
  const db = ensureRegistryTables();
  const rows = db.prepare(
    'SELECT r.*,c.item_embedding,c.user_embedding,c.opportunity FROM recommender_replay r JOIN recommender_replay_context c ON c.replay_id=r.id WHERE r.profile_id=? AND r.label=? AND c.opportunity=? ORDER BY RANDOM() LIMIT ?',
  ).all(profileId, label, opportunity, limit) as Array<{
    content_key: string; row_id: string; label: number; sample_weight: number; features_json: string;
    item_embedding: string | null; user_embedding: string | null; opportunity: string | null;
  }>;
  return rows.map(r => ({
    contentKey: r.content_key,
    rowId: r.row_id,
    label: r.label ? 1 : 0,
    sampleWeight: r.sample_weight,
    features: JSON.parse(r.features_json) as number[],
    itemEmb: r.item_embedding ? JSON.parse(r.item_embedding) : null,
    userCentroid: r.user_embedding ? JSON.parse(r.user_embedding) : null,
    opportunity: r.opportunity || '',
  }));
}

export function loadProfileExposureCounts(profileId: string): Map<string, number> {
  const counts = new Map<string, number>();
  const db = ensureRegistryTables();
  const pid = (profileId || 'default').trim() || 'default';
  const cutoff = Date.now() - 14 * 86_400_000;
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_exposures'").get()) {
      const rows = db.prepare('SELECT content_key, COUNT(*) n FROM recommender_exposures WHERE profile_id=? AND created_at>? GROUP BY content_key')
        .all(pid, cutoff) as Array<{ content_key: string; n: number }>;
      for (const r of rows) counts.set(r.content_key, Number(r.n || 0));
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_activity'").get()) {
      const rows = db.prepare('SELECT content_key, impressions FROM recommendation_activity WHERE profile_id=? AND impressions>0')
        .all(pid) as Array<{ content_key: string; impressions: number }>;
      for (const r of rows) counts.set(r.content_key, (counts.get(r.content_key) || 0) + Number(r.impressions || 0));
    }
  } catch {
    // Missing exposure history simply treats items as unexplored.
  }
  return counts;
}

export function pruneEventLog(): void {
  const db = ensureRegistryTables();
  observationDatabase();
  db.exec('DELETE FROM recommender_replay_context WHERE replay_id NOT IN (SELECT id FROM recommender_replay)');
  // Preserve unprocessed work; bound processed logs and abandoned, unobserved snapshots.
  db.prepare(`DELETE FROM recommender_observations WHERE id IN (
    SELECT o.id FROM recommender_observations o JOIN recommender_observation_state s ON s.observation_id=o.id
    ORDER BY o.id DESC LIMIT -1 OFFSET 50000)`).run();
  db.exec('DELETE FROM recommender_observation_state WHERE observation_id NOT IN (SELECT id FROM recommender_observations)');
  pruneUnobservedExposures(db);
  const count = Number((db.prepare('SELECT COUNT(*) n FROM recommender_events').get() as { n: number }).n || 0);
  if (count > MAX_EVENTS_RETAINED) {
    db.prepare('DELETE FROM recommender_events WHERE id NOT IN (SELECT id FROM recommender_events ORDER BY id DESC LIMIT ?)').run(MAX_EVENTS_RETAINED);
  }
}

/** Exact ROC-AUC via Mann-Whitney U statistic over labeled probability pairs. */
export function computeAuc(samples: Array<{ label: number; prob: number }>): number | null {
  const pos = samples.filter(s => s.label === 1).map(s => s.prob);
  const neg = samples.filter(s => s.label === 0).map(s => s.prob);
  if (!pos.length || !neg.length) return null;
  let concordant = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) concordant += 1;
      else if (p === n) concordant += 0.5;
    }
  }
  return concordant / (pos.length * neg.length);
}

export interface RankingObservation {
  label: number; baseline_prob: number; v1_prob: number; v2_prob: number;
  baseline_rank: number; v2_rank: number; context_json: string; row_id: string; profile_id: string; created_at: number;
}

/** Ranking metrics over the SAME observed candidates within each feed/row, not across unrelated rows. */
export function summarizeRankingObservations(rows: RankingObservation[]) {
  const groups = new Map<string, RankingObservation[]>();
  for (const row of rows) {
    let context: {feedId?:string} = {};
    try { context = JSON.parse(row.context_json); } catch { continue; }
    if (!context.feedId) continue;
    const key = `${row.profile_id}:${context.feedId}:${row.row_id}`;
    const group = groups.get(key) || []; group.push(row); groups.set(key,group);
  }
  const comparisons: Array<{ baseline:number; v2:number }> = [];
  const rankedGroups:RankingObservation[][]=[];
  const ndcg = (group: RankingObservation[], field: 'baseline_rank'|'v2_rank') => {
    const count = Math.min(10,group.filter(r=>r.label===1).length);
    const ideal = Array.from({length:count},(_,i)=>1/Math.log2(i+2)).reduce((a,b)=>a+b,0);
    const sorted = [...group].sort((a,b)=>a[field]-b[field]);
    const dcg = sorted.slice(0,10).reduce((sum,r,i)=>sum+(r.label===1?1/Math.log2(i+2):0),0);
    return ideal > 0 ? dcg/ideal : 0;
  };
  for (const group of groups.values()) {
    if (!group.some(r=>r.label===1) || !group.some(r=>r.label===0)) continue;
    comparisons.push({baseline:ndcg(group,'baseline_rank'),v2:ndcg(group,'v2_rank')});
    rankedGroups.push(group);
  }
  const mean = (values:number[])=>values.reduce((a,b)=>a+b,0)/Math.max(1,values.length);
  const groupedAuc=(field:'baseline_prob'|'v1_prob'|'v2_prob')=>{
    const scores=rankedGroups.filter(group=>field!=='v1_prob'||group.every(row=>row.v1_prob>0))
      .map(group=>computeAuc(group.map(row=>({label:row.label,prob:row[field]})))).filter((n):n is number=>n!==null);
    return scores.length?mean(scores):null;
  };
  const differences = comparisons.map(c=>c.v2-c.baseline);
  // Deterministic paired bootstrap over whole opportunities, not individual correlated cards.
  let seed = 1979;
  const random = ()=>{ seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296; };
  const boot = differences.length >= 2 ? Array.from({length:500},()=>
    mean(differences.map(()=>differences[Math.floor(random()*differences.length)]))).sort((a,b)=>a-b) : [];
  const lower = boot.length ? boot[Math.floor(boot.length*0.025)] : null;
  const upper = boot.length ? boot[Math.floor(boot.length*0.975)] : null;
  const positives = rows.filter(r=>r.label===1).length;
  const negatives = rows.filter(r=>r.label===0).length;
  const days = new Set(rows.map(r=>new Date(r.created_at).toISOString().slice(0,10))).size;
  return {
    evaluatedCount: rows.length, positives, negatives, observedDays:days, opportunities:comparisons.length,
    baselineAuc:groupedAuc('baseline_prob'),
    v1Auc:groupedAuc('v1_prob'),
    v2Auc:groupedAuc('v2_prob'),
    baselineNdcg10:comparisons.length?mean(comparisons.map(c=>c.baseline)):null,
    v2Ndcg10:comparisons.length?mean(comparisons.map(c=>c.v2)):null,
    ndcgLift95:lower===null?null:{lower,upper:upper!},
    v2Wins:differences.filter(d=>d>0).length, baselineWins:differences.filter(d=>d<0).length, ties:differences.filter(d=>d===0).length,
    v2Brier:rows.length?mean(rows.map(r=>(r.v2_prob-r.label)**2)):null,
    // The production heuristic produces ranks, NOT probabilities. Brier comparison would be meaningless.
    baselineBrier:null,
    limitations:'Observational exposed-candidate metrics; unshown outcomes are unknown. A controlled trial is required to establish benefit.',
  };
}

export function computeRankingMetrics(profileId?:string) {
  const db=ensureRegistryTables();
  const rows=db.prepare(`SELECT * FROM recommender_events WHERE schema_version=? AND evaluated=1 AND label IN (0,1)
    ${profileId?'AND profile_id=?':''} ORDER BY created_at DESC LIMIT 2000`)
    .all(...(profileId?[MODEL_SCHEMA_VERSION,profileId]:[MODEL_SCHEMA_VERSION])) as unknown as RankingObservation[];
  return summarizeRankingObservations(rows);
}

export function promotionGate(profileId:string) {
  const metrics=computeRankingMetrics(profileId);
  const enough=metrics.evaluatedCount>=Math.max(200,getStageConfig().minEvaluatedForAutoPromote) && metrics.positives>=20 &&
    metrics.negatives>=20 && metrics.opportunities>=30 && metrics.observedDays>=3;
  return { eligible:enough && metrics.ndcgLift95!==null && metrics.ndcgLift95.lower>0,
    reason:!enough?'Needs 200+ outcomes, 20+ sustained positives and negatives, 30+ opportunities across 3+ days':
      metrics.ndcgLift95===null || metrics.ndcgLift95.lower<=0?'No reliable positive ranking lift yet':'Eligible for a controlled trial',metrics };
}

/** Raw observations are immutable and retain their time for chronological evaluation. */
export function exportTrainingDatasetJsonl(limit=5000):string {
  const db=observationDatabase();
  const safeLimit=Number.isFinite(limit)?Math.max(1,Math.min(25000,Math.round(limit))):5000;
  const rows=db.prepare(`SELECT o.*,e.feed_id,e.schema_version,e.model_version,e.features_json,e.baseline_score,e.v1_prob,e.v2_prob,
      e.baseline_rank,e.v2_rank FROM recommender_observations o JOIN recommender_exposures e
      ON e.profile_id=o.profile_id AND e.recommendation_id=o.recommendation_id AND e.content_key=o.content_key
      WHERE e.schema_version=? ORDER BY o.id DESC LIMIT ?`).all(MODEL_SCHEMA_VERSION,safeLimit) as Array<Record<string,unknown>>;
  return rows.map(r=>JSON.stringify({...r,kind:'observation',features:JSON.parse(String(r.features_json)),features_json:undefined})).join('\n');
}

export function resetProfileV2(profileId: string): void {
  const db = ensureRegistryTables();
  const pid = (profileId || 'default').trim() || 'default';
  resetRankingEvaluation(pid);
  db.prepare('DELETE FROM recommender_models_v2 WHERE profile_id=?').run(pid);
  db.prepare('DELETE FROM recommender_candidates_v2 WHERE profile_id=?').run(pid);
  db.prepare('DELETE FROM recommender_replay WHERE profile_id=?').run(pid);
  observationDatabase().prepare('DELETE FROM recommender_exposures WHERE profile_id=?').run(pid);
  observationDatabase().prepare('DELETE FROM recommender_observations WHERE profile_id=?').run(pid);
  observationDatabase().prepare('DELETE FROM recommender_training_jobs WHERE profile_id=?').run(pid);
  observationDatabase().prepare('DELETE FROM recommender_profile_training_state WHERE profile_id=?').run(pid);
  for(const table of ['recommender_events','recommender_checkpoints','recommender_legacy_models','recommender_text_shadow','recommender_retrieval_shadow','recommender_policy_shadow']) {
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table))db.prepare(`DELETE FROM ${table} WHERE profile_id=?`).run(pid);
  }
  db.exec('DELETE FROM recommender_checkpoint_state WHERE checkpoint_id NOT IN (SELECT checkpoint_id FROM recommender_checkpoints)');
}
