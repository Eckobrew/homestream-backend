import {observeRecommendation,workerHeartbeat} from './lib/recommendation-observability';
import { warmFeedArtwork, pruneArtworkCache, stopArtworkWarmup } from './lib/artwork-cache';
import { runAutoRequestCycle } from './lib/auto-requests';
import { warmEnrichmentStep } from './lib/recommendation-enrichment';
import { processPendingOnlineNegatives } from './lib/recommendation-online-ranker';
import { standaloneRecommender } from './recommender/engine';
import { refreshRankingReport } from './recommender/ranking-evaluation-store';
import { warmSemanticStep } from './lib/recommendation-semantic';
import { claimFeedBuild, finishFeedBuild, renewFeedBuild } from './lib/recommendation-jobs';
import { buildHome } from './services/home/handler';
import { HttpRequest } from './http';
import { pruneProviderCache } from './lib/provider-cache';
import { closeStateDatabases } from './state/database';
import { backgroundDatabaseTask } from './lib/background-database';
import { log } from './log';
process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND = '1';
let lastTrainingSchedule=0;
let lastRankingEvaluation=0;
let lastHeartbeat=0;
let lastCleanup = 0;
let lastAutoRequest = 0;
let stopping = false;
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => { stopping = true; void stopArtworkWarmup(); });
while (!stopping) {
  try {
    if (Date.now()-lastCleanup > 60000) {
      await backgroundDatabaseTask('provider cleanup', pruneProviderCache);
      await backgroundDatabaseTask('artwork cleanup', pruneArtworkCache);
      await backgroundDatabaseTask('online negatives', () => processPendingOnlineNegatives(Date.now(), 1));
      await backgroundDatabaseTask('recommender negatives', () => standaloneRecommender.processPendingNegatives(Date.now(), 1));
      lastCleanup=Date.now();
    }
    if (!stopping && Date.now()-lastAutoRequest > 15 * 60000) {
      lastAutoRequest = Date.now();
      await backgroundDatabaseTask('auto requests', () => runAutoRequestCycle().catch(() => {}));
    }
    if(Date.now()-lastHeartbeat>15000){workerHeartbeat();lastHeartbeat=Date.now();}
    if(Date.now()-lastTrainingSchedule>10*60000){await backgroundDatabaseTask('training schedule', () => standaloneRecommender.scheduleProfileTraining());lastTrainingSchedule=Date.now();}
    const job = await backgroundDatabaseTask('feed claim', claimFeedBuild);
    if (!job) {
      if (Date.now() - lastRankingEvaluation > 60000) {
        lastRankingEvaluation = Date.now();
        await backgroundDatabaseTask('ranking evaluation', () => { try { refreshRankingReport(); } catch { observeRecommendation('ranking-evaluation', 'failed', 0); } });
      }
      await backgroundDatabaseTask('observations', () => standaloneRecommender.processObservations(1));
      if (await backgroundDatabaseTask('model training', () => standaloneRecommender.processTrainingJob())) continue;
      let warmed = !stopping ? await backgroundDatabaseTask('semantic warmup', () => warmSemanticStep(8)) : 0;
      if (!stopping && warmed === 0) warmed = await backgroundDatabaseTask('enrichment', () => warmEnrichmentStep(3));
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
