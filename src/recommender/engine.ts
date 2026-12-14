import { recordOnlineOutcome } from '@/lib/recommendation-online-ranker';
import { randomUUID } from 'node:crypto';
import { enqueueObservation, exposure, observationDatabase, queueWarmStart } from './observations';
import type { MediaItem, MediaRowSection } from '@/types';
import { readState } from '@/state/database';
import { contentKey, recommendationSignals, type RecommendationOrigin, type RecommendationSignals } from '@/lib/recommendation-signals';
import { evidenceBoost, evidenceFor } from '@/lib/recommendation-enrichment';
import { candidateKey } from '@/lib/recommendation-fusion';
import { cosine } from '@/lib/recommendation-semantic';
import { observeRecommendation } from '@/lib/recommendation-observability';
import { HOUSEHOLD_PRIOR_ID, KIDS_PRIOR_ID } from '@/lib/recommendation-online-ranker';
import {
  MODEL_ARCH_V2,
  MODEL_SCHEMA_VERSION,
  type ModelStage,
  type RetrievalSnapshot,
  type RetrievedCandidate,
  type WideDeepFMWeights,
} from './types';
import {
  TOTAL_V2_PARAMS,
  createInitialWeights,
  featuresToArray,
  forwardV2,
  trainStepV2,
} from './model-v2';
import { extractFeatures24 } from './features';
import {
  buildUserTasteVectors,
  catalogAllowedForProfile,
  ensureRetrievalTables,
  getRetrievalSnapshots,
  harvestCachedCatalogFromProviders,
  indexCatalogItems,
  loadLatestEmbeddings,
  recordRetrievalShadow,
  retrieveTopKLocal,
} from './retrieval';
import {
  BUILTIN_ENCODER_VERSION,
  evaluateTextEncoderShadow,
  getTextEncoderShadowComparisons,
  type TextEncoderShadowComparison,
} from './text-encoder';
import {
  addReplayExample,
  computeRankingMetrics,
  createCheckpoint,
  ensureRegistryTables,
  exportTrainingDatasetJsonl,
  getStageConfig,
  isKidsProfile,
  listCheckpoints,
  loadModelV2,
  loadProfileModelWithPrior,
  pruneEventLog,
  promotionGate,
  resetProfileV2,
  rollbackToCheckpoint,
  sampleReplayBatch,
  saveModelV2,
  saveStageConfig,
} from './registry';

const NEGATIVE_SETTLE_MS = 15 * 60_000;
const MAX_NEG_PER_POS_RATIO = 4;

function rowEligibleForRerank(rowId: string): boolean {
  return (
    rowId === 'recommended-for-you' ||
    rowId === 'recommended-movies' ||
    rowId === 'recommended-tv-shows' ||
    rowId.startsWith('recommended-genre-') ||
    rowId.startsWith('recommended-narrow-')
  );
}

/**
 * Called at the end of recommendation feed generation:
 * 1) Indexes seen titles into local `recommender_catalog`
 * 2) Extracts 24-D features + MiniLM embeddings and scores with `v2-wide-deep-fm` (13,882 params)
 * 3) Runs Two-Tower standalone local retrieval shadow evaluation
 * 4) If stage is `blended` or `live` (with trained profile weights), applies safe within-row re-ranking
 */
export function indexAndScoreFeedV2(
  profileId: string,
  rows: MediaRowSection[],
  params: {
    signals: RecommendationSignals;
    fusionScores: Map<string, number>;
    fusionSources?: Map<string, Set<string> | string[]>;
    metadataSupport: Map<string, number>;
    watchedItems?: MediaItem[];
    libraryItems?: MediaItem[];
    isKids?: boolean;
  },
): MediaRowSection[] {
  const started = performance.now();
  try {
    const db = ensureRegistryTables();
    const pid = (profileId || 'default').trim() || 'default';
    const now = Date.now();
    const kids = params.isKids ?? isKidsProfile(pid);
    if (kids) rows = rows.map(row => ({ ...row, items: row.items.filter(item => catalogAllowedForProfile(contentKey(item), pid)) }));

    // 1. Index all seen items into persistent local catalog
    const allSeen: MediaItem[] = [];
    const seenKeys = new Set<string>();
    const addSeen = (item: MediaItem) => {
      if (!item.tmdbId) return;
      const k = contentKey(item);
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      allSeen.push(item);
    };
    for (const row of rows) for (const item of row.items) addSeen(item);
    for (const item of params.watchedItems || []) addSeen(item);
    for (const item of params.libraryItems || []) addSeen(item);
    indexCatalogItems(allSeen, now);

    // 2. Load v2 model + cached MiniLM embeddings + user taste clusters
    const { model } = loadProfileModelWithPrior(pid);
    const feedId = randomUUID();
    const exposureDb = observationDatabase();
    const embeddings = loadLatestEmbeddings();
    const { centroid: userCentroid, clusters: userClusters } = buildUserTasteVectors(params.signals, embeddings);

    const maxFusionScore = Math.max(1e-6, ...params.fusionScores.values());
    const maxGenreWeight = Math.max(1e-6, ...params.signals.genreWeights.values());

    db.prepare('DELETE FROM recommender_candidates_v2 WHERE created_at<?').run(now - 86_400_000);
    const upsert = db.prepare(`
      INSERT INTO recommender_candidates_v2 VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(profile_id, row_id, content_key) DO UPDATE SET
        features_json=excluded.features_json,
        baseline_rank=excluded.baseline_rank,
        v2_rank=excluded.v2_rank,
        baseline_prob=excluded.baseline_prob,
        v2_prob=excluded.v2_prob,
        created_at=excluded.created_at
    `);

    const stageCfg = getStageConfig();
    const applyLiveOrder = stageCfg.stage !== 'shadow' && promotionGate(pid).eligible;
    const blendW = stageCfg.stage === 'live' ? 1.0 : stageCfg.blendWeight;
    const outputRows: MediaRowSection[] = [];
    const externalKeys = new Set<string>();

    db.exec('SAVEPOINT rec_v2_candidates');
    try {
      for (const row of rows) {
        if (!row.items.length) {
          outputRows.push(row);
          continue;
        }
        const scored = row.items.map((item, idx) => {
          const key = candidateKey(item);
          externalKeys.add(key);
          const itemEmb = embeddings.get(key) || null;
          let semMax = 0;
          let semMean = 0;
          if (itemEmb && userClusters.length) {
            let sum = 0;
            for (const c of userClusters) {
              const s = Math.max(0, cosine(itemEmb, c));
              if (s > semMax) semMax = s;
              sum += s;
            }
            semMean = sum / userClusters.length;
          }
          const rawSources = params.fusionSources?.get(key);
          const srcCount = rawSources ? (Array.isArray(rawSources) ? new Set(rawSources).size : rawSources.size) : 1;
          const fObj = extractFeatures24(item, {
            signals: params.signals,
            fusionScore: params.fusionScores.get(key) || 0,
            maxFusionScore,
            sourceCount: srcCount,
            metadataSupport: params.metadataSupport.get(key) || 0,
            semanticMax: semMax,
            semanticMean: semMean,
            rowPosition: idx + 1,
            maxGenreWeight,
            nowMs: now,
            isKids: kids,
          });
          const fArr = featuresToArray(fObj);
          // Production provides an ordering, not a calibrated engagement probability.
          const baselineScore = 1 - idx / Math.max(1, row.items.length);
          const v2Out = forwardV2(model.weights, fArr, itemEmb, userCentroid);
          return {
            item: { ...item, recommendation: { id: randomUUID(), rowId: row.id } },
            itemEmb,
            sources: rawSources ? Array.from(rawSources) : [],
            key,
            features: Array.from(fArr),
            baselineRank: idx + 1,
            baselineProb: baselineScore,
            v2Prob: v2Out.prob,
          };
        });

        const byV2 = [...scored].sort((a, b) => b.v2Prob - a.v2Prob || a.baselineRank - b.baselineRank);
        const v2RankMap = new Map(byV2.map((e, i) => [e.key, i + 1]));

        for (const entry of scored) {
          exposureDb.prepare(`INSERT INTO recommender_exposures VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(pid, entry.item.recommendation.id, row.id, entry.key, feedId, MODEL_SCHEMA_VERSION,
              `${MODEL_SCHEMA_VERSION}:${model.updates}:${model.updatedAt}`, JSON.stringify(entry.features),
              entry.itemEmb ? JSON.stringify(entry.itemEmb) : null, userCentroid ? JSON.stringify(userCentroid) : null,
              entry.baselineRank, v2RankMap.get(entry.key) || entry.baselineRank, entry.baselineProb,
              lookupV1Prob(pid, row.id, entry.key) || null,
              JSON.stringify(lookupV1Snapshot(pid,row.id,entry.key)), entry.v2Prob, JSON.stringify(entry.sources), now);
          upsert.run(
            pid,
            row.id,
            entry.key,
            JSON.stringify(entry.features),
            entry.baselineRank,
            v2RankMap.get(entry.key) || entry.baselineRank,
            entry.baselineProb,
            entry.v2Prob,
            now,
          );
        }

        if (applyLiveOrder && rowEligibleForRerank(row.id) && scored.length > 2) {
          const total = scored.length;
          const reranked = [...scored].sort((a, b) => {
            const aBaseScore = 1 - (a.baselineRank - 1) / total;
            const bBaseScore = 1 - (b.baselineRank - 1) / total;
            const aBlend = (1 - blendW) * aBaseScore + blendW * a.v2Prob;
            const bBlend = (1 - blendW) * bBaseScore + blendW * b.v2Prob;
            return bBlend - aBlend || a.baselineRank - b.baselineRank;
          });
          outputRows.push({ ...row, items: reranked.map(r => r.item) });
        } else {
          outputRows.push({ ...row, items: scored.map(entry => entry.item) });
        }
      }
      db.exec('RELEASE rec_v2_candidates');
    } catch (err) {
      db.exec('ROLLBACK TO rec_v2_candidates; RELEASE rec_v2_candidates');
      throw err;
    }

    // 3. Evaluate standalone Two-Tower local retrieval + zero-storage built-in text encoder shadow vs MiniLM
    const retrieval = retrieveTopKLocal(params.signals, model.weights, {
      limit: 50,
      isKids: kids,
      profileId: pid,
      embeddings,
    });
    recordRetrievalShadow(pid, externalKeys, retrieval, now);
    evaluateTextEncoderShadow(pid, params.signals, { isKids: kids, miniLmEmbeddings: embeddings, nowMs: now });

    observeRecommendation('recommender-v2', applyLiveOrder ? stageCfg.stage : 'shadow', performance.now() - started);
    return outputRows;
  } catch {
    observeRecommendation('recommender-v2', 'failed', performance.now() - started);
    return rows;
  }
}

function lookupV1Snapshot(profileId: string, rowId: string, key: string) {
  const db = ensureRegistryTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_online_candidates'").get()) return null;
  return db.prepare('SELECT features_json,baseline_rank,online_rank,baseline_prob,online_prob FROM recommendation_online_candidates WHERE profile_id=? AND row_id=? AND content_key=?')
    .get(profileId,rowId,key) as {features_json:string;baseline_rank:number;online_rank:number;baseline_prob:number;online_prob:number}|undefined;
}
function lookupV1Prob(profileId: string,rowId: string,key: string): number {
  return lookupV1Snapshot(profileId,rowId,key)?.online_prob || 0;
}

function applyV2UpdateWithMetrics(
  targetId: string,
  priorWeights: WideDeepFMWeights,
  features: Float32Array,
  label: 0 | 1,
  sampleWeight: number,
  options: {
    lr?: number;
    itemEmb?: number[] | null;
    userCentroid?: number[] | null;
    replayProfileId?: string;
    embeddings?: Map<string, number[]>;
    evalInfo?: { baselineRank: number; v2Rank: number; baselineProb: number; v2Prob: number };
    nowMs?: number;
  } = {},
): void {
  const model = loadModelV2(targetId, priorWeights);
  const now = options.nowMs ?? Date.now();
  const batch: Array<{
    features: Float32Array; label: 0 | 1; weight: number;
    itemEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
  }> = [{
    features, label, weight: sampleWeight,
    itemEmb: options.itemEmb, userCentroid: options.userCentroid,
  }];

  const pairs: Array<{
    posFeatures: Float32Array; negFeatures: Float32Array; weight: number;
    posEmb?: ArrayLike<number> | null; negEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
  }> = [];

  // Experience replay + Pairwise BPR loss so the model optimizes ranking order & avoids forgetting
  if (options.replayProfileId) {
    const oppositeLabel: 0 | 1 = label === 1 ? 0 : 1;
    const oppSamples = sampleReplayBatch(options.replayProfileId, oppositeLabel, 3);
    for (const opp of oppSamples) {
      const oppFeat = featuresToArray(opp.features);
      const oppEmb = options.embeddings?.get(opp.contentKey) || null;
      batch.push({
        features: oppFeat,
        label: oppositeLabel,
        weight: Math.min(0.4, opp.sampleWeight * 0.4),
        itemEmb: oppEmb,
        userCentroid: options.userCentroid,
      });
      if (label === 1) {
        pairs.push({
          posFeatures: features,
          negFeatures: oppFeat,
          weight: sampleWeight * 0.75,
          posEmb: options.itemEmb,
          negEmb: oppEmb,
          userCentroid: options.userCentroid,
        });
      } else {
        pairs.push({
          posFeatures: oppFeat,
          negFeatures: features,
          weight: sampleWeight * 0.5,
          posEmb: oppEmb,
          negEmb: options.itemEmb,
          userCentroid: options.userCentroid,
        });
      }
    }
  }

  const baseLr = options.lr ?? (0.015 / Math.sqrt(1 + model.updates / 60));
  model.weights = trainStepV2(model.weights, model.adam, priorWeights, batch, pairs, baseLr, 0.02);
  model.updates += 1;
  if (label === 1) model.positives += 1;
  else model.negatives += 1;

  if (options.evalInfo) {
    const e = options.evalInfo;
    model.shadowEvaluated += 1;
    model.v2BrierSum += (e.v2Prob - label) ** 2;
    model.baselineBrierSum += (e.baselineProb - label) ** 2;
    const v2Err = Math.abs(e.v2Prob - label);
    const baseErr = Math.abs(e.baselineProb - label);
    if (label === 1 && e.v2Rank !== e.baselineRank) {
      if (e.v2Rank < e.baselineRank) model.v2Wins += 1;
      else model.baselineWins += 1;
    } else if (Math.abs(v2Err - baseErr) < 0.005) {
      model.ties += 1;
    } else if (v2Err < baseErr) {
      model.v2Wins += 1;
    } else {
      model.baselineWins += 1;
    }
  }

  model.updatedAt = now;
  saveModelV2(model);
}

/** API ingestion is append-only and cheap; the worker owns all gradient updates. */
export function observeRecommenderOutcomeV2(
  profileId: string, itemKey: string, origin: RecommendationOrigin | undefined,
  event: string, watchSeconds = 0, nowMs = Date.now(),
): void {
  enqueueObservation((profileId || 'default').trim() || 'default', itemKey, origin, event, watchSeconds, nowMs);
}

/** Single transactional writer across processes. A crash leaves an observation available for retry. */
export function processRecommenderObservations(limit = 25): number {
  const db = ensureRegistryTables();
  observationDatabase();
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`SELECT o.* FROM recommender_observations o
        LEFT JOIN recommender_observation_state s ON s.observation_id=o.id
        WHERE s.observation_id IS NULL ORDER BY o.id LIMIT 1`).get() as {
          id: number; profile_id: string; recommendation_id: string; row_id: string; content_key: string;
          event_type: string; watch_seconds: number; created_at: number;
        } | undefined;
      if (!row) { db.exec('COMMIT'); break; }
      const snap = exposure(row.profile_id, row.content_key, { id: row.recommendation_id, rowId: row.row_id });
      if (snap) {
        const old = db.prepare(`SELECT * FROM recommender_events WHERE profile_id=? AND recommendation_id=? AND content_key=? AND schema_version=? ORDER BY id DESC LIMIT 1`)
          .get(row.profile_id, row.recommendation_id, row.content_key, MODEL_SCHEMA_VERSION) as Record<string, any> | undefined;
        const seconds = Number(old?.watch_seconds || 0) + row.watch_seconds;
        const strength = row.event_type === 'complete' ? 1 : seconds >= 120 ? 0.85 : row.event_type === 'play' ? 0.15 : 0;
        const prevStrength = old?.label === 1 ? Number(old.sample_weight) : 0;
        const weight = Math.max(prevStrength, strength);
        const label = weight > 0 ? 1 : -1;
        const evaluated = Number(weight >= 0.85);
        if (old) {
          db.prepare(`UPDATE recommender_events SET event_type=?, label=?, sample_weight=?, watch_seconds=?,
            settled=?, evaluated=?, updated_at=? WHERE id=?`)
            .run(row.event_type, label, weight, seconds, evaluated, evaluated, row.created_at, old.id);
        } else {
          db.prepare(`INSERT INTO recommender_events
            (schema_version,created_at,profile_id,recommendation_id,row_id,content_key,event_type,label,sample_weight,watch_seconds,
             context_json,features_json,baseline_prob,v1_prob,v2_prob,baseline_rank,v2_rank,settled,evaluated,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(MODEL_SCHEMA_VERSION,row.created_at,row.profile_id,row.recommendation_id,row.row_id,row.content_key,row.event_type,
              label,weight,seconds,JSON.stringify({ feedId:snap.feed_id,modelVersion:snap.model_version }),snap.features_json,
              snap.baseline_score,snap.v1_prob || 0,snap.v2_prob,snap.baseline_rank,snap.v2_rank,evaluated,evaluated,row.created_at);
        }
        if (snap.v1_snapshot && JSON.parse(snap.v1_snapshot)) {
          recordOnlineOutcome(row.profile_id,row.content_key,{id:row.recommendation_id,rowId:row.row_id},row.event_type,seconds,JSON.parse(snap.v1_snapshot));
        }
        const delta = Math.max(0, weight - prevStrength);
        if (delta > 0) {
          const features = JSON.parse(snap.features_json) as number[];
          const itemEmb = snap.item_embedding ? JSON.parse(snap.item_embedding) : null;
          const userCentroid = snap.user_embedding ? JSON.parse(snap.user_embedding) : null;
          const { priorModel, sharedId } = loadProfileModelWithPrior(row.profile_id);
          addReplayExample(row.profile_id,row.content_key,row.row_id,1,weight,features,row.created_at);
          applyV2UpdateWithMetrics(row.profile_id,priorModel.weights,featuresToArray(features),1,delta,{
            itemEmb,userCentroid,replayProfileId:row.profile_id,nowMs:row.created_at,
          });
          applyV2UpdateWithMetrics(sharedId,createInitialWeights(sharedId,isKidsProfile(row.profile_id)),featuresToArray(features),1,delta*0.35,{
            itemEmb,userCentroid,lr:0.006,nowMs:row.created_at,
          });
        }
      }
      db.prepare('INSERT INTO recommender_observation_state VALUES(?,?)').run(row.id,Date.now());
      db.exec('COMMIT');
      processed++;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return processed;
}

/** Unselected impressions are weak, uncertain negatives; they are not explicit dislikes. */
export function processPendingNegativesV2(nowMs = Date.now(), limit = 25): number {
  processRecommenderObservations(limit * 4);
  const db = ensureRegistryTables();
  const ids = db.prepare(`SELECT id FROM recommender_events WHERE schema_version=? AND settled=0 AND created_at<=? ORDER BY id LIMIT ?`)
    .all(MODEL_SCHEMA_VERSION,nowMs-NEGATIVE_SETTLE_MS,limit) as Array<{id:number}>;
  for (const { id } of ids) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM recommender_events WHERE id=? AND settled=0').get(id) as Record<string,any> | undefined;
      if (row) {
        const { model,priorModel,sharedId } = loadProfileModelWithPrior(row.profile_id);
        const train = model.negatives < Math.max(8,model.positives * MAX_NEG_PER_POS_RATIO);
        const snap = exposure(row.profile_id,row.content_key,{ id:row.recommendation_id,rowId:row.row_id });
        db.prepare('UPDATE recommender_events SET label=0,sample_weight=?,settled=1,evaluated=1,updated_at=? WHERE id=?')
          .run(train ? 0.05 : 0,nowMs,id);
        if (train && snap) {
          const features = JSON.parse(row.features_json) as number[];
          const itemEmb = snap.item_embedding ? JSON.parse(snap.item_embedding) : null;
          const userCentroid = snap.user_embedding ? JSON.parse(snap.user_embedding) : null;
          addReplayExample(row.profile_id,row.content_key,row.row_id,0,0.05,features,nowMs);
          applyV2UpdateWithMetrics(row.profile_id,priorModel.weights,featuresToArray(features),0,0.05,{
            itemEmb,userCentroid,replayProfileId:row.profile_id,nowMs,
          });
          applyV2UpdateWithMetrics(sharedId,createInitialWeights(sharedId,isKidsProfile(row.profile_id)),featuresToArray(features),0,0.02,{itemEmb,userCentroid,lr:0.005,nowMs});
        }
      }
      db.exec('COMMIT');
    } catch(error) { db.exec('ROLLBACK'); throw error; }
  }
  pruneEventLog();
  return ids.length;
}

export function processRecommenderTrainingJob(): boolean {
  const db = observationDatabase();
  // Warm-start is bounded and synchronous in the worker; an immediate transaction prevents competing writers.
  db.exec('BEGIN IMMEDIATE');
  try {
    const job = db.prepare("SELECT * FROM recommender_training_jobs WHERE state='queued' ORDER BY created_at LIMIT 1").get() as {id:string;profile_id:string}|undefined;
    if (!job) { db.exec('COMMIT'); return false; }
    db.prepare("UPDATE recommender_training_jobs SET state='running',attempts=attempts+1 WHERE id=?").run(job.id);
    const result = warmStartProfileV2(job.profile_id);
    db.prepare("UPDATE recommender_training_jobs SET state='done',result=? WHERE id=?").run(JSON.stringify(result),job.id);
    db.exec('COMMIT');
    return true;
  } catch(error) { db.exec('ROLLBACK'); throw error; }
}

/**
 * Warm-start `v2-wide-deep-fm` (and its Two-Tower 384->32 projection head) from the profile's
 * real viewing history (imported Netflix titles + HomeStream watches) vs unwatched catalog negatives.
 */
export function warmStartProfileV2(profileId: string, nowMs = Date.now()): {
  profileId: string;
  harvestedCatalog: number;
  evidenceEnriched: number;
  embeddingsMatched: number;
  positivesUsed: number;
  negativesUsed: number;
  epochs: number;
  updates: number;
  checkpointId: string;
  textShadow: TextEncoderShadowComparison;
} {
  const db = ensureRegistryTables();
  ensureRetrievalTables();
  const pid = (profileId || 'default').trim() || 'default';
  const kids = isKidsProfile(pid);

  // Harvest all cached TMDB, Trakt, MDBList, Wikidata, and local library titles already in SQLite (zero API calls)
  const { harvested: harvestedCatalog, providerSources } = harvestCachedCatalogFromProviders(nowMs);

  const signals = recommendationSignals(pid);
  const watched = signals.recentItems.filter(i => i.tmdbId && (!kids || catalogAllowedForProfile(contentKey(i), pid))).slice(0, 350);

  if (watched.length) indexCatalogItems(watched, nowMs);

  const watchedKeys = new Set(watched.map(contentKey));
  const negRows = db.prepare(`
    SELECT content_key, tmdb_id, media_type, title, year, genres_json, overview, community_rating, runtime_minutes, original_language, is_local
    FROM recommender_catalog
    
    ORDER BY RANDOM()
    LIMIT 600
  `).all() as Array<Record<string, unknown>>;

  const negItems: MediaItem[] = [];
  for (const r of negRows) {
    const k = String(r.content_key);
    if (kids && !catalogAllowedForProfile(k, pid)) continue;
    if (watchedKeys.has(k)) continue;
    let genres: string[] = [];
    try { genres = JSON.parse(String(r.genres_json || '[]')); } catch {}
    negItems.push({
      id: `tmdb-${r.media_type === 'tv' ? 'tv' : 'movie'}-${r.tmdb_id}`,
      tmdbId: Number(r.tmdb_id),
      type: r.media_type === 'tv' ? 'Series' : 'Movie',
      title: String(r.title),
      year: r.year ? Number(r.year) : undefined,
      genres,
      overview: String(r.overview || ''),
      communityRating: r.community_rating ? Number(r.community_rating) : undefined,
      durationMinutes: r.runtime_minutes ? Number(r.runtime_minutes) : undefined,
      originalLanguage: r.original_language ? String(r.original_language) : undefined,
      posterUrl: '',
      backdropUrl: '',
      source: r.is_local ? 'native' : 'tmdb',
      status: r.is_local ? 'available' : 'not_requested',
    });
  }

  const embeddings = loadLatestEmbeddings();
  const { centroid: userCentroid, clusters } = buildUserTasteVectors(signals, embeddings);
  const maxGenreWeight = Math.max(1e-6, ...signals.genreWeights.values());

  let evidenceEnriched = 0;
  let embeddingsMatched = 0;

  const makeExample = (item: MediaItem, idx: number, isPos: boolean) => {
    const key = contentKey(item);
    const emb = embeddings.get(key) || null;
    if (emb) embeddingsMatched++;
    let semMax = 0;
    let semMean = 0;
    if (emb && clusters.length) {
      let sum = 0;
      for (const c of clusters) {
        const s = Math.max(0, cosine(emb, c));
        if (s > semMax) semMax = s;
        sum += s;
      }
      semMean = sum / clusters.length;
    }
    const evList = evidenceFor(key);
    if (evList.length > 0) evidenceEnriched++;
    const metaSupport = evList.length > 0 ? evidenceBoost(evList, item, signals) : 0;
    const sources = providerSources.get(key);
    const srcCount = sources ? sources.size : (isPos ? 2 : 1);
    const fusionProxy = Math.min(1, (srcCount / 3) * 0.6 + (isPos ? 0.4 : 0.15));

    const fObj = extractFeatures24(item, {
      signals,
      fusionScore: fusionProxy,
      maxFusionScore: 1,
      sourceCount: srcCount,
      metadataSupport: metaSupport,
      semanticMax: semMax,
      semanticMean: semMean,
      rowPosition: (idx % 20) + 1,
      maxGenreWeight,
      nowMs,
      evidence: evList,
      isKids: kids,
    });
    return { key, features: featuresToArray(fObj), emb };
  };

  const posExamples = watched.map((item, i) => makeExample(item, i, true));
  const negExamples = negItems.slice(0, Math.max(20, posExamples.length)).map((item, i) => makeExample(item, i, false));

  const { model, priorModel, sharedId } = loadProfileModelWithPrior(pid);
  const staticPrior = createInitialWeights(sharedId, kids);
  const epochs = 3;

  if (posExamples.length >= 2 && negExamples.length >= 2) {
    const batchSize = 16;
    for (let ep = 0; ep < epochs; ep++) {
      for (let i = 0; i < posExamples.length; i += batchSize) {
        const posSlice = posExamples.slice(i, i + batchSize);
        const batch: Array<{
          features: Float32Array; label: 0 | 1; weight: number;
          itemEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
        }> = [];
        const pairs: Array<{
          posFeatures: Float32Array; negFeatures: Float32Array; weight: number;
          posEmb?: ArrayLike<number> | null; negEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
        }> = [];

        for (let j = 0; j < posSlice.length; j++) {
          const p = posSlice[j];
          const n = negExamples[(i + j + ep * 7) % negExamples.length];
          batch.push({ features: p.features, label: 1, weight: 0.65, itemEmb: p.emb, userCentroid });
          batch.push({ features: n.features, label: 0, weight: 0.45, itemEmb: n.emb, userCentroid });
          pairs.push({
            posFeatures: p.features,
            negFeatures: n.features,
            weight: 0.85,
            posEmb: p.emb,
            negEmb: n.emb,
            userCentroid,
          });
        }

        model.weights = trainStepV2(model.weights, model.adam, priorModel.weights, batch, pairs, 0.012, 0.025);
        model.updates += 1;
        priorModel.weights = trainStepV2(priorModel.weights, priorModel.adam, staticPrior, batch, pairs, 0.004, 0.03);
        priorModel.updates += 1;
      }
    }

    // Seed replay buffer with a bounded sample of warm-start examples
    for (const p of posExamples.slice(0, 80)) addReplayExample(pid, p.key, 'warm-start', 1, 0.6, Array.from(p.features), nowMs);
    for (const n of negExamples.slice(0, 80)) addReplayExample(pid, n.key, 'warm-start', 0, 0.4, Array.from(n.features), nowMs);
  }

  model.warmStartedAt = nowMs;
  model.updatedAt = nowMs;
  priorModel.updatedAt = nowMs;
  saveModelV2(priorModel);
  saveModelV2(model);

  // Run an immediate standalone retrieval + built-in text encoder shadow comparison vs MiniLM
  const retrieval = retrieveTopKLocal(signals, model.weights, { limit: 50, isKids: kids, profileId: pid, embeddings });
  recordRetrievalShadow(pid, new Set<string>(), retrieval, nowMs);
  const textShadow = evaluateTextEncoderShadow(pid, signals, { isKids: kids, miniLmEmbeddings: embeddings, nowMs });

  const ckpt = createCheckpoint(
    pid,
    `Warm-start (${posExamples.length} watched, ${negExamples.length} cached neg, ${evidenceEnriched} MDBList/Wikidata, ${embeddingsMatched} MiniLM)`,
  );
  return {
    profileId: pid,
    harvestedCatalog,
    evidenceEnriched,
    embeddingsMatched,
    positivesUsed: posExamples.length,
    negativesUsed: negExamples.length,
    epochs,
    updates: model.updates,
    checkpointId: ckpt.checkpointId,
    textShadow,
  };
}

export function previewStandaloneRetrieval(profileId: string, limit = 15): {
  profileId: string;
  catalogSize: number;
  embeddedCount: number;
  candidates: RetrievedCandidate[];
} {
  const pid = (profileId || 'default').trim() || 'default';
  const kids = isKidsProfile(pid);
  const signals = recommendationSignals(pid);
  const { model } = loadProfileModelWithPrior(pid);
  const result = retrieveTopKLocal(signals, model.weights, { limit, isKids: kids, profileId: pid });
  return { profileId: pid, ...result };
}

export function standaloneRecommenderStatus(
  profilesArg?: Array<{ id: string; historyUserId?: string; name: string }>,
) {
  const db = ensureRegistryTables();
  ensureRetrievalTables();
  const profiles = profilesArg ?? readState<Array<{ id: string; historyUserId?: string; name: string }>>('profiles', []);
  const nameOf = new Map<string, string>([
    [HOUSEHOLD_PRIOR_ID, 'Adult household prior (shared)'],
    [KIDS_PRIOR_ID, 'Kids prior (shared)'],
  ]);
  for (const p of profiles) {
    nameOf.set(p.id, p.name);
    if (p.historyUserId) nameOf.set(p.historyUserId, p.name);
  }

  const stageConfig = getStageConfig();
  const modelRows = db.prepare('SELECT * FROM recommender_models_v2 WHERE schema_version=3 ORDER BY CASE WHEN profile_id IN (?,?) THEN 0 ELSE 1 END, updated_at DESC')
    .all(HOUSEHOLD_PRIOR_ID, KIDS_PRIOR_ID) as Array<Record<string, unknown>>;

  const eventCounts = db.prepare(
    'SELECT COUNT(*) total, SUM(CASE WHEN settled=0 AND label=-1 THEN 1 ELSE 0 END) pending, SUM(CASE WHEN label IN (0,1) THEN 1 ELSE 0 END) labeled FROM recommender_events',
  ).get() as { total?: number; pending?: number; labeled?: number };

  const catalogCount = Number((db.prepare('SELECT COUNT(*) n FROM recommender_catalog').get() as { n: number }).n || 0);
  const replayCount = Number((db.prepare('SELECT COUNT(*) n FROM recommender_replay').get() as { n: number }).n || 0);

  const models = modelRows.map(r => {
    const pid = String(r.profile_id);

    const rankMetrics = pid === HOUSEHOLD_PRIOR_ID || pid === KIDS_PRIOR_ID
      ? { baselineAuc: null, v1Auc: null, v2Auc: null, baselineNdcg10: null, v2Ndcg10: null, v2Brier:null, baselineBrier:null }
      : computeRankingMetrics(pid);
    const v2Brier = rankMetrics.v2Brier;
    const baseBrier = null;
    const gate = promotionGate(pid);
    return {
      profileId: pid,
      profile: nameOf.get(pid) || pid,
      architecture: String(r.architecture || MODEL_ARCH_V2),
      schemaVersion: Number(r.schema_version || MODEL_SCHEMA_VERSION),
      paramCount: Number(r.param_count || TOTAL_V2_PARAMS),
      updates: Number(r.updates || 0),
      positives: Number(r.positives || 0),
      negatives: Number(r.negatives || 0),
      shadowEvaluated: gate.metrics.evaluatedCount,
      v2Wins: gate.metrics.v2Wins,
      baselineWins: gate.metrics.baselineWins,
      ties: gate.metrics.ties,
      v2Brier,
      baselineBrier: baseBrier,
      v2Auc: rankMetrics.v2Auc,
      v1Auc: rankMetrics.v1Auc,
      baselineAuc: rankMetrics.baselineAuc,
      v2Ndcg10: rankMetrics.v2Ndcg10,
      baselineNdcg10: rankMetrics.baselineNdcg10,
      warmStartedAt: Number(r.warm_started_at || 0),
      updatedAt: Number(r.updated_at || 0),
      readyToPromote: gate.eligible,
      promotion: { reason:gate.reason, opportunities:gate.metrics.opportunities, observedDays:gate.metrics.observedDays, ndcgLift95:gate.metrics.ndcgLift95 },
    };
  });

  const retrievals: RetrievalSnapshot[] = getRetrievalSnapshots().map(r => ({
    ...r,
    profileId: nameOf.get(r.profileId) || r.profileId,
  }));

  const textEncoderShadow = getTextEncoderShadowComparisons().map(t => ({
    ...t,
    profileId: nameOf.get(t.profileId) || t.profileId,
  }));

  return {
    architecture: MODEL_ARCH_V2,
    schemaVersion: MODEL_SCHEMA_VERSION,
    paramCount: TOTAL_V2_PARAMS,
    featureCount: 24,
    builtInEncoderVersion: BUILTIN_ENCODER_VERSION,
    stageConfig,
    dataset: {
      catalogSize: catalogCount,
      replaySize: replayCount,
      totalEvents: Number(eventCounts.total || 0),
      labeledEvents: Number(eventCounts.labeled || 0),
      pendingSettlement: Number(eventCounts.pending || 0),
    },
    models,
    retrievals,
    textEncoderShadow,
    checkpoints: listCheckpoints(),
  };
}

export const standaloneRecommender = {
  indexAndScoreFeed: indexAndScoreFeedV2,
  observeOutcome: observeRecommenderOutcomeV2,
  processObservations: processRecommenderObservations,
  processTrainingJob: processRecommenderTrainingJob,
  queueWarmStart,
  processPendingNegatives: processPendingNegativesV2,
  warmStartProfile: warmStartProfileV2,
  previewRetrieval: previewStandaloneRetrieval,
  status: standaloneRecommenderStatus,
  getStageConfig,
  saveStageConfig,
  createCheckpoint,
  listCheckpoints,
  rollbackToCheckpoint,
  exportDatasetJsonl: exportTrainingDatasetJsonl,
  resetProfile: resetProfileV2,
};

export type { ModelStage };
