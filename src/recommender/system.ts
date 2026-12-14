import {isKidsProfile} from './registry';
import {cachedCatalogCertification,catalogCertification} from '@/lib/parental-ratings';
import type {MediaItem} from '@/types';
import {contentKey,historyProfileId,recommendationSignals} from '@/lib/recommendation-signals';
import {metadataSimilarity} from '@/lib/recommendation-fusion';
import {evidenceBoost,evidenceFor} from '@/lib/recommendation-enrichment';
import {standaloneRecommender} from './engine';
import {exposure,observationDatabase} from './observations';

/** One system-wide boundary. Providers supply candidates; policy and learning remain profile-scoped. */
export const systemRecommender={
  ...standaloneRecommender,
  scoreRows:standaloneRecommender.indexAndScoreFeed,
  async related(profile:string,items:MediaItem[],seed:MediaItem|null):Promise<MediaItem[]>{
    const pid=historyProfileId(profile),signals=recommendationSignals(pid);
    if(isKidsProfile(pid)){
      const candidates=items.filter(item=>item.tmdbId&&item.source!=='native').slice(0,24);
      for(let offset=0;offset<candidates.length;offset+=4)await Promise.all(candidates.slice(offset,offset+4).map(item=>{
        const type=item.type==='Movie'?'movie':'tv';
        return cachedCatalogCertification(item.tmdbId!,type)?Promise.resolve():catalogCertification(item.tmdbId!,type);
      }));
    }
    const scores=new Map(items.map((item,index)=>[contentKey(item),1/(index+1)]));
    const support=new Map(items.map(item=>[contentKey(item),metadataSimilarity(item,seed?[seed]:[])+evidenceBoost(evidenceFor(contentKey(item)),item,signals)]));
    return standaloneRecommender.indexAndScoreFeed(pid,[{id:`related-${seed?.id||'catalog'}`,title:'Related titles',items}],{
      signals,fusionScores:scores,metadataSupport:support,evaluateLocal:false,
      fusionSources:new Map(items.map(item=>[contentKey(item),[item.source==='native'?'library':'tmdb_recommendations']])),
    })[0]?.items||[];
  },
  /** Automated policy choices are diagnostics, NEVER positive user-training labels. */
  recordPolicyCandidate(profile:string,item:MediaItem,baseline:number):void{
    const pid=historyProfileId(profile),snap=item.recommendation?exposure(pid,contentKey(item),item.recommendation):undefined;
    const db=observationDatabase();
    db.exec(`CREATE TABLE IF NOT EXISTS recommender_policy_shadow (
      profile_id TEXT NOT NULL,content_key TEXT NOT NULL,recommendation_id TEXT NOT NULL,
      baseline_score REAL NOT NULL,model_prob REAL,observed_at INTEGER NOT NULL,PRIMARY KEY(profile_id,content_key))`);
    db.prepare(`INSERT INTO recommender_policy_shadow VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id,content_key)
      DO UPDATE SET recommendation_id=excluded.recommendation_id,baseline_score=excluded.baseline_score,model_prob=excluded.model_prob,observed_at=excluded.observed_at`)
      .run(pid,contentKey(item),item.recommendation?.id||'',baseline,snap?.v2_prob??null,Date.now());
    db.prepare('DELETE FROM recommender_policy_shadow WHERE rowid IN (SELECT rowid FROM recommender_policy_shadow ORDER BY observed_at DESC LIMIT -1 OFFSET 10000)').run();
  },
};
