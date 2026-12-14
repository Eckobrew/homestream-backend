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
    if (Date.now()-lastCleanup > 60000) { pruneProviderCache(); await pruneArtworkCache(); processPendingOnlineNegatives(); standaloneRecommender.processPendingNegatives(); lastCleanup=Date.now(); }
    if (!stopping && Date.now()-lastAutoRequest > 15 * 60000) {
      lastAutoRequest = Date.now();
      await runAutoRequestCycle().catch(() => {});
    }
    if(Date.now()-lastHeartbeat>15000){workerHeartbeat();lastHeartbeat=Date.now();}
    if(Date.now()-lastTrainingSchedule>10*60000){standaloneRecommender.scheduleProfileTraining();lastTrainingSchedule=Date.now();}
    const job = claimFeedBuild();
    if (!job) {
      if (Date.now() - lastRankingEvaluation > 60000) {
        lastRankingEvaluation = Date.now();
        try { refreshRankingReport(); } catch { observeRecommendation('ranking-evaluation', 'failed', 0); }
      }
      standaloneRecommender.processObservations(25);
      if (standaloneRecommender.processTrainingJob()) continue;
      let warmed = !stopping ? await warmSemanticStep(8) : 0;
      if (!stopping && warmed === 0) warmed = await warmEnrichmentStep(3);
      await new Promise(resolve => setTimeout(resolve, warmed > 0 ? 1500 : 1000));
      continue;
    }
    const started=performance.now();
    const heartbeat = setInterval(() => { try { renewFeedBuild(job.id, job.lease); workerHeartbeat(); } catch { /* The lease will expire if storage remains unavailable. */ } }, 30000);
    try {
      const url = new URL('http://localhost/api/home');
      url.searchParams.set('userId', job.profile);
      const response = await buildHome(new HttpRequest(url, {headers:JSON.parse(job.headers)}));
      if (!response.ok) throw new Error('Feed unavailable');
      const feed=await response.json();
      finishFeedBuild(job.id, job.lease, feed);
      observeRecommendation('feed-build','success',performance.now()-started);
      workerHeartbeat();
      warmFeedArtwork(feed);
    } catch { observeRecommendation('feed-build','failed',performance.now()-started);finishFeedBuild(job.id, job.lease); console.error('Recommendation build will retry'); } finally { clearInterval(heartbeat); }
  } catch { console.error('Recommendation worker unavailable; retrying'); await new Promise(resolve => setTimeout(resolve, 3000)); }
}
await stopArtworkWarmup();
closeStateDatabases();
