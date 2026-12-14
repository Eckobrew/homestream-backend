export const FEATURE_NAMES_24 = [
  'fusion',
  'genre',
  'metadata',
  'semanticMax',
  'semanticMean',
  'community',
  'popularity',
  'recency',
  'classicAge',
  'local',
  'isMovie',
  'runtimeShort',
  'runtimeLong',
  'timeEvening',
  'timeDaytime',
  'isWeekend',
  'rowPosition',
  'sourceCount',
  'criticScore',
  'audienceScore',
  'hasAwards',
  'languageMatch',
  'castCreator',
  'rewatchAffinity',
] as const;

export type Feature24Name = (typeof FEATURE_NAMES_24)[number];
export type Feature24Vector = Record<Feature24Name, number>;

export const NUM_FEATURES_24 = FEATURE_NAMES_24.length; // 24
export const FM_RANK = 8;
export const MLP_H1 = 32;
export const MLP_H2 = 16;
export const EMB_IN_DIM = 384;
export const TOWER_DIM = 32;

export const MODEL_SCHEMA_VERSION = 3;
export const MODEL_ARCH_V2 = 'v2-wide-deep-fm' as const;

export type ModelStage = 'shadow' | 'blended' | 'live';

export interface WideDeepFMWeights {
  wideW: Float32Array;   // 24
  wideB: number;         // 1
  fmV: Float32Array;     // 24 * 8 = 192
  mlp1W: Float32Array;   // 32 * 24 = 768
  mlp1B: Float32Array;   // 32
  mlp2W: Float32Array;   // 16 * 32 = 512
  mlp2B: Float32Array;   // 16
  mlpOutW: Float32Array; // 16
  mlpOutB: number;       // 1
  towerW: Float32Array;  // 32 * 384 = 12,288
  towerB: Float32Array;  // 32
}

export interface AdamState {
  step: number;
  m: Float32Array;
  v: Float32Array;
}

export interface RecommenderStageConfig {
  stage: ModelStage;
  blendWeight: number;
  minEvaluatedForAutoPromote: number;
}

export const DEFAULT_STAGE_CONFIG: RecommenderStageConfig = {
  stage: 'shadow',
  blendWeight: 0.25,
  minEvaluatedForAutoPromote: 200,
};

export interface TournamentMetrics {
  modelId: string;
  architecture: 'baseline' | 'v1-linear' | 'v2-wide-deep-fm';
  paramCount: number;
  updates: number;
  positives: number;
  negatives: number;
  evaluated: number;
  wins: number;
  losses: number;
  ties: number;
  brier: number | null;
  auc: number | null;
  ndcg10: number | null;
  updatedAt: number;
}

export interface RetrievalSnapshot {
  profileId: string;
  catalogSize: number;
  embeddedCount: number;
  retrievedCount: number;
  overlapWithExternal: number;
  novelDiscoveries: number;
  avgTopKSimilarity: number;
  updatedAt: number;
}

export interface RetrievedCandidate {
  contentKey: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year: number | null;
  genres: string[];
  communityRating: number | null;
  similarity: number;
  towerScore: number;
  isLocal: boolean;
}

export interface CheckpointSummary {
  checkpointId: string;
  profileId: string;
  architecture: string;
  paramCount: number;
  updates: number;
  note: string;
  brier: number | null;
  auc: number | null;
  createdAt: number;
}

export interface TrainingEventExport {
  schemaVersion: number;
  id: number;
  createdAt: number;
  profileId: string;
  recommendationId: string;
  rowId: string;
  contentKey: string;
  eventType: string;
  label: number;
  sampleWeight: number;
  watchSeconds: number;
  context: Record<string, unknown>;
  features: number[];
  baselineProb: number;
  v1Prob: number;
  v2Prob: number;
  baselineRank: number;
  v2Rank: number;
}
