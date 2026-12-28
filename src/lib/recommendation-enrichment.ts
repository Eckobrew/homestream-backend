import {stateDatabase} from '@/state/database';
import type {MediaItem} from '@/types';
import {contentKey,type RecommendationSignals} from './recommendation-signals';
import {providerBudget,providerJson,providerRetainUntil,type Provider} from './provider-cache';
import {getServerConfig} from './config';
import type {TmdbClient} from './tmdb';
export interface TitleEvidence {
  retainUntil?:number; rating?:number; votes?:number; revenue?:number; budget?:number; year?:number; awards?:number;
  wikidataId?:string; imdbId?:string; critics?:Array<{source:string;score:number;votes?:number}>;
}
const ready=new WeakSet<ReturnType<typeof stateDatabase>>();
function database(){const db=stateDatabase();if(!ready.has(db)){db.exec(`CREATE TABLE IF NOT EXISTS recommendation_evidence (
 content_key TEXT NOT NULL,source TEXT NOT NULL,observed INTEGER NOT NULL,expires INTEGER NOT NULL,value TEXT NOT NULL,
 PRIMARY KEY(content_key,source));`);ready.add(db);}return db;}
const SEVEN_DAYS = 7 * 86400000;
export function saveEvidence(key:string,source:string,value:TitleEvidence,ttl=86400000){const now=Date.now();ttl=Math.min(ttl,value.retainUntil===undefined?ttl:value.retainUntil-now);if(ttl<=0)return;database().prepare(`INSERT INTO recommendation_evidence VALUES(?,?,?,?,?) ON CONFLICT(content_key,source) DO UPDATE SET observed=excluded.observed,expires=excluded.expires,value=excluded.value`).run(key,source,now,now+Math.min(ttl,SEVEN_DAYS),JSON.stringify(value));}
export function evidenceFor(key:string):TitleEvidence[]{return (database().prepare('SELECT value FROM recommendation_evidence WHERE content_key=? AND expires>?').all(key,Date.now()) as {value:string}[]).map(row=>JSON.parse(row.value));}
export function evidenceForKeys(keys:string[]):Map<string,TitleEvidence[]>{
  const result=new Map<string,TitleEvidence[]>();
  const unique=[...new Set(keys.filter(Boolean))];
  if(!unique.length)return result;
  const db=database(),now=Date.now();
  for(let offset=0;offset<unique.length;offset+=200){
    const chunk=unique.slice(offset,offset+200);
    const rows=db.prepare(`SELECT content_key,value FROM recommendation_evidence WHERE content_key IN (${chunk.map(()=>'?').join(',')}) AND expires>?`).all(...chunk,now) as Array<{content_key:string;value:string}>;
    for(const row of rows){
      const list=result.get(row.content_key)||[];
      list.push(JSON.parse(row.value) as TitleEvidence);
      result.set(row.content_key,list);
    }
  }
  return result;
}
function valid(value:unknown,max:number){return typeof value==='number'&&Number.isFinite(value)&&value>0&&value<=max?value:undefined;}
/** Critics are deduplicated by underlying source, regardless of aggregator. Missing signals are neutral. */
export function evidenceBoost(evidence:TitleEvidence[],item:MediaItem,signals?:RecommendationSignals,commercialPeers:TitleEvidence[]=[]):number {
  let audience=0,commercial=0,awards=0;const critics=new Map<string,number>();
  for(const entry of evidence){
    if(valid(entry.rating,10)&&valid(entry.votes,1e9))audience=Math.max(audience,Math.max(0,entry.rating!-6)/4*Math.min(1,entry.votes!/500));
    // Compare reported grosses within nearby release years, never against TV or a different provider/currency.
    if(item.type==='Movie' && valid(entry.revenue,1e11) && entry.year){
      const peers=commercialPeers.filter(peer=>valid(peer.revenue,1e11)&&peer.year&&Math.abs(peer.year-entry.year!)<=3);
      if(peers.length>=8)commercial=Math.max(commercial,0.2*peers.filter(peer=>peer.revenue!<=entry.revenue!).length/peers.length);
    }
    if(valid(entry.awards,10000))awards=Math.max(awards,Math.min(0.2,entry.awards!*0.025));
    for(const critic of entry.critics||[]){if(valid(critic.score,100))critics.set(critic.source,Math.max(critics.get(critic.source)||0,Math.max(0,critic.score-60)/40*0.4*(critic.votes===undefined?0.25:Math.min(1,Math.max(0,critic.votes)/50))));}
  }
  const regional=signals?.recentItems.some(seed=>seed.originCountries?.some(country=>item.originCountries?.includes(country)))?0.15:0;
  return Math.min(1.5,audience*0.5+commercial+awards+regional+(critics.size?[...critics.values()].reduce((a,b)=>a+b,0)/critics.size:0));
}
export function parseMdbEvidence(raw:unknown,tmdbId:number,type:'Movie'|'Series'):TitleEvidence|null {
  if(!raw||typeof raw!=='object')return null;
  const data=raw as {ids?:{tmdb?:number};type?:string;ratings?:Array<{source?:string;score?:number;votes?:number}>};
  if(Number(data.ids?.tmdb)!==tmdbId || data.type!==(type==='Movie'?'movie':'show'))return null;
  const critics=(Array.isArray(data.ratings)?data.ratings:[]).filter(row=>['tomatoes','metacritic'].includes(row.source||'')&&valid(row.score,100))
    .map(row=>({source:row.source!,score:row.score!,votes:valid(row.votes,1e9)}));
  return {critics,retainUntil:providerRetainUntil(raw)};
}
function hasBackgroundBudget(provider:Provider,credential:string){
  if(!credential)return false;
  const b=providerBudget(provider,credential);
  return b.remaining>b.interactiveReserve;
}
function tmdbCredential(){return (getServerConfig().tmdbApiKey||process.env.TMDB_API_KEY||'').trim();}
async function enrichOne(item:MediaItem,tmdb:TmdbClient,deadline:number):Promise<boolean>{
  if(!item.tmdbId)return false;
  const key=contentKey(item),type=item.type==='Movie'?'movie':'tv';
  const record=database().prepare('SELECT source,value FROM recommendation_evidence WHERE content_key=? AND expires>?').all(key,Date.now()) as {source:string;value:string}[];
  const sources=new Set(record.map(row=>row.source));
  const stored=record.find(row=>row.source==='tmdb');
  const tmdbKey=tmdbCredential();
  const canTmdb=tmdb.isConfigured()&&(!tmdbKey||hasBackgroundBudget('tmdb',tmdbKey));
  const canWiki=process.env.WIKIDATA_ENRICHMENT!=='0'&&hasBackgroundBudget('wikidata','public');
  const mdbKey=process.env.MDBLIST_API_KEY?.trim()||'';
  const canMdb=Boolean(mdbKey)&&hasBackgroundBudget('mdblist',mdbKey);
  const needTmdb=!sources.has('tmdb')&&canTmdb;
  const storedWikiId=stored?JSON.parse(stored.value).wikidataId:undefined;
  const needWiki=!sources.has('wikidata')&&Boolean(storedWikiId&&/^Q\d+$/.test(storedWikiId))&&canWiki;
  const needMdb=!sources.has('mdblist')&&canMdb;
  if(!needTmdb && !needWiki && !needMdb)return false;
  let didWork=false;
  let evidence:TitleEvidence|null=stored?JSON.parse(stored.value) as TitleEvidence:null;
  if(needTmdb){
    didWork=true;
    evidence=await tmdb.getRecommendationEvidence(item.tmdbId,type).catch(()=>null);
    if(evidence)saveEvidence(key,'tmdb',evidence);
  }
  if(!sources.has('wikidata') && evidence?.wikidataId && /^Q\d+$/.test(evidence.wikidataId) && canWiki && Date.now()<deadline){
    didWork=true;
    const id=evidence.wikidataId;
    const raw=await providerJson<{claims?:{P166?:unknown[]}}>({provider:'wikidata',credential:'public',resource:`P166:${id}`,ttlMs:SEVEN_DAYS,timeoutMs:3000,priority:'background',cachePolicy:'application',fetch:()=>fetch(`https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=${id}&property=P166&format=json`,{headers:{'User-Agent':'HomeStream/1.0 (https://github.com/Eckobrew/homestream-backend; private household enrichment)'},signal:AbortSignal.timeout(3000)})});
    const awards=Array.isArray(raw?.claims?.P166)?raw.claims.P166.length:0;
    if(raw && typeof raw.claims==='object')saveEvidence(key,'wikidata',{awards,retainUntil:providerRetainUntil(raw)},SEVEN_DAYS);else saveEvidence(key,'wikidata',{},900000);
  }
  if(needMdb && Date.now()<deadline){
    didWork=true;
    const kind=item.type==='Movie'?'movie':'show';
    const raw=await providerJson({provider:'mdblist',credential:mdbKey,resource:`${kind}:${item.tmdbId}`,ttlMs:SEVEN_DAYS,timeoutMs:3000,priority:'background',cachePolicy:'application',fetch:()=>fetch(`https://api.mdblist.com/tmdb/${kind}/${item.tmdbId}?apikey=${encodeURIComponent(mdbKey)}`,{signal:AbortSignal.timeout(3000)})});
    const extra=parseMdbEvidence(raw,item.tmdbId,item.type==='Movie'?'Movie':'Series');if(extra)saveEvidence(key,'mdblist',extra,SEVEN_DAYS);else saveEvidence(key,'mdblist',{},900000);
  }
  return didWork;
}
const enrichmentPool:MediaItem[]=[];
const enrichmentQueue:MediaItem[]=[];
const enrichmentKeys=new Set<string>();
let enrichmentTmdb:TmdbClient|undefined;
let enrichmentDay='';
function queueEnrichment(items:MediaItem[],tmdb:TmdbClient){
  enrichmentTmdb=tmdb;
  enrichmentDay=new Date().toISOString().slice(0,10);
  enrichmentPool.length=0;
  const seenPool=new Set<string>();
  for(const item of items){
    if(!item.tmdbId || enrichmentPool.length>=2000)continue;
    const key=contentKey(item);
    if(seenPool.has(key))continue;
    seenPool.add(key);
    enrichmentPool.push(item);
    if(!enrichmentKeys.has(key)){enrichmentKeys.add(key);enrichmentQueue.push(item);}
  }
}
export function clearEnrichmentCatchup(){enrichmentPool.length=0;enrichmentQueue.length=0;enrichmentKeys.clear();enrichmentTmdb=undefined;enrichmentDay='';}
/** Gentle idle enrichment within each provider's free daily background budget; automatically resumes after UTC day rollover. */
export async function warmEnrichmentStep(limit=3):Promise<number>{
  if(process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND!=='1' || !enrichmentTmdb)return 0;
  const today=new Date().toISOString().slice(0,10);
  if(enrichmentDay && today!==enrichmentDay && enrichmentPool.length){
    enrichmentDay=today;
    for(const item of enrichmentPool){
      const key=contentKey(item);
      if(!enrichmentKeys.has(key)){enrichmentKeys.add(key);enrichmentQueue.push(item);}
    }
  }
  if(!enrichmentQueue.length)return 0;
  const tmdbKey=tmdbCredential();
  const anyBudget=(enrichmentTmdb.isConfigured()&&(!tmdbKey||hasBackgroundBudget('tmdb',tmdbKey)))
    || (process.env.WIKIDATA_ENRICHMENT!=='0'&&hasBackgroundBudget('wikidata','public'))
    || Boolean(process.env.MDBLIST_API_KEY?.trim()&&hasBackgroundBudget('mdblist',process.env.MDBLIST_API_KEY.trim()));
  if(!anyBudget)return 0;
  const deadline=Date.now()+8000;
  let enriched=0,inspected=0;
  while(enrichmentQueue.length && enriched<limit && inspected<64 && Date.now()<deadline){
    inspected++;
    const item=enrichmentQueue.shift()!;
    enrichmentKeys.delete(contentKey(item));
    if(await enrichOne(item,enrichmentTmdb,deadline))enriched++;
  }
  return enriched;
}
/** Bounded worker-only enrichment. Never attach evidence to MediaItem/client responses. */
export async function enrichCandidates(items:MediaItem[],tmdb:TmdbClient,signals:RecommendationSignals):Promise<Map<string,number>> {
  if(process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND==='1'){
    const deadline=Date.now()+6000;
    let work=0;
    for(const item of items){
      if(Date.now()>deadline || work>=16)break;
      if(await enrichOne(item,tmdb,deadline))work++;
    }
    queueEnrichment(items,tmdb);
  }
  database().prepare('DELETE FROM recommendation_evidence WHERE expires<=?').run(Date.now());
  const peers=(database().prepare("SELECT value FROM recommendation_evidence WHERE source='tmdb' AND expires>?").all(Date.now()) as {value:string}[]).map(row=>JSON.parse(row.value) as TitleEvidence);
  return new Map(items.map(item=>[contentKey(item),evidenceBoost(evidenceFor(contentKey(item)),item,signals,peers)]));
}
