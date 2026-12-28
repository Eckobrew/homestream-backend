import { createHash } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { historicalSignals, historicalTitles } from './training-data';
import { rerankLearnedRow } from './ranking';
import { collaborativeScoresForKeys, collaborativeStats, refreshLocalCollaborativeGraph } from './collaborative';
import { buildSequenceProfile, scoreSequenceFit } from './sequence';
import { computeCalibratedMatchPercentages, rerankLearnedRows2D } from './slate';
import { checkHostHeadroom, hostGuardStatus } from './host-guard';
import { getTitleVibes, llmCriticStatus, type TitleVibeEntry } from './llm-critic';
import {
  computeCognitiveLoadFit,
  getProfileRichLlmAdjustments,
  getProfileTasteDossier,
  gpuSemanticScoresForProfile,
} from './llm-ultimate';
import { makeRankingSnapshot } from './ranking-evaluation';
import { needsRankingSnapshot, saveRankingSnapshot } from './ranking-evaluation-store';
import type { RecommendationRow } from '@/lib/recommendation-rows';
import { SEMANTIC_ENCODER_VERSION } from '@/lib/semantic-model';
import { semanticShadowScores } from '@/lib/recommendation-semantic';
import { recordOnlineOutcome } from '@/lib/recommendation-online-ranker';
import { randomUUID } from 'node:crypto';
import { claimTrainingLock, releaseTrainingLock, ownsTrainingLock, enqueueObservation, exposure, observationDatabase, queueWarmStart } from './observations';
import type { MediaItem, MediaRowSection } from '@/types';
import { readState, stateTransaction, stateWriteBatches } from '@/state/database';
import { contentKey, historyProfileId, learningRevision, recommendationSignals, type RecommendationOrigin, type RecommendationSignals } from '@/lib/recommendation-signals';
import { evidenceBoost, evidenceFor, evidenceForKeys } from '@/lib/recommendation-enrichment';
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
  projectEmbedding,
  selectBestProjectedCluster,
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
  loadProfileExposureCounts,
  loadProfileModelWithPrior,
  pruneEventLog,
  promotionGate,
  resetProfileV2,
  rollbackToCheckpoint,
  sampleOpportunityReplayPairs,
  sampleReplayBatch,
  saveModelV2,
  saveStageConfig,
} from './registry';

const NEGATIVE_SETTLE_MS = 15 * 60_000;
const MAX_NEG_PER_POS_RATIO = 4;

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
    evaluateLocal?:boolean;
    rankingReplay?: { rows: RecommendationRow[]; genres: string[]; at: number; profileKey: string };
  },
): MediaRowSection[] {
  const started = performance.now();
  try {
    const db = ensureRegistryTables();
    const pid = historyProfileId(profileId);
    const now = Date.now();
    const kids = params.isKids ?? isKidsProfile(pid);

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
    if (kids) rows = rows.map(row => ({ ...row, items: row.items.filter(item => catalogAllowedForProfile(contentKey(item), pid)) }));

    // 2. Load v2 model + cached MiniLM embeddings + user taste clusters
    const { model } = loadProfileModelWithPrior(pid);
    const feedId = randomUUID();
    const exposureDb = observationDatabase();
    const embeddings = loadLatestEmbeddings(params.evaluateLocal===false?[...allSeen,...params.signals.recentItems.slice(0,80)].map(contentKey):undefined);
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
    const frozenLearnedScores = new Map<string, Map<string, number>>();
    const servingScores = new Map<string, Map<string, number>>();
    const scoringStarted = performance.now();
    const externalKeys = new Set<string>();
    const writes: Array<{ exposure: SQLInputValue[]; candidate: SQLInputValue[] }> = [];
    const insertExposure = exposureDb.prepare('INSERT INTO recommender_exposures VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const userEmbedding = userCentroid ? JSON.stringify(userCentroid) : null;

    // Preload batched evidence, taste lookups, projected clusters, exposure counts, sequence profile,
    // collaborative EASE^R scores, taste dossier, GPU embeddings, cached rich LLM critic adjustments,
    // and LLM vibes outside any write transaction.
    const allFeedKeys = rows.flatMap(r => r.items.map(candidateKey));
    const recentItemKeys = params.signals.recentItems.slice(0, 40).map(contentKey);
    const evidenceMap = evidenceForKeys(allFeedKeys);
    const projectedClusters = userClusters.map(c => projectEmbedding(model.weights, c));
    const exposureCounts = applyLiveOrder ? loadProfileExposureCounts(pid) : undefined;
    const seqProfile = buildSequenceProfile(pid, params.signals, embeddings, now);
    const cfMap = collaborativeScoresForKeys(params.signals, allFeedKeys, { isKids: kids, profileId: pid });
    const tasteDossier = (() => { try { return getProfileTasteDossier(pid); } catch { return null; } })();
    const gpuSemMap = gpuSemanticScoresForProfile(params.signals, allFeedKeys);
    const llmAdj = getProfileRichLlmAdjustments(pid, allFeedKeys, params.signals.context, now);
    const vibeMap = (() => {
      try { return getTitleVibes([...new Set([...allFeedKeys, ...recentItemKeys])]); }
      catch { return new Map<string, TitleVibeEntry>(); }
    })();
    const userVibeWeights = new Map<string, number>();
    const userMoodWeights = new Map<string, number>();
    const userPacingWeights = new Map<string, number>();
    recentItemKeys.forEach((rk, rIdx) => {
      const entry = vibeMap.get(rk);
      if (!entry) return;
      const rw = 1 / (1 + rIdx * 0.15);
      if (entry.mood) userMoodWeights.set(entry.mood, (userMoodWeights.get(entry.mood) || 0) + rw);
      if (entry.pacing) userPacingWeights.set(entry.pacing, (userPacingWeights.get(entry.pacing) || 0) + rw);
      for (const v of entry.vibes) userVibeWeights.set(v, (userVibeWeights.get(v) || 0) + rw);
    });
    const maxUserVibeW = Math.max(0, ...userVibeWeights.values());
    const maxUserMoodW = Math.max(0, ...userMoodWeights.values());
    const maxUserPacingW = Math.max(0, ...userPacingWeights.values());
    const sequenceBoosts = new Map<string, number>();
    const rawMatchInputs: Array<{ key: string; rawScore: number }> = [];
    const seenMatchKeys = new Set<string>();

    const preferredLangs = new Set(
      params.signals.recentItems.map(r => (r.originalLanguage || '').toLowerCase()).filter(Boolean),
    );
    const contextLang = params.signals.context?.language?.split('-')[0]?.toLowerCase();
    if (contextLang) preferredLangs.add(contextLang);
    if (preferredLangs.size === 0) preferredLangs.add('en');

    const recentKeys = new Set(params.signals.recentItems.map(contentKey));
    const recentCast = new Set<string>();
    const recentDirectors = new Set<string>();
    for (const r of params.signals.recentItems.slice(0, 40)) {
      for (const c of r.cast || []) if (c?.name) recentCast.add(c.name.toLowerCase());
      if (r.director) recentDirectors.add(r.director.toLowerCase());
    }
    let maxPeopleWeight = 0;
    for (const v of params.signals.peopleWeights.values()) if (v > maxPeopleWeight) maxPeopleWeight = v;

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
        const matchedUserEmb = selectBestProjectedCluster(model.weights, itemEmb, userClusters, projectedClusters, userCentroid);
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
          evidence: evidenceMap.get(key) || [],
          isKids: kids,
          maxPeopleWeight,
          preferredLangs,
          recentCast,
          recentDirectors,
          recentKeys,
        });
        // Preserve true observed rowPosition in training logs, but neutralize it during inference
        // to eliminate position-bias self-reinforcement.
        const loggedArr = featuresToArray(fObj);
        const servingArr = new Float32Array(loggedArr);
        servingArr[16] = 0;
        // Production provides an ordering, not a calibrated engagement probability.
        const baselineScore = 1 - idx / Math.max(1, row.items.length);
        const v2Out = forwardV2(model.weights, servingArr, itemEmb, matchedUserEmb);
        const seqFit = scoreSequenceFit(item, seqProfile, itemEmb);
        const cfScore = cfMap.get(key)?.score || 0;
        const llmEntry = llmAdj.get(key);
        const llmDelta = llmEntry?.delta || 0;
        const itemVibe = vibeMap.get(key);
        const gpuSem = gpuSemMap.get(key) || 0;
        const effectiveSemMax = Math.max(semMax, gpuSem);
        const cogFit = computeCognitiveLoadFit(itemVibe?.cognitiveLoad, params.signals.context, tasteDossier, now);
        let vibeAffinity = 0;
        let matchedVibeTags: string[] = [];
        let moodMatched = false;
        if (itemVibe && (maxUserVibeW > 0 || maxUserMoodW > 0 || maxUserPacingW > 0)) {
          const matched = itemVibe.vibes.filter(v => (userVibeWeights.get(v) || 0) > 0);
          matchedVibeTags = matched.slice(0, 3);
          const tagScore = maxUserVibeW > 0 && itemVibe.vibes.length
            ? matched.reduce((acc, v) => acc + (userVibeWeights.get(v) || 0) / maxUserVibeW, 0) / Math.min(3, itemVibe.vibes.length)
            : 0;
          const mScore = maxUserMoodW > 0 ? (userMoodWeights.get(itemVibe.mood) || 0) / maxUserMoodW : 0;
          const pScore = maxUserPacingW > 0 ? (userPacingWeights.get(itemVibe.pacing) || 0) / maxUserPacingW : 0;
          moodMatched = mScore >= 0.4;
          vibeAffinity = Math.max(0, Math.min(0.08, (0.5 * tagScore + 0.3 * mScore + 0.2 * pScore) * 0.08));
        }
        const compositeScore = Math.max(0, Math.min(1, v2Out.prob + 0.15 * cfScore + 0.15 * seqFit.score + 0.10 * effectiveSemMax + llmDelta + vibeAffinity + cogFit));
        const servingProb = Math.max(0, Math.min(1, v2Out.prob + llmDelta + vibeAffinity + cogFit + 0.06 * gpuSem));
        if (!sequenceBoosts.has(key)) sequenceBoosts.set(key, seqFit.score);
        if (!seenMatchKeys.has(key)) {
          seenMatchKeys.add(key);
          rawMatchInputs.push({ key, rawScore: compositeScore });
        }
        const deterministicReason = itemVibe && (matchedVibeTags.length + (moodMatched ? 1 : 0)) >= 2
          ? `Matches your taste for ${[...matchedVibeTags.slice(0, 2), ...(moodMatched ? [itemVibe.mood] : [])].join(', ')}`
          : undefined;
        const aiReason = item.aiReason || llmEntry?.reason || deterministicReason;
        const enrichedItem: MediaItem = {
          ...item,
          recommendation: { id: randomUUID(), rowId: row.id },
          ...(itemVibe ? {
            vibes: itemVibe.vibes,
            pacing: itemVibe.pacing,
            mood: itemVibe.mood,
            ...(itemVibe.cognitiveLoad ? { cognitiveLoad: itemVibe.cognitiveLoad } : {}),
            ...(itemVibe.endingType ? { endingType: itemVibe.endingType } : {}),
            ...(itemVibe.hook ? { aiHook: itemVibe.hook } : {}),
          } : {}),
          ...(aiReason ? { aiReason } : {}),
        };
        return {
          item: enrichedItem,
          itemEmb,
          matchedUserEmb,
          sources: rawSources ? Array.from(rawSources) : [],
          key,
          features: Array.from(loggedArr),
          baselineRank: idx + 1,
          baselineProb: baselineScore,
          v2Prob: v2Out.prob,
          servingProb,
        };
      });

      const byV2 = [...scored].sort((a, b) => b.v2Prob - a.v2Prob || a.baselineRank - b.baselineRank);
      frozenLearnedScores.set(row.id, new Map(scored.map(entry => [entry.key, entry.v2Prob])));
      servingScores.set(row.id, new Map(scored.map(entry => [entry.key, entry.servingProb])));
      const v2RankMap = new Map(byV2.map((e, i) => [e.key, i + 1]));

      for (const entry of scored) {
        const features = JSON.stringify(entry.features);
        const rank = v2RankMap.get(entry.key) || entry.baselineRank;
        const v1 = lookupV1Snapshot(pid, row.id, entry.key);
        const rowUserEmb = entry.matchedUserEmb ? JSON.stringify(entry.matchedUserEmb) : userEmbedding;
        writes.push({
          exposure: [pid, entry.item.recommendation!.id, row.id, entry.key, feedId, MODEL_SCHEMA_VERSION,
            `${MODEL_SCHEMA_VERSION}:${model.updates}:${model.updatedAt}`, features,
            entry.itemEmb ? JSON.stringify(entry.itemEmb) : null, rowUserEmb,
            entry.baselineRank, rank, entry.baselineProb, v1?.online_prob || null,
            JSON.stringify(v1) ?? null, entry.v2Prob, JSON.stringify(entry.sources), now],
          candidate: [pid, row.id, entry.key, features, entry.baselineRank, rank, entry.baselineProb, entry.v2Prob, now],
        });
      }

      const attributedRow = { ...row, items: scored.map(entry => entry.item) };
      outputRows.push(applyLiveOrder
        ? rerankLearnedRow(attributedRow, servingScores.get(row.id)!, candidateKey, blendW, {
            ignored: params.signals.ignored,
            exposureCounts,
            variant: params.signals.variant,
            enableExploration: true,
          })
        : attributedRow);
    }

    const matchPercentages = computeCalibratedMatchPercentages(rawMatchInputs);
    const enrichedRows = outputRows.map(row => ({
      ...row,
      items: row.items.map(item => {
        const match = matchPercentages.get(candidateKey(item));
        return match !== undefined ? { ...item, matchPercentage: match } : item;
      }),
    }));
    const finalRows = applyLiveOrder
      ? rerankLearnedRows2D(enrichedRows, servingScores, candidateKey, { isKids: kids, sequenceBoosts })
      : enrichedRows;

    // Feature extraction, inference, sorting and serialization must not own the writer.
    // Publish only prepared values, releasing the lock between small batches. The feed
    // is returned only after every batch succeeds; partial snapshots are never exposed.
    stateWriteBatches(db, writes, write => {
      insertExposure.run(...write.exposure);
      upsert.run(...write.candidate);
    });

    // Evaluation records are independent of training and never replace a prepared feed.
    try {
      const replay = params.rankingReplay;
      if (replay && !applyLiveOrder && process.env.SEMANTIC_MODE !== 'active' && needsRankingSnapshot(pid, replay.at)) {
        // Include eligible but unselected candidates so new row choices can be evaluated honestly.
        const allKeys = new Set(replay.rows.flatMap(row => row.items.map(contentKey)));
        const allowedKeys = new Set([...allKeys].filter(key => !kids || catalogAllowedForProfile(key, pid)));
        // selectRecommendationRows uses the request profile key for deterministic daily tie-breaking.
        // Persist that key separately from the history owner used for outcome attribution.
        const snapshot = makeRankingSnapshot({ id: feedId, profileId: pid, isKids: kids, createdAt: replay.at,
          model: SEMANTIC_ENCODER_VERSION, learnedModel: `${MODEL_SCHEMA_VERSION}:${model.updates}:${model.updatedAt}`,
          profileKey: replay.profileKey, rows: replay.rows, genres: replay.genres, signals: params.signals, metadataSupport: params.metadataSupport,
          semanticSupport: new Map([...semanticShadowScores(profileId)].map(([key, value]) => [key, value / 2])),
          learnedScores: frozenLearnedScores, allowedKeys, servingRows: rows, modelScoreMs: performance.now() - scoringStarted });
        saveRankingSnapshot(snapshot);
      }
    } catch { observeRecommendation('ranking-snapshot', 'failed', 0); }

    if(params.evaluateLocal!==false){
    // 3. Evaluate standalone Two-Tower local retrieval + zero-storage built-in text encoder shadow vs MiniLM
    const retrieval = retrieveTopKLocal(params.signals, model.weights, {
      limit: 50,
      isKids: kids,
      profileId: pid,
      embeddings,
    });
    recordRetrievalShadow(pid, externalKeys, retrieval, now);
    evaluateTextEncoderShadow(pid, params.signals, { isKids: kids, miniLmEmbeddings: embeddings, nowMs: now });

    }

    observeRecommendation('recommender-v2', applyLiveOrder ? stageCfg.stage : 'shadow', performance.now() - started);
    return finalRows;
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
    opportunity?: string;
    baselineRank?: number;
    hardNegatives?: Array<{
      features: Float32Array;
      itemEmb?: number[] | null;
      userCentroid?: number[] | null;
      baselineRank: number;
    }>;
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
    posEmb?: ArrayLike<number> | null; negEmb?: ArrayLike<number> | null;
    userCentroid?: ArrayLike<number> | null; negUserCentroid?: ArrayLike<number> | null;
  }> = [];

  // Experience replay + Pairwise BPR with LambdaRank NDCG-delta weighting
  if (options.replayProfileId) {
    const oppositeLabel: 0 | 1 = label === 1 ? 0 : 1;
    const oppSamples = sampleReplayBatch(options.replayProfileId, oppositeLabel, 3);
    for (const opp of oppSamples) {
      const oppFeat = featuresToArray(opp.features);
      const oppEmb = opp.itemEmb || options.embeddings?.get(opp.contentKey) || null;
      batch.push({
        features: oppFeat,
        label: oppositeLabel,
        weight: Math.min(0.4, opp.sampleWeight * 0.4),
        itemEmb: oppEmb,
        userCentroid: opp.userCentroid,
      });
    }

    const sameOppSamples = options.opportunity
      ? sampleOpportunityReplayPairs(options.replayProfileId, oppositeLabel, options.opportunity, 3)
      : [];

    if (label === 1) {
      const posDcg = 1 / Math.log2(Math.max(1, options.baselineRank ?? 5) + 1);
      for (const hn of options.hardNegatives || []) {
        const negDcg = 1 / Math.log2(Math.max(1, hn.baselineRank) + 1);
        const lambdaMult = hn.baselineRank < (options.baselineRank ?? Infinity)
          ? (1.0 + Math.abs(negDcg - posDcg))
          : 0.75;
        pairs.push({
          posFeatures: features,
          negFeatures: hn.features,
          weight: sampleWeight * lambdaMult,
          posEmb: options.itemEmb,
          negEmb: hn.itemEmb ?? null,
          userCentroid: options.userCentroid,
          negUserCentroid: hn.userCentroid ?? options.userCentroid,
        });
      }
      for (const opp of sameOppSamples) {
        const oppFeat = featuresToArray(opp.features);
        const oppEmb = opp.itemEmb || options.embeddings?.get(opp.contentKey) || null;
        pairs.push({
          posFeatures: features,
          negFeatures: oppFeat,
          weight: sampleWeight * 0.85,
          posEmb: options.itemEmb,
          negEmb: oppEmb,
          userCentroid: options.userCentroid,
          negUserCentroid: opp.userCentroid ?? options.userCentroid,
        });
      }
    } else {
      for (const opp of sameOppSamples) {
        const oppFeat = featuresToArray(opp.features);
        const oppEmb = opp.itemEmb || options.embeddings?.get(opp.contentKey) || null;
        pairs.push({
          posFeatures: oppFeat,
          negFeatures: features,
          weight: sampleWeight * 0.65,
          posEmb: oppEmb,
          negEmb: options.itemEmb,
          userCentroid: opp.userCentroid ?? options.userCentroid,
          negUserCentroid: options.userCentroid,
        });
      }
    }

    // Soft cross-opportunity BPR fallback so ranking gradient is never dead.
    if (pairs.length === 0) {
      for (const opp of oppSamples.slice(0, 2)) {
        const oppFeat = featuresToArray(opp.features);
        const oppEmb = opp.itemEmb || options.embeddings?.get(opp.contentKey) || null;
        if (label === 1) {
          pairs.push({
            posFeatures: features,
            negFeatures: oppFeat,
            weight: sampleWeight * 0.25,
            posEmb: options.itemEmb,
            negEmb: oppEmb,
            userCentroid: options.userCentroid,
            negUserCentroid: opp.userCentroid ?? options.userCentroid,
          });
        } else {
          pairs.push({
            posFeatures: oppFeat,
            negFeatures: features,
            weight: sampleWeight * 0.25,
            posEmb: oppEmb,
            negEmb: options.itemEmb,
            userCentroid: opp.userCentroid ?? options.userCentroid,
            negUserCentroid: options.userCentroid,
          });
        }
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
  enqueueObservation(historyProfileId(profileId), itemKey, origin, event, watchSeconds, nowMs);
}

/** Single transactional writer across processes. A crash leaves an observation available for retry. */
function processObservationsUnlocked(limit = 25): number {
  const db = ensureRegistryTables();
  observationDatabase();
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const found = stateTransaction(db, () => {
      const row = db.prepare(`SELECT o.* FROM recommender_observations o
        LEFT JOIN recommender_observation_state s ON s.observation_id=o.id
        WHERE s.observation_id IS NULL ORDER BY o.id LIMIT 1`).get() as {
          id: number; profile_id: string; recommendation_id: string; row_id: string; content_key: string;
          event_type: string; watch_seconds: number; created_at: number;
        } | undefined;
      if (!row) return false;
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
          recordOnlineOutcome(row.profile_id,row.content_key,{id:row.recommendation_id,rowId:row.row_id},row.event_type,seconds,JSON.parse(snap.v1_snapshot),row.created_at);
        }
        const delta = Math.max(0, weight - prevStrength);
        if (delta > 0) {
          const features = JSON.parse(snap.features_json) as number[];
          const itemEmb = snap.item_embedding ? JSON.parse(snap.item_embedding) : null;
          const userCentroid = snap.user_embedding ? JSON.parse(snap.user_embedding) : null;
          const skippedRows = db.prepare(`SELECT e.features_json, e.item_embedding, e.user_embedding, e.baseline_rank
            FROM recommender_exposures e
            WHERE e.profile_id=? AND e.feed_id=? AND e.row_id=? AND e.content_key<>?
              AND NOT EXISTS (
                SELECT 1 FROM recommender_observations o
                WHERE o.profile_id=e.profile_id AND o.recommendation_id=e.recommendation_id AND o.content_key=e.content_key
                  AND o.event_type IN ('play','watch','complete')
              )
            ORDER BY CASE WHEN e.baseline_rank < ? THEN 0 ELSE 1 END, e.baseline_rank ASC
            LIMIT 3`).all(row.profile_id, snap.feed_id, snap.row_id, row.content_key, snap.baseline_rank) as Array<{
              features_json: string; item_embedding: string | null; user_embedding: string | null; baseline_rank: number;
            }>;
          const hardNegatives = skippedRows.map(sr => ({
            features: featuresToArray(JSON.parse(sr.features_json) as number[]),
            itemEmb: sr.item_embedding ? JSON.parse(sr.item_embedding) as number[] : null,
            userCentroid: sr.user_embedding ? JSON.parse(sr.user_embedding) as number[] : null,
            baselineRank: sr.baseline_rank,
          }));
          const { priorModel, sharedId } = loadProfileModelWithPrior(row.profile_id);
          addReplayExample(row.profile_id,row.content_key,row.row_id,1,weight,features,row.created_at,{itemEmb,userCentroid,opportunity:`${snap.feed_id}:${snap.row_id}`});
          applyV2UpdateWithMetrics(row.profile_id,priorModel.weights,featuresToArray(features),1,delta,{
            itemEmb,userCentroid,replayProfileId:row.profile_id,opportunity:`${snap.feed_id}:${snap.row_id}`,
            baselineRank:snap.baseline_rank,hardNegatives,nowMs:row.created_at,
          });
          applyV2UpdateWithMetrics(sharedId,createInitialWeights(sharedId,isKidsProfile(row.profile_id)),featuresToArray(features),1,delta*0.35,{
            itemEmb,userCentroid,lr:0.006,nowMs:row.created_at,
          });
        }
      }
      db.prepare('INSERT INTO recommender_observation_state VALUES(?,?)').run(row.id,Date.now());
      return true;
    });
    if (!found) break;
    processed++;
  }
  return processed;
}

export function processRecommenderObservations(limit=25):number {
  const token=claimTrainingLock();if(!token)return 0;
  try{return processObservationsUnlocked(limit);}finally{releaseTrainingLock(token);}
}

/** Unselected impressions are weak, uncertain negatives; they are not explicit dislikes. */
function processNegativesUnlocked(nowMs = Date.now(), limit = 25): number {
  processObservationsUnlocked(limit * 4);
  const db = ensureRegistryTables();
  const ids = db.prepare(`SELECT id FROM recommender_events WHERE schema_version=? AND settled=0 AND created_at<=? ORDER BY id LIMIT ?`)
    .all(MODEL_SCHEMA_VERSION,nowMs-NEGATIVE_SETTLE_MS,limit) as Array<{id:number}>;
  for (const { id } of ids) {
    stateTransaction(db, () => {
      const row = db.prepare('SELECT * FROM recommender_events WHERE id=? AND settled=0').get(id) as Record<string,any> | undefined;
      if (row) {
        const { model,priorModel,sharedId } = loadProfileModelWithPrior(row.profile_id);
        const sustained=Number((db.prepare('SELECT COUNT(*) n FROM recommender_events WHERE schema_version=? AND profile_id=? AND evaluated=1 AND label=1').get(MODEL_SCHEMA_VERSION,row.profile_id) as {n:number}).n);
        const train = model.negatives < Math.max(8,sustained * MAX_NEG_PER_POS_RATIO);
        const snap = exposure(row.profile_id,row.content_key,{ id:row.recommendation_id,rowId:row.row_id });
        // Quick-bounce / early-abandon (<90s watch after play) is a stronger negative than a passive unclicked impression.
        const isBounce = (row.event_type === 'play' || row.event_type === 'watch') && Number(row.watch_seconds || 0) < 90;
        const negWeight = isBounce ? 0.25 : 0.06;
        db.prepare('UPDATE recommender_events SET label=0,sample_weight=?,settled=1,evaluated=1,updated_at=? WHERE id=?')
          .run(train ? negWeight : 0,nowMs,id);
        if (train && snap) {
          const features = JSON.parse(row.features_json) as number[];
          const itemEmb = snap.item_embedding ? JSON.parse(snap.item_embedding) : null;
          const userCentroid = snap.user_embedding ? JSON.parse(snap.user_embedding) : null;
          addReplayExample(row.profile_id,row.content_key,row.row_id,0,negWeight,features,nowMs,{itemEmb,userCentroid,opportunity:`${snap.feed_id}:${snap.row_id}`});
          applyV2UpdateWithMetrics(row.profile_id,priorModel.weights,featuresToArray(features),0,negWeight,{
            itemEmb,userCentroid,replayProfileId:row.profile_id,opportunity:`${snap.feed_id}:${snap.row_id}`,nowMs,
          });
          applyV2UpdateWithMetrics(sharedId,createInitialWeights(sharedId,isKidsProfile(row.profile_id)),featuresToArray(features),0,isBounce?0.08:0.02,{itemEmb,userCentroid,lr:0.005,nowMs});
        }
      }
    });
  }
  pruneEventLog();
  return ids.length;
}

export function processPendingNegativesV2(nowMs=Date.now(),limit=25):number {
  const token=claimTrainingLock();if(!token)return 0;
  try{return processNegativesUnlocked(nowMs,limit);}finally{releaseTrainingLock(token);}
}

export function processRecommenderTrainingJob():boolean {
  const token=claimTrainingLock();if(!token)return false;
  const db=observationDatabase();
  const started=performance.now();
  let job:{id:string;profile_id:string;attempts:number}|undefined;
  try {
    db.prepare("UPDATE recommender_training_jobs SET state='queued' WHERE state='running'").run();
    job=db.prepare("UPDATE recommender_training_jobs SET state='running',attempts=attempts+1 WHERE id=(SELECT id FROM recommender_training_jobs WHERE state='queued' AND attempts<3 ORDER BY created_at LIMIT 1) RETURNING id,profile_id,attempts").get() as typeof job;
    if(!job)return false;
    // Compute outside a write transaction. Model publication below uses CAS and a short savepoint.
    warmStartProfileV2(job.profile_id,Date.now(),job.id,token);
    observeRecommendation('recommender-training','success',performance.now()-started);
    return true;
  } catch(error) {
    observeRecommendation('recommender-training','failed',performance.now()-started);
    if(job && ownsTrainingLock(token))db.prepare("UPDATE recommender_training_jobs SET state=?,error=? WHERE id=?")
      .run(job.attempts>=3?'failed':'queued',String(error).slice(0,250),job.id);
    return false;
  } finally {releaseTrainingLock(token);}
}

function historyFingerprint(profile:string):string {
  const history=historicalTitles(profile,recommendationSignals(profile));
  return createHash('sha256').update(JSON.stringify(history.map(h=>contentKey(h.item)).sort())).digest('hex');
}
/** All configured accounts/profiles participate; no hard-coded names or default-profile preference. */
export function scheduleProfileTraining():number {
  const db=observationDatabase();
  const profiles=readState<Array<{id:string;historyUserId?:string}>>('profiles',[]);
  let queued=0;
  for(const profile of profiles){
    const pid=historyProfileId(profile.id);
    const signals=recommendationSignals(pid);
    if(historicalTitles(pid,signals).length<2)continue; // Cold profiles inherit their adult/kids prior.
    const fingerprint=historyFingerprint(pid);
    const existing=db.prepare('SELECT fingerprint,schema_version FROM recommender_profile_training_state WHERE profile_id=?').get(pid) as {fingerprint:string;schema_version:number}|undefined;
    if(existing?.fingerprint===fingerprint&&existing.schema_version===MODEL_SCHEMA_VERSION)continue;
    const priorRun=db.prepare('SELECT warm_started_at FROM recommender_models_v2 WHERE profile_id=? AND schema_version=?').get(pid,MODEL_SCHEMA_VERSION) as {warm_started_at:number}|undefined;
    if(priorRun && Date.now()-priorRun.warm_started_at<7*86400000)continue;
    if(db.prepare("SELECT 1 FROM recommender_training_jobs WHERE profile_id=? AND state='failed'").get(pid))continue;
    queueWarmStart(pid);queued++;
  }
  return queued;
}

/**
 * Warm-start `v2-wide-deep-fm` (and its Two-Tower 384->32 projection head) from the profile's
 * real viewing history (imported Netflix titles + HomeStream watches) vs unwatched catalog negatives.
 */
export function warmStartProfileV2(profileId: string, nowMs = Date.now(), jobId?:string, trainingToken?:string): {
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
  const pid = historyProfileId(profileId);
  const kids = isKidsProfile(pid);
  const revision=learningRevision(pid);

  // Harvest all cached TMDB, Trakt, MDBList, Wikidata, and local library titles already in SQLite (zero API calls)
  const { harvested: harvestedCatalog } = harvestCachedCatalogFromProviders(nowMs);

  const signals = recommendationSignals(pid);
  const history = historicalTitles(pid,signals).filter(h=>!kids || catalogAllowedForProfile(contentKey(h.item),pid));
  const watched = history.map(h=>h.item);

  if (watched.length) indexCatalogItems(watched, nowMs);

  const watchedKeys = new Set(signals.recentItems.map(contentKey));
  const negRows = db.prepare(`
    SELECT content_key, tmdb_id, media_type, title, year, genres_json, overview, community_rating, runtime_minutes, original_language, is_local
    FROM recommender_catalog
    
    ORDER BY content_key
    LIMIT 8000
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

  // Deterministic seeded shuffle across types/genres instead of alphabetical Movie:100.. prefix
  const fnvKey = (s: string) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  negItems.sort((a, b) => fnvKey(`${pid}:${a.tmdbId}:${a.type}`) - fnvKey(`${pid}:${b.tmdbId}:${b.type}`));

  const embeddings = loadLatestEmbeddings();

  let evidenceEnriched = 0;
  let embeddingsMatched = 0;

  const makeExample = (item: MediaItem, past: RecommendationSignals, explicitWeight = 0.4) => {
    const {centroid,clusters}=buildUserTasteVectors(past,embeddings);
    const maxGenreWeight=Math.max(1e-6,...past.genreWeights.values());
    const key = contentKey(item);
    const emb = embeddings.get(key) || null;
    if (emb) embeddingsMatched++;
    let semMax = 0;
    let semMean = 0;
    let bestCluster = centroid;
    if (emb && clusters.length) {
      let sum = 0;
      let bestSim = -Infinity;
      for (const c of clusters) {
        const rawSim = cosine(emb, c);
        if (rawSim > bestSim) {
          bestSim = rawSim;
          bestCluster = c;
        }
        const s = Math.max(0, rawSim);
        if (s > semMax) semMax = s;
        sum += s;
      }
      semMean = sum / clusters.length;
    }
    const evList = evidenceFor(key);
    if (evList.length > 0) evidenceEnriched++;
    const metaSupport = evList.length > 0 ? evidenceBoost(evList, item, past) : 0;
    // Historical recommendation ranks/provider agreement were not recorded. Do not fabricate them.
    const srcCount=0;
    const fusionProxy=0;

    const fObj = extractFeatures24(item, {
      signals:past,
      fusionScore: fusionProxy,
      maxFusionScore: 1,
      sourceCount: srcCount,
      metadataSupport: metaSupport,
      semanticMax: semMax,
      semanticMean: semMean,
      rowPosition: 0,
      maxGenreWeight,
      nowMs,
      evidence: evList,
      isKids: kids,
    });
    const features=featuresToArray(fObj);
    // Historical device/time/position were not observed. Do not invent them from training time.
    features[13]=0;features[14]=0;features[15]=0;features[16]=0;
    return { key,features,emb,centroid:bestCluster,item,weight:explicitWeight,explicit:false };
  };

  const posExamples = history.map((h)=>makeExample(h.item,historicalSignals(signals,history.filter(older=>older.at<h.at).map(older=>older.item)),0.4));
  const posKeySet = new Set(posExamples.map(p => p.key));
  const explicitNegExamples: Array<ReturnType<typeof makeExample>> = [];

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_feedback'").get()) {
    const fbRows = db.prepare('SELECT content_key, metadata_json, rating FROM recommendation_feedback WHERE profile_id=?')
      .all(pid) as Array<{ content_key: string; metadata_json: string; rating: number }>;
    const fullPast = historicalSignals(signals, history.map(h => h.item));
    for (const fb of fbRows) {
      if (kids && !catalogAllowedForProfile(fb.content_key, pid)) continue;
      let item: MediaItem;
      try { item = JSON.parse(fb.metadata_json) as MediaItem; } catch { continue; }
      if (!item?.tmdbId) continue;
      if (fb.rating < 0) {
        const neg = makeExample(item, fullPast, 0.65);
        neg.explicit = true;
        explicitNegExamples.push(neg);
      } else if (fb.rating > 0) {
        const w = fb.rating === 2 ? 0.75 : 0.55;
        const existing = posExamples.find(p => p.key === fb.content_key);
        if (existing) {
          existing.weight = Math.max(existing.weight, w);
        } else if (!posKeySet.has(fb.content_key)) {
          const pos = makeExample(item, fullPast, w);
          pos.explicit = true;
          posExamples.push(pos);
          posKeySet.add(fb.content_key);
        }
      }
    }
  }

  const unlabeled = negItems.slice(0, Math.max(20, posExamples.length * 2));
  // Pair each unknown candidate with precisely the same historical context as its positive.
  const negExamples = history.map((h,i)=>unlabeled.length?makeExample(unlabeled[i%unlabeled.length],historicalSignals(signals,history.filter(older=>older.at<h.at).map(older=>older.item)),0.10):null)
    .filter((e):e is NonNullable<typeof e>=>e!==null);

  const shareGenre = (a: MediaItem, b: MediaItem) => {
    const gs = new Set((a.genres || []).map(g => g.toLowerCase()));
    return (b.genres || []).some(g => gs.has(g.toLowerCase()));
  };

  const { model, priorModel, sharedId } = loadProfileModelWithPrior(pid);
  const staticPrior = createInitialWeights(sharedId, kids);
  const epochs = 3;

  if (posExamples.length >= 2 && (negExamples.length >= 2 || explicitNegExamples.length >= 1)) {
    const batchSize = 16;
    for (let ep = 0; ep < epochs; ep++) {
      // Cosine annealing across epochs
      const epLr = 0.012 * (0.4 + 0.6 * 0.5 * (1 + Math.cos((Math.PI * ep) / epochs)));
      const priorLr = epLr / 3;
      for (let i = 0; i < posExamples.length; i += batchSize) {
        const posSlice = posExamples.slice(i, i + batchSize);
        const batch: Array<{
          features: Float32Array; label: 0 | 1; weight: number;
          itemEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
        }> = [];
        const pairs: Array<{
          posFeatures: Float32Array; negFeatures: Float32Array; weight: number;
          posEmb?: ArrayLike<number> | null; negEmb?: ArrayLike<number> | null;
          userCentroid?: ArrayLike<number> | null; negUserCentroid?: ArrayLike<number> | null;
        }> = [];

        for (let j = 0; j < posSlice.length; j++) {
          const p = posSlice[j];
          batch.push({ features: p.features, label: 1, weight: p.weight, itemEmb: p.emb, userCentroid: p.centroid });

          // 1) Hard negative: explicit dislike if present, else same-type / genre-overlapping unlabeled item
          let hardNeg: ReturnType<typeof makeExample> | undefined;
          let hardIsExplicit = false;
          if (explicitNegExamples.length > 0) {
            hardNeg = explicitNegExamples[(i + j) % explicitNegExamples.length];
            hardIsExplicit = true;
          } else if (negExamples.length > 0) {
            hardNeg = negExamples.find(n => n.item.type === p.item.type && shareGenre(p.item, n.item))
              ?? negExamples[(i + j) % negExamples.length];
          }
          if (hardNeg) {
            batch.push({
              features: hardNeg.features,
              label: 0,
              weight: hardIsExplicit ? 0.5 : 0.10,
              itemEmb: hardNeg.emb,
              userCentroid: hardNeg.centroid,
            });
            pairs.push({
              posFeatures: p.features,
              negFeatures: hardNeg.features,
              weight: hardIsExplicit ? 0.55 : 0.22,
              posEmb: p.emb,
              negEmb: hardNeg.emb,
              userCentroid: p.centroid,
              negUserCentroid: hardNeg.centroid,
            });
          }

          // 2) Diverse unlabeled negative
          if (negExamples.length > 0) {
            const divNeg = negExamples[(i + j + 7) % negExamples.length];
            if (!hardNeg || divNeg.key !== hardNeg.key) {
              pairs.push({
                posFeatures: p.features,
                negFeatures: divNeg.features,
                weight: 0.12,
                posEmb: p.emb,
                negEmb: divNeg.emb,
                userCentroid: p.centroid,
                negUserCentroid: divNeg.centroid,
              });
            }
          }
        }

        model.weights = trainStepV2(model.weights, model.adam, priorModel.weights, batch, pairs, epLr, 0.025);
        model.updates += 1;
        priorModel.weights = trainStepV2(priorModel.weights, priorModel.adam, staticPrior, batch, pairs, priorLr, 0.03);
        priorModel.updates += 1;
      }
    }
  }

  model.warmStartedAt = nowMs;
  model.updatedAt = nowMs;
  priorModel.updatedAt = nowMs;
  const currentFingerprint = historyFingerprint(pid);

  const ckpt = stateTransaction(db, () => {
    if(trainingToken && !ownsTrainingLock(trainingToken))throw new Error('Training lease expired; refusing stale publication');
    if(learningRevision(pid)!==revision)throw new Error('Profile changed during training; retry with current history');
    // Seed replay buffer only after CAS confirms this training run is still current.
    if (posExamples.length >= 2 && negExamples.length >= 2) {
      for (const p of posExamples.slice(0, 80)) addReplayExample(pid,p.key,'warm-start',1,0.4,Array.from(p.features),nowMs,{itemEmb:p.emb,userCentroid:p.centroid});
    }
    saveModelV2(priorModel);
    saveModelV2(model);
    const ckpt = createCheckpoint(
      pid,
      `Warm-start (${posExamples.length} watched, ${negExamples.length} unlabelled comparisons, ${evidenceEnriched} MDBList/Wikidata, ${embeddingsMatched} MiniLM)`,
    );
    observationDatabase().prepare(`INSERT INTO recommender_profile_training_state VALUES(?,?,?) ON CONFLICT(profile_id)
      DO UPDATE SET schema_version=excluded.schema_version,fingerprint=excluded.fingerprint`).run(pid,MODEL_SCHEMA_VERSION,currentFingerprint);
    if(jobId)db.prepare("UPDATE recommender_training_jobs SET state='done',result=?,error=NULL WHERE id=?")
      .run(JSON.stringify({checkpointId:ckpt.checkpointId,updates:model.updates}),jobId);
    return ckpt;
  });
  // Record shadow comparisons only after the model commit succeeds.
  const retrieval = retrieveTopKLocal(signals, model.weights, { limit: 50, isKids: kids, profileId: pid, embeddings });
  recordRetrievalShadow(pid, new Set<string>(), retrieval, nowMs);
  const textShadow = evaluateTextEncoderShadow(pid, signals, { isKids: kids, miniLmEmbeddings: embeddings, nowMs });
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
  const pid = historyProfileId(profileId);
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
  const modelRows = db.prepare('SELECT * FROM recommender_models_v2 WHERE schema_version=? ORDER BY CASE WHEN profile_id IN (?,?) THEN 0 ELSE 1 END, updated_at DESC')
    .all(MODEL_SCHEMA_VERSION, HOUSEHOLD_PRIOR_ID, KIDS_PRIOR_ID) as Array<Record<string, unknown>>;

  const eventCounts = db.prepare(
    'SELECT COUNT(*) total, SUM(CASE WHEN settled=0 THEN 1 ELSE 0 END) pending, SUM(CASE WHEN label IN (0,1) THEN 1 ELSE 0 END) labeled FROM recommender_events WHERE schema_version=?',
  ).get(MODEL_SCHEMA_VERSION) as { total?: number; pending?: number; labeled?: number };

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
    trainingOnly:process.env.RECOMMENDER_ALLOW_PROMOTION!=='1',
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
      observations:Number((observationDatabase().prepare('SELECT COUNT(*) n FROM recommender_observations').get() as {n:number}).n),
      trainingJobs:observationDatabase().prepare('SELECT id,profile_id,state,attempts,error,created_at FROM recommender_training_jobs ORDER BY created_at DESC LIMIT 30').all(),
    },
    collaborative: collaborativeStats(),
    sequence: { enabled: true },
    hostGuard: hostGuardStatus(),
    llmCritic: llmCriticStatus(),
    models,
    retrievals,
    textEncoderShadow,
    checkpoints: listCheckpoints(),
  };
}

/**
 * Nightly idle replay calibration + local collaborative graph refresh.
 * Gated by whole-Proxmox-node ML headroom so builds/other LXCs are never starved.
 */
export function runNightlyReplayCalibration(nowMs = Date.now()): {
  profilesTrained: number;
  cfRefreshed: { items: number; edges: number };
  pausedReason?: string;
} {
  const admission = checkHostHeadroom('ml', nowMs);
  if (!admission.allowed) {
    return { profilesTrained: 0, cfRefreshed: { items: 0, edges: 0 }, pausedReason: admission.reason };
  }
  const cfRefreshed = refreshLocalCollaborativeGraph(nowMs);
  const token = claimTrainingLock();
  if (!token) {
    return { profilesTrained: 0, cfRefreshed, pausedReason: 'Training lock busy' };
  }
  let profilesTrained = 0;
  try {
    const db = ensureRegistryTables();
    const profiles = db.prepare(
      'SELECT profile_id, updated_at FROM recommender_models_v2 WHERE schema_version=? AND profile_id NOT IN (?,?)',
    ).all(MODEL_SCHEMA_VERSION, HOUSEHOLD_PRIOR_ID, KIDS_PRIOR_ID) as Array<{ profile_id: string; updated_at: number }>;

    for (const p of profiles) {
      if (!checkHostHeadroom('ml', nowMs).allowed) break;
      const totalReplay = Number(
        (db.prepare('SELECT COUNT(*) n FROM recommender_replay WHERE profile_id=?').get(p.profile_id) as { n: number } | undefined)?.n || 0,
      );
      if (totalReplay < 10) continue;
      const posBatch = sampleReplayBatch(p.profile_id, 1, 16);
      const negBatch = sampleReplayBatch(p.profile_id, 0, 16);
      const batch: Array<{
        features: Float32Array; label: 0 | 1; weight: number;
        itemEmb?: ArrayLike<number> | null; userCentroid?: ArrayLike<number> | null;
      }> = [];
      for (const s of posBatch) {
        batch.push({ features: featuresToArray(s.features), label: 1, weight: Math.min(0.6, s.sampleWeight), itemEmb: s.itemEmb, userCentroid: s.userCentroid });
      }
      for (const s of negBatch) {
        batch.push({ features: featuresToArray(s.features), label: 0, weight: Math.min(0.4, s.sampleWeight), itemEmb: s.itemEmb, userCentroid: s.userCentroid });
      }
      if (!batch.length) continue;

      const pairs: Array<{
        posFeatures: Float32Array; negFeatures: Float32Array; weight: number;
        posEmb?: ArrayLike<number> | null; negEmb?: ArrayLike<number> | null;
        userCentroid?: ArrayLike<number> | null; negUserCentroid?: ArrayLike<number> | null;
      }> = [];
      const pairCount = Math.min(posBatch.length, negBatch.length, 8);
      for (let i = 0; i < pairCount; i++) {
        const pos = posBatch[i];
        const neg = negBatch[i];
        pairs.push({
          posFeatures: featuresToArray(pos.features),
          negFeatures: featuresToArray(neg.features),
          weight: 0.2,
          posEmb: pos.itemEmb,
          negEmb: neg.itemEmb,
          userCentroid: pos.userCentroid,
          negUserCentroid: neg.userCentroid,
        });
      }

      const { model, priorModel } = loadProfileModelWithPrior(p.profile_id);
      model.weights = trainStepV2(model.weights, model.adam, priorModel.weights, batch, pairs, 0.005, 0.025);
      model.updates += 1;
      model.updatedAt = nowMs;
      if (ownsTrainingLock(token)) {
        saveModelV2(model);
        profilesTrained++;
      }
    }
  } finally {
    releaseTrainingLock(token);
  }
  return { profilesTrained, cfRefreshed };
}

export const standaloneRecommender = {
  indexAndScoreFeed: indexAndScoreFeedV2,
  observeOutcome: observeRecommenderOutcomeV2,
  processObservations: processRecommenderObservations,
  processTrainingJob: processRecommenderTrainingJob,
  queueWarmStart,
  scheduleProfileTraining,
  processPendingNegatives: processPendingNegativesV2,
  warmStartProfile: warmStartProfileV2,
  previewRetrieval: previewStandaloneRetrieval,
  status: standaloneRecommenderStatus,
  isEligibleForLive: (profileId: string) => promotionGate(historyProfileId(profileId)).eligible,
  runNightlyCalibration: runNightlyReplayCalibration,
  refreshCollaborativeGraph: refreshLocalCollaborativeGraph,
  getStageConfig,
  saveStageConfig,
  createCheckpoint,
  listCheckpoints,
  rollbackToCheckpoint,
  exportDatasetJsonl: exportTrainingDatasetJsonl,
  resetProfile: resetProfileV2,
};

export type { ModelStage };
