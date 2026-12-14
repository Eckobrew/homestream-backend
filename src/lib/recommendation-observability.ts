import {stateDatabase,readState} from '@/state/database';
import {readFile} from 'node:fs/promises';
import {getServerConfig} from './config';
import {providerBudget,type Provider} from './provider-cache';
import {onlineRankerDiagnostics} from './recommendation-online-ranker';
import {standaloneRecommender} from '@/recommender/engine';
import {rankingReportStatus} from '@/recommender/ranking-evaluation-store';
const ready=new WeakSet<ReturnType<typeof stateDatabase>>();
function database(){const db=stateDatabase();if(!ready.has(db)){db.exec(`CREATE TABLE IF NOT EXISTS recommendation_runtime_metrics (
 day TEXT NOT NULL,kind TEXT NOT NULL,outcome TEXT NOT NULL,n INTEGER NOT NULL,total_ms REAL NOT NULL,max_ms REAL NOT NULL,first_at INTEGER NOT NULL,last_at INTEGER NOT NULL,
 PRIMARY KEY(day,kind,outcome));
 CREATE TABLE IF NOT EXISTS recommendation_worker_health (id TEXT PRIMARY KEY,updated INTEGER NOT NULL,rss_bytes INTEGER NOT NULL,cpu_ms REAL NOT NULL);`);ready.add(db);}return db;}
/** Observability must never interrupt browsing or change recommendation rankings. */
export function observeRecommendation(kind:string,outcome:string,ms:number){try{const now=Date.now();database().prepare(`INSERT INTO recommendation_runtime_metrics VALUES(?,?,?,1,?,?,?,?)
 ON CONFLICT(day,kind,outcome) DO UPDATE SET n=n+1,total_ms=total_ms+excluded.total_ms,max_ms=MAX(max_ms,excluded.max_ms),last_at=excluded.last_at`)
 .run(new Date(now).toISOString().slice(0,10),kind,outcome,Math.max(0,ms),Math.max(0,ms),now,now);
 database().prepare('DELETE FROM recommendation_runtime_metrics WHERE day<?').run(new Date(now-30*86400000).toISOString().slice(0,10));}catch{}}
export function workerHeartbeat(){try{const cpu=process.cpuUsage();database().prepare('INSERT OR REPLACE INTO recommendation_worker_health VALUES(?,?,?,?)').run('worker',Date.now(),process.memoryUsage().rss,(cpu.user+cpu.system)/1000);}catch{}}
export async function recommendationDiagnostics(){
 const db=database(),now=Date.now();
 const exists=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
 const scalar=(sql:string)=>Number((db.prepare(sql).get() as {n:number}|undefined)?.n||0);
 const profiles=readState<Array<{id:string;historyUserId?:string;name:string}>>('profiles',[]);
 const shadow=exists('recommendation_semantic_shadow')?(db.prepare('SELECT profile,model,observed,candidates,scored FROM recommendation_semantic_shadow ORDER BY observed DESC').all() as Array<{profile:string;model:string;observed:number;candidates:number;scored:number}>).map(row=>({profile:profiles.find(p=>p.id===row.profile||p.historyUserId===row.profile)?.name||'Other profile',model:row.model,observed:row.observed,candidates:row.candidates,scored:row.scored})):[];
 type EvaluationReport={model:string;scope:string;holdoutTitles:number;trainingTitles:number;candidateTitles:number;recallAt:number;baselineRecall:number;semanticRecall:number;rssMb:number;totalMs:number};
 let evaluation:EvaluationReport|null=null;
 if(process.env.SEMANTIC_EVALUATION_REPORT){try{const raw=JSON.parse(await readFile(process.env.SEMANTIC_EVALUATION_REPORT,'utf8'));
  const fields=['holdoutTitles','trainingTitles','candidateTitles','recallAt','baselineRecall','semanticRecall','rssMb','totalMs'];
  if(fields.every(key=>typeof raw[key]==='number'&&Number.isFinite(raw[key])&&raw[key]>=0)&&raw.baselineRecall<=1&&raw.semanticRecall<=1)evaluation={model:String(raw.model),scope:String(raw.scope),...Object.fromEntries(fields.map(key=>[key,raw[key]]))} as EvaluationReport;
 }catch{}}
 const config=getServerConfig();
 const providerInputs:Array<[Provider,string,boolean]>=[['tmdb',(config.tmdbApiKey||process.env.TMDB_API_KEY||'').trim(),true],['trakt',(config.traktClientId||'').trim(),config.traktEnabled!==false],['mdblist',(process.env.MDBLIST_API_KEY||'').trim(),true],['wikidata','public',process.env.WIKIDATA_ENRICHMENT!=='0']];
 const providers=providerInputs.map(([provider,credential,enabled])=>({provider,enabled:enabled&&Boolean(credential),...providerBudget(provider,credential),cachedEntries:exists('provider_responses')?Number((db.prepare('SELECT COUNT(*) n FROM provider_responses WHERE provider=? AND expires>?').get(provider,now) as {n:number}).n):0}));
 const metrics=db.prepare('SELECT kind,outcome,SUM(n) samples,SUM(total_ms)/SUM(n) averageMs,MAX(max_ms) maximumMs,MIN(first_at) firstAt,MAX(last_at) lastAt FROM recommendation_runtime_metrics WHERE day>=? GROUP BY kind,outcome ORDER BY kind,outcome').all(new Date(now-7*86400000).toISOString().slice(0,10));
 const daily=db.prepare('SELECT day,kind,outcome,n samples,total_ms averageTotalMs FROM recommendation_runtime_metrics WHERE day>=? ORDER BY day,kind,outcome').all(new Date(now-7*86400000).toISOString().slice(0,10));
 const health=db.prepare("SELECT updated,rss_bytes rssBytes,cpu_ms cpuMs FROM recommendation_worker_health WHERE id='worker'").get() as {updated:number;rssBytes:number;cpuMs:number}|undefined;
 const jobs=exists('recommendation_jobs')?db.prepare('SELECT state,COUNT(*) count FROM recommendation_jobs WHERE created>? GROUP BY state').all(now-86400000):[];
 const cacheLimit=Number(process.env.ARTWORK_CACHE_MAX_BYTES||536870912);
 return {generatedAt:now,windowDays:7,miniLM:{mode:process.env.SEMANTIC_MODE==='active'?'active requested — approval gate applies':process.env.SEMANTIC_MODEL_DIR?'shadow':'not configured',latest:shadow,evaluation,
  cachedEmbeddings:exists('recommendation_embeddings')?scalar(`SELECT COUNT(*) n FROM recommendation_embeddings WHERE expires>${now}`):0},
  onlineRanker:onlineRankerDiagnostics(profiles),
  rankingEvaluation:{...rankingReportStatus(),profileNames:Object.fromEntries(profiles.flatMap(p=>[[p.id,p.name],...(p.historyUserId?[[p.historyUserId,p.name]]:[])]))},
  standaloneRecommender:standaloneRecommender.status(profiles),
  worker:health?{...health,status:now-health.updated<60000?'healthy':'heartbeat stale'}:{status:'not measured',updated:null,rssBytes:null,cpuMs:null},
  api:{rssBytes:process.memoryUsage().rss,uptimeSeconds:process.uptime()},providers,
  artwork:{entries:exists('artwork_cache')?scalar('SELECT COUNT(*) n FROM artwork_cache'):0,bytes:exists('artwork_cache')?scalar('SELECT SUM(bytes) n FROM artwork_cache'):0,limitBytes:Number.isFinite(cacheLimit)&&cacheLimit>=10485760?cacheLimit:536870912},
  jobs,metrics,daily,note:'Timings and cache-hit measurements start with this diagnostics deployment. Build timing excludes artwork warming. Source outcomes cover 30 days and overlap; the offline content test is not live ranking accuracy.'};
}
