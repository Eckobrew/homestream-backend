import {observeRecommendation,workerHeartbeat} from './lib/recommendation-observability';
import { warmFeedArtwork, pruneArtworkCache, stopArtworkWarmup } from './lib/artwork-cache';
import { runAutoRequestCycle } from './lib/auto-requests';
import { warmEnrichmentStep } from './lib/recommendation-enrichment';
import { processPendingOnlineNegatives } from './lib/recommendation-online-ranker';
import { standaloneRecommender } from './recommender/engine';
import { checkHostHeadroom } from './recommender/host-guard';
import { clearRemoteLlmBackoff, isRemoteLlmAvailable, isRemoteLlmUrl, runLlmCriticForProfile, unloadRemoteLlmModel, warmLlmVibeStep } from './recommender/llm-critic';
import {
  refreshEditorialRowCuration,
  refreshProfileTasteDossier,
  refreshProfileUnexpectedBridges,
  refreshWatchTogetherForPair,
  runRichCriticForProfile,
  warmCognitiveLoadAndHooksStep,
  warmGpuEmbeddingsStep,
} from './recommender/llm-ultimate';
import { buildDynamicMicroRows } from './recommender/slate';
import { isKids } from './lib/parental-store';
import {
  countPendingAiWork,
  evaluateWolWakeDecision,
  getWolState,
  isAppUserActive,
  isExternalLlmBackfillRunning,
  isInBackfillWindow,
  isRemoteLlmLikelyAsleep,
  keepRemoteLlmAwakeForApp,
  markAiDrainCompleted,
  probeRemoteLlm,
  setWolStateInt,
  unloadLoadedRemoteLlmModels,
  wakeRemoteLlmIfNeeded,
  wolConfig,
} from './recommender/llm-wol';
import { warmBookVibesStep, warmDownloadExplanationsStep, warmMusicVibesStep, warmPosterStylesStep, warmYouTubeSummariesStep } from './lib/ai-features';
import { readState } from './state/database';
import { recommendationSignals } from './lib/recommendation-signals';
import type { MediaItem, UserProfile } from './types';
import { refreshRankingReport } from './recommender/ranking-evaluation-store';
import { releaseIdleSemanticModel, warmSemanticStep } from './lib/recommendation-semantic';
import { claimFeedBuild, finishFeedBuild, renewFeedBuild } from './lib/recommendation-jobs';
import { buildHome } from './services/home/handler';
import { HttpRequest } from './http';
import { pruneProviderCache } from './lib/provider-cache';
import { closeStateDatabases } from './state/database';
import { backgroundDatabaseTask } from './lib/background-database';
import { log } from './log';
process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND = '1';
let lastTrainingSchedule=0;
let lastNightlyCalibration=0;
let lastRankingEvaluation=0;
let lastHeartbeat=0;
let lastCleanup = 0;
let lastAutoRequest = 0;
const POST_DRAIN_SLEEP_WINDOW_MS = 45 * 60_000;
const APP_KEEPALIVE_INTERVAL_MS = 4 * 60_000;
let lastAiAux = 0;
let auxInitialized = false;
let lastRemoteProbe = 0;
let lastAppKeepaliveAttempt = 0;
let wasInBackfillWindow = false;
let remoteDrainActive = false;
let remoteDrainRanWork = false;
let remoteTextUnloadedForEmbed = false;
let remoteUnloadedForVision = false;
let remoteStallRounds = 0;
let stopping = false;

function resetRemoteDrain() {
  remoteDrainActive = false;
  remoteDrainRanWork = false;
  remoteTextUnloadedForEmbed = false;
  remoteUnloadedForVision = false;
  remoteStallRounds = 0;
  lastRemoteProbe = Date.now();
}

async function runAiProfileUltimatePass(useRichCritic: boolean): Promise<number> {
  let progress = 0;
  const profiles = readState<UserProfile[]>('profiles', []).slice(0, 3);
  const resolvedPids: string[] = [];
  for (const p of profiles) {
    if (stopping) break;
    const pid = p.historyUserId || p.id;
    resolvedPids.push(pid);
    const sig = recommendationSignals(pid);
    if (!sig.recentItems.length) continue;
    const preview = standaloneRecommender.previewRetrieval(pid, useRichCritic ? 40 : 15);
    const items: MediaItem[] = preview.candidates.map(c => ({
      id: `tmdb-${c.mediaType}-${c.tmdbId}`,
      tmdbId: c.tmdbId,
      type: c.mediaType === 'tv' ? 'Series' : 'Movie',
      title: c.title,
      year: c.year ?? undefined,
      genres: c.genres,
      overview: '',
      posterUrl: '',
      backdropUrl: '',
      source: c.isLocal ? 'native' : 'tmdb',
      status: c.isLocal ? 'available' : 'not_requested',
    }));
    if (useRichCritic) {
      const dossierRes = await refreshProfileTasteDossier(pid);
      if (dossierRes.updated) progress++;
      if (!stopping && items.length && isRemoteLlmAvailable()) {
        const res = await runRichCriticForProfile(pid, items, sig);
        progress += res.scored;
      }
      if (!stopping && isRemoteLlmAvailable()) {
        const bridgeRes = await refreshProfileUnexpectedBridges(pid, sig, { isKids: isKids(p) });
        progress += bridgeRes.created;
      }
      if (!stopping && items.length && isRemoteLlmAvailable()) {
        const microRows = buildDynamicMicroRows(items, sig, { isKids: isKids(p), profileId: pid });
        const curRes = await refreshEditorialRowCuration(pid, microRows);
        progress += curRes.curated;
      }
    } else if (items.length) {
      const res = await runLlmCriticForProfile(pid, items, sig);
      progress += res.scored;
    }
  }
  if (useRichCritic && resolvedPids.length >= 2) {
    let pairCount = 0;
    for (let i = 0; i < resolvedPids.length && pairCount < 2 && !stopping; i++) {
      for (let j = i + 1; j < resolvedPids.length && pairCount < 2 && !stopping; j++) {
        if (!isRemoteLlmAvailable()) break;
        const wtRes = await refreshWatchTogetherForPair(resolvedPids[i], resolvedPids[j]);
        if (wtRes.updated) progress++;
        pairCount++;
      }
    }
  }
  return progress;
}
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { stopping = true; void stopArtworkWarmup(); });
while (!stopping) {
  try {
    if (Date.now()-lastCleanup > 60000) {
      await backgroundDatabaseTask('provider cleanup', pruneProviderCache);
      await backgroundDatabaseTask('artwork cleanup', pruneArtworkCache);
      await backgroundDatabaseTask('online negatives', () => processPendingOnlineNegatives(Date.now(), 25));
      await backgroundDatabaseTask('recommender negatives', () => standaloneRecommender.processPendingNegatives(Date.now(), 15));
      await releaseIdleSemanticModel();
      lastCleanup=Date.now();
    }
    if (!stopping && Date.now()-lastAutoRequest > 15 * 60000) {
      lastAutoRequest = Date.now();
      await backgroundDatabaseTask('auto requests', () => runAutoRequestCycle().catch(() => {}));
    }
    if(Date.now()-lastHeartbeat>15000){workerHeartbeat();lastHeartbeat=Date.now();}
    if(Date.now()-lastTrainingSchedule>10*60000){await backgroundDatabaseTask('training schedule', () => standaloneRecommender.scheduleProfileTraining());lastTrainingSchedule=Date.now();}
    if(Date.now()-lastNightlyCalibration>24*3600000){
      lastNightlyCalibration=Date.now();
      if(checkHostHeadroom('ml').allowed){
        await backgroundDatabaseTask('nightly calibration', () => standaloneRecommender.runNightlyCalibration());
      }
    }
    const job = await backgroundDatabaseTask('feed claim', claimFeedBuild);
    if (!job) {
      if (Date.now() - lastRankingEvaluation > 60000) {
        lastRankingEvaluation = Date.now();
        await backgroundDatabaseTask('ranking evaluation', () => { try { refreshRankingReport(); } catch { observeRecommendation('ranking-evaluation', 'failed', 0); } });
      }
      await backgroundDatabaseTask('observations', () => standaloneRecommender.processObservations(10));
      if (await backgroundDatabaseTask('model training', () => standaloneRecommender.processTrainingJob())) continue;
      let warmed = 0;
      if (!stopping) {
        if (checkHostHeadroom('ml').allowed) {
          warmed = await backgroundDatabaseTask('semantic warmup', () => warmSemanticStep(16));
          if (!stopping && warmed === 0) warmed = await backgroundDatabaseTask('enrichment', () => warmEnrichmentStep(6));
        } else {
          await releaseIdleSemanticModel(true);
        }
        const llmUrl = (process.env.RECOMMENDER_LLM_URL || '').trim();
        const remoteLlm = isRemoteLlmUrl(llmUrl);
        if (!stopping && llmUrl && remoteLlm) {
          const cfg = wolConfig();
          const now = Date.now();
          const backfillRunning = isExternalLlmBackfillRunning();
          const wolState = await backgroundDatabaseTask('wol state', () => getWolState());
          if (!auxInitialized) {
            auxInitialized = true;
            if (wolState.lastDrainCompletedAt > 0) {
              lastAiAux = Math.max(lastAiAux, wolState.lastDrainCompletedAt);
            }
          }
          const auxIntervalMs = Math.max(60, cfg.cooldownMinutes) * 60_000;
          const appActive = cfg.enabled && cfg.wakeOnAppUse && isAppUserActive(now, wolState, cfg);
          const inBackfillWindow = isInBackfillWindow(now, cfg.backfillStartHour, cfg.backfillEndHour);

          if (appActive) {
            // Yield any background backfill immediately so interactive AI gets the GPU.
            if (remoteDrainActive) {
              resetRemoteDrain();
            }
            const lastKeepalive = Math.max(wolState.lastKeepaliveAt, lastAppKeepaliveAttempt);
            const wakeFailedRecently =
              wolState.lastAppWakeFailedAt > wolState.lastReachableAt &&
              now - wolState.lastAppWakeFailedAt < cfg.appWakeCooldownMinutes * 60_000;
            const asleepAndNotWaking =
              isRemoteLlmLikelyAsleep(now, 60_000) && wolState.lastAppWakeAt <= wolState.lastProbeAt;
            if (
              !wakeFailedRecently &&
              !asleepAndNotWaking &&
              (!wolState.appKeepaliveActive || now - lastKeepalive >= APP_KEEPALIVE_INTERVAL_MS)
            ) {
              lastAppKeepaliveAttempt = now;
              const ok = await keepRemoteLlmAwakeForApp({ keepAlive: '10m' });
              if (ok) clearRemoteLlmBackoff();
            }
          } else {
            let rolledIntoBackfill = false;
            if (wolState.appKeepaliveActive) {
              if (inBackfillWindow && !backfillRunning) {
                const pending = await backgroundDatabaseTask('ai pending count', () => countPendingAiWork());
                const auxDue = now - lastAiAux >= auxIntervalMs;
                if (pending.total > 0 || auxDue) {
                  await backgroundDatabaseTask('wol state update', () => setWolStateInt('app_keepalive_active', 0));
                  if (await probeRemoteLlm()) {
                    clearRemoteLlmBackoff();
                    remoteDrainActive = true;
                    remoteDrainRanWork = false;
                    remoteTextUnloadedForEmbed = false;
                    remoteUnloadedForVision = false;
                    remoteStallRounds = 0;
                    rolledIntoBackfill = true;
                  }
                }
              }
              if (!rolledIntoBackfill) {
                await unloadLoadedRemoteLlmModels({ onlyLoaded: true });
                await backgroundDatabaseTask('wol state update', () => setWolStateInt('app_keepalive_active', 0));
                lastRemoteProbe = now;
              }
            }

            if (!backfillRunning) {
              const adminJustWoke = wolState.lastWakeAt > lastRemoteProbe && lastRemoteProbe > 0;
              if (!inBackfillWindow && !adminJustWoke) {
                if (remoteDrainActive) {
                  if (remoteDrainRanWork) await markAiDrainCompleted({ onlyLoaded: true });
                  resetRemoteDrain();
                }
              } else {
                if (!remoteDrainActive) {
                  const enteredWindow = inBackfillWindow && !wasInBackfillWindow;
                  const sinceLastDrain = wolState.lastDrainCompletedAt > 0 ? now - wolState.lastDrainCompletedAt : Infinity;
                  const inPostDrainQuietWindow = !adminJustWoke && sinceLastDrain < POST_DRAIN_SLEEP_WINDOW_MS;
                  const dueForProbe = lastRemoteProbe === 0 || enteredWindow || now - lastRemoteProbe > 15 * 60_000;
                  if (!inPostDrainQuietWindow && (adminJustWoke || dueForProbe)) {
                    const pending = await backgroundDatabaseTask('ai pending count', () => countPendingAiWork());
                    const auxDue = now - lastAiAux >= auxIntervalMs;
                    lastRemoteProbe = now;
                    if (!adminJustWoke && pending.total === 0 && !auxDue) {
                      // Nothing pending and aux refresh not due — do not poke the sleeping GPU PC.
                    } else {
                      const reachable = await probeRemoteLlm();
                      if (reachable) {
                        clearRemoteLlmBackoff();
                        if (pending.total > 0 || auxDue || adminJustWoke) {
                          remoteDrainActive = true;
                          remoteDrainRanWork = false;
                          remoteTextUnloadedForEmbed = false;
                          remoteUnloadedForVision = false;
                          remoteStallRounds = 0;
                        }
                      } else if (pending.total > 0) {
                        const decision = evaluateWolWakeDecision();
                        if (decision.shouldWake) {
                          const wakeRes = await wakeRemoteLlmIfNeeded();
                          if (wakeRes.woke || wakeRes.alreadyAwake) {
                            clearRemoteLlmBackoff();
                            remoteDrainActive = true;
                            remoteDrainRanWork = false;
                            remoteTextUnloadedForEmbed = false;
                            remoteUnloadedForVision = false;
                            remoteStallRounds = 0;
                          }
                        }
                      }
                    }
                  }
                }
                if (!stopping && remoteDrainActive) {
                  const before = await backgroundDatabaseTask('ai pending count', () => countPendingAiWork());
                  let progress = 0;
                  // Phase 1: qwen2.5:7b text work (keep text model loaded continuously)
                  const hasTextWork = before.vibes > 0 || before.richVibes > 0 || before.music > 0 || before.books > 0 || before.youtube > 0;
                  if (hasTextWork) {
                    if (!stopping && before.vibes > 0) {
                      const res = await backgroundDatabaseTask('llm vibes', () => warmLlmVibeStep(8));
                      progress += res.tagged;
                    }
                    if (!stopping && before.richVibes > 0 && isRemoteLlmAvailable()) {
                      const res = await backgroundDatabaseTask('llm rich vibes', () => warmCognitiveLoadAndHooksStep(10));
                      progress += res.updated;
                    }
                    if (!stopping && before.music > 0 && isRemoteLlmAvailable()) {
                      const res = await backgroundDatabaseTask('ai music vibes', () => warmMusicVibesStep(6));
                      progress += res.tagged;
                    }
                    if (!stopping && before.books > 0 && isRemoteLlmAvailable()) {
                      const res = await backgroundDatabaseTask('ai book vibes', () => warmBookVibesStep(6));
                      progress += res.tagged;
                    }
                    if (!stopping && before.youtube > 0 && isRemoteLlmAvailable()) {
                      const res = await backgroundDatabaseTask('ai youtube summaries', () => warmYouTubeSummariesStep(4));
                      progress += res.summarized;
                    }
                  }
                  if (!stopping && isRemoteLlmAvailable() && Date.now() - lastAiAux >= auxIntervalMs) {
                    lastAiAux = Date.now();
                    const dlRes = await backgroundDatabaseTask('ai download explanations', () => warmDownloadExplanationsStep(4));
                    progress += dlRes.explained;
                    const ultimateProg = await backgroundDatabaseTask('ai ultimate profile pass', () => runAiProfileUltimatePass(true));
                    progress += ultimateProg;
                  }
                  if (!stopping && isRemoteLlmAvailable()) {
                    const afterText = await backgroundDatabaseTask('ai pending count', () => countPendingAiWork());
                    const textClear = afterText.vibes === 0 && afterText.richVibes === 0 && afterText.music === 0 && afterText.books === 0 && afterText.youtube === 0;
                    // Phase 2: GPU embeddings (unload 7B first!)
                    if (textClear && afterText.embeddings > 0 && process.env.RECOMMENDER_EMBED_MODEL) {
                      if (!remoteTextUnloadedForEmbed) {
                        await unloadRemoteLlmModel(process.env.RECOMMENDER_LLM_MODEL);
                        remoteTextUnloadedForEmbed = true;
                      }
                      const embRes = await backgroundDatabaseTask('gpu embeddings', () => warmGpuEmbeddingsStep(32));
                      progress += embRes.embedded;
                    } else if (textClear && afterText.embeddings === 0 && afterText.posters > 0 && process.env.RECOMMENDER_VISION_MODEL) {
                      // Phase 3: Vision poster picker (unload embed or text model first!)
                      if (!remoteUnloadedForVision) {
                        if (!remoteTextUnloadedForEmbed) {
                          await unloadRemoteLlmModel(process.env.RECOMMENDER_LLM_MODEL);
                          remoteTextUnloadedForEmbed = true;
                        }
                        if (process.env.RECOMMENDER_EMBED_MODEL) {
                          await unloadRemoteLlmModel(process.env.RECOMMENDER_EMBED_MODEL);
                        }
                        remoteUnloadedForVision = true;
                      }
                      const posterRes = await backgroundDatabaseTask('ai poster styles', () => warmPosterStylesStep(6));
                      progress += posterRes.tagged;
                    }
                  }
                  if (progress > 0) {
                    remoteDrainRanWork = true;
                  }
                  if (!isRemoteLlmAvailable()) {
                    resetRemoteDrain();
                  } else {
                    const after = await backgroundDatabaseTask('ai pending count', () => countPendingAiWork());
                    if (after.total === 0) {
                      if (remoteDrainRanWork) await markAiDrainCompleted({ onlyLoaded: true });
                      resetRemoteDrain();
                    } else if (progress === 0) {
                      remoteStallRounds++;
                      if (remoteStallRounds >= 2) {
                        if (remoteDrainRanWork) await markAiDrainCompleted({ onlyLoaded: true });
                        resetRemoteDrain();
                      }
                    } else {
                      remoteStallRounds = 0;
                      warmed += progress;
                    }
                  }
                }
              }
            }
          }
          wasInBackfillWindow = inBackfillWindow;
        } else {
          const llmReady = Boolean(llmUrl) && checkHostHeadroom('llm').allowed;
          if (!stopping && warmed === 0 && llmReady && process.env.RECOMMENDER_LLM_SKIP_VIBE_WARMUP !== '1') {
            const llmRes = await backgroundDatabaseTask('llm vibes', () => warmLlmVibeStep(2));
            warmed = llmRes.tagged;
          }
          if (!stopping && llmReady && Date.now() - lastAiAux > 30 * 60_000) {
            lastAiAux = Date.now();
            await backgroundDatabaseTask('ai music vibes', () => warmMusicVibesStep(3));
            await backgroundDatabaseTask('ai book vibes', () => warmBookVibesStep(3));
            await backgroundDatabaseTask('ai youtube summaries', () => warmYouTubeSummariesStep(2));
            await backgroundDatabaseTask('ai download explanations', () => warmDownloadExplanationsStep(2));
            if (process.env.RECOMMENDER_VISION_MODEL) {
              await backgroundDatabaseTask('ai poster styles', () => warmPosterStylesStep(3));
            }
            await backgroundDatabaseTask('ai profile critic', () => runAiProfileUltimatePass(false));
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, warmed > 0 ? 1500 : 1000));
      continue;
    }
    const started=performance.now();
    const heartbeat = setInterval(() => { try { renewFeedBuild(job.id, job.lease); workerHeartbeat(); } catch { /* The lease will expire if storage remains unavailable. */ } }, 30000);
    try {
      const url = new URL('http://localhost/api/home');
      url.searchParams.set('userId', job.profile);
      const response = await backgroundDatabaseTask('home feed', () => buildHome(new HttpRequest(url, {headers:JSON.parse(job.headers)})));
      if (!response.ok) throw new Error('Feed unavailable');
      const feed=await response.json();
      await backgroundDatabaseTask('feed publication', () => finishFeedBuild(job.id, job.lease, feed));
      observeRecommendation('feed-build','success',performance.now()-started);
      workerHeartbeat();
      warmFeedArtwork(feed);
    } catch { observeRecommendation('feed-build','failed',performance.now()-started);finishFeedBuild(job.id, job.lease); console.error('Recommendation build will retry'); } finally { clearInterval(heartbeat); }
  } catch (error) {
    // Release any transaction left open by failed initialization or publication
    // before yielding; otherwise the API can be locked out indefinitely.
    closeStateDatabases();
    log.error('Recommendation worker unavailable; retrying', error);
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}
closeStateDatabases();
await stopArtworkWarmup();
closeStateDatabases();
