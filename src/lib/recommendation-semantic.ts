import {createHash} from 'node:crypto';
import {stateDatabase} from '@/state/database';
import type {MediaItem} from '@/types';
import {contentKey,type RecommendationSignals} from './recommendation-signals';
import {loadSemanticModel,type TextEncoder} from './semantic-model';
import {observeRecommendation} from './recommendation-observability';
export const cosine=(a:number[],b:number[])=>a.length===b.length?a.reduce((sum,v,i)=>sum+v*b[i],0):0;
const normalize=(v:number[])=>{const n=Math.sqrt(v.reduce((sum,x)=>sum+x*x,0));return v.map(x=>x/Math.max(n,1e-12));};
export function tasteGroups(vectors:number[][],weights:number[]=[],limit=4):number[][] {
  if(!vectors.length)return [];
  const centers=[vectors[0]];
  while(centers.length<Math.min(limit,vectors.length)){
    const next=vectors.map(v=>({v,d:Math.min(...centers.map(c=>1-cosine(v,c)))})).sort((a,b)=>b.d-a.d)[0];
    if(next.d<0.05)break;centers.push(next.v);
  }
  for(let iteration=0;iteration<4;iteration++){
    const sums=centers.map(c=>c.map(()=>0)),counts=centers.map(()=>0);
    vectors.forEach((v,index)=>{let best=0;for(let i=1;i<centers.length;i++)if(cosine(v,centers[i])>cosine(v,centers[best]))best=i;
      const w=weights[index]??1;counts[best]+=w;v.forEach((value,axis)=>sums[best][axis]+=value*w);});
    centers.forEach((_,i)=>{if(counts[i])centers[i]=normalize(sums[i]);});
  }
  return centers;
}
const ready=new WeakSet<ReturnType<typeof stateDatabase>>();
function database(){const db=stateDatabase();if(!ready.has(db)){db.exec(`CREATE TABLE IF NOT EXISTS recommendation_embeddings (
 content_key TEXT NOT NULL,model TEXT NOT NULL,text_hash TEXT NOT NULL,vector TEXT NOT NULL,expires INTEGER NOT NULL,
 PRIMARY KEY(content_key,model));
 CREATE TABLE IF NOT EXISTS recommendation_semantic_shadow (profile TEXT PRIMARY KEY,model TEXT NOT NULL,observed INTEGER NOT NULL,candidates INTEGER NOT NULL,scored INTEGER NOT NULL);`);ready.add(db);}return db;}
export const semanticText=(item:MediaItem)=>{
  if(!(item.overview?.trim().length>=40))return '';
  const parts=[`${item.overview}\nGenres: ${item.genres.join(', ')}. Themes: ${(item.keywords||[]).join(', ')}.`];
  if(item.director?.trim())parts.push(`Director: ${item.director.trim()}.`);
  const topCast=(item.cast||[]).slice(0,3).map(c=>c?.name?.trim()).filter(Boolean);
  if(topCast.length)parts.push(`Cast: ${topCast.join(', ')}.`);
  if(item.year&&item.year>=1880&&item.year<=2100)parts.push(`Era: ${Math.floor(item.year/10)*10}s.`);
  if(item.originalLanguage?.trim())parts.push(`Language: ${item.originalLanguage.trim()}.`);
  return parts.join('\n').slice(0,4000);
};
const EMBEDDING_TTL_MS = 30 * 86400000;
const MAX_EMBEDDING_ROWS = 40000;
const idleUnloadMs = () => {
  const n = Number(process.env.SEMANTIC_IDLE_UNLOAD_MS || 120_000);
  return Number.isFinite(n) && n >= 1000 ? n : 120_000;
};
let lastUsedAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
function touchSemanticModel(){
  lastUsedAt = Date.now();
  if(idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(()=>{ void releaseIdleSemanticModel(false); }, idleUnloadMs());
  if(typeof idleTimer.unref === 'function') idleTimer.unref();
}
export async function releaseIdleSemanticModel(force = false): Promise<boolean> {
  if(!loaded) return false;
  if(!force && Date.now() - lastUsedAt < idleUnloadMs()) return false;
  const current = loaded;
  loaded = undefined;
  if(idleTimer){ clearTimeout(idleTimer); idleTimer = undefined; }
  await current.then(e => e.close()).catch(()=>{});
  return true;
}
export async function embedding(item:MediaItem,encoder:TextEncoder,allowCompute=true):Promise<number[]|null>{
  const text=semanticText(item);if(!text)return null;
  const hash=createHash('sha256').update(text).digest('hex'),key=contentKey(item),db=database();
  const row=db.prepare('SELECT vector FROM recommendation_embeddings WHERE content_key=? AND model=? AND text_hash=? AND expires>?').get(key,encoder.version,hash,Date.now()) as {vector:string}|undefined;
  if(row)return JSON.parse(row.vector);
  if(!allowCompute)return null;
  const encodeStart=performance.now();
  const vector=await encoder.encode(text);
  observeRecommendation('minilm:encode','computed',performance.now()-encodeStart);
  if(vector.length!==384 || vector.some(v=>!Number.isFinite(v)))throw Error('Invalid embedding');
  db.prepare('INSERT INTO recommendation_embeddings VALUES(?,?,?,?,?) ON CONFLICT(content_key,model) DO UPDATE SET text_hash=excluded.text_hash,vector=excluded.vector,expires=excluded.expires').run(key,encoder.version,hash,JSON.stringify(vector),Date.now()+EMBEDDING_TTL_MS);
  db.prepare('DELETE FROM recommendation_embeddings WHERE rowid IN (SELECT rowid FROM recommendation_embeddings ORDER BY expires DESC LIMIT -1 OFFSET ?)').run(MAX_EMBEDDING_ROWS);
  return vector;
}
let loaded:Promise<TextEncoder>|undefined;
const catchupQueue:MediaItem[]=[];
const catchupKeys=new Set<string>();
const lastSnapshot=new Map<string,{items:MediaItem[];seeds:MediaItem[]}>();
const lastShadowScores=new Map<string,Map<string,number>>();
/** Read-only MiniLM similarity scores (0..1) from the latest build for shadow evaluation/online ranking. */
export function semanticShadowScores(profile:string):Map<string,number>{return lastShadowScores.get(profile)||new Map();}
function queueCatchup(items:MediaItem[]){
  for(const item of items){
    if(catchupQueue.length>=2000)break;
    if(!semanticText(item))continue;
    const key=contentKey(item);
    if(!catchupKeys.has(key)){catchupKeys.add(key);catchupQueue.push(item);}
  }
}
export function clearSemanticCatchup(){catchupQueue.length=0;catchupKeys.clear();lastSnapshot.clear();}
export async function warmSemanticStep(limit=8,encoderOverride?:TextEncoder):Promise<number>{
  const directory=process.env.SEMANTIC_MODEL_DIR;
  if(!encoderOverride && (!directory || process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND!=='1'))return 0;
  if(!catchupQueue.length)return 0;
  try {
    const encoder=encoderOverride || await (loaded ||= loadSemanticModel(directory!));
    if(!encoderOverride) touchSemanticModel();
    let computed=0;
    while(catchupQueue.length && computed<limit){
      const item=catchupQueue.shift()!;
      catchupKeys.delete(contentKey(item));
      const existing=await embedding(item,encoder,false);
      if(existing)continue;
      if(await embedding(item,encoder,true))computed++;
    }
    if(!encoderOverride && computed>0) touchSemanticModel();
    if(computed>0){
      const db=database();
      const cached=new Map((db.prepare('SELECT content_key,text_hash FROM recommendation_embeddings WHERE model=? AND expires>?').all(encoder.version,Date.now()) as Array<{content_key:string;text_hash:string}>).map(r=>[r.content_key,r.text_hash]));
      const hasCached=(item:MediaItem)=>{const t=semanticText(item);if(!t)return false;return cached.get(contentKey(item))===createHash('sha256').update(t).digest('hex');};
      for(const [profile,snap] of lastSnapshot.entries()){
        const hasSeeds=snap.seeds.some(hasCached);
        const scored=hasSeeds?snap.items.filter(hasCached).length:0;
        db.prepare('INSERT OR REPLACE INTO recommendation_semantic_shadow VALUES(?,?,?,?,?)').run(profile,encoder.version,Date.now(),snap.items.length,scored);
      }
    }
    return computed;
  } catch {if(!encoderOverride && loaded)await loaded.then(e=>e.close()).catch(()=>{});if(!encoderOverride)loaded=undefined;return 0;}
}
export async function semanticSupport(items:MediaItem[],signals:RecommendationSignals,profile:string):Promise<Map<string,number>>{
  // Failed/disabled builds must not reuse another build's shadow scores in training or replay.
  lastShadowScores.set(profile,new Map());
  const directory=process.env.SEMANTIC_MODEL_DIR;
  if(!directory || process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND!=='1')return new Map();
  const started=performance.now();
  try {
    loaded ||= loadSemanticModel(directory);
    const encoder=await loaded;
    touchSemanticModel();
    const seeds=signals.recentItems.filter(item=>!signals.blocked.has(contentKey(item)) && semanticText(item));
    const vectors:number[][]=[],weights:number[]=[];let computed=0;
    const missingSeeds:MediaItem[]=[];
    for(const [index,item] of seeds.entries()){
      let vector=await embedding(item,encoder,false);
      if(!vector && computed<16){vector=await embedding(item,encoder);computed++;}
      else if(!vector)missingSeeds.push(item);
      if(vector){vectors.push(vector);weights.push(1/(1+index/20));}
    }
    const groups=tasteGroups(vectors,weights),support=new Map<string,number>();computed=0;
    const missingCandidates:MediaItem[]=[];
    if(groups.length)for(const item of items){
      let vector=await embedding(item,encoder,false);
      if(!vector && semanticText(item) && computed<16){vector=await embedding(item,encoder);computed++;}
      else if(!vector && semanticText(item))missingCandidates.push(item);
      if(vector)support.set(contentKey(item),Math.max(0,Math.min(0.5,(Math.max(...groups.map(group=>cosine(vector!,group)))-0.35)*0.8)));
    }
    lastSnapshot.set(profile,{items:[...items],seeds:[...seeds]});
    lastShadowScores.set(profile,new Map([...support.entries()].map(([k,v])=>[k,Math.min(1,v*2)])));
    queueCatchup([...missingSeeds,...missingCandidates]);
    database().prepare('INSERT OR REPLACE INTO recommendation_semantic_shadow VALUES(?,?,?,?,?)').run(profile,encoder.version,Date.now(),items.length,support.size);
    database().prepare('DELETE FROM recommendation_embeddings WHERE expires<=?').run(Date.now());
    // Promotion requires a matching model version in an explicit local evaluation artifact.
    if(process.env.SEMANTIC_MODE!=='active'){observeRecommendation('minilm','shadow',performance.now()-started);return new Map();}
    const {readFile}=await import('node:fs/promises');
    const report=JSON.parse(await readFile(process.env.SEMANTIC_APPROVAL_FILE||'', 'utf8'));
    if(report.model!==encoder.version || report.passed!==true || report.scope!=='end-to-end-ranking' || !Number.isFinite(report.semanticRecall) || !Number.isFinite(report.baselineRecall) || !(report.semanticRecall>report.baselineRecall) || report.semanticRecall>1 || report.baselineRecall<0 || report.holdoutTitles<20){observeRecommendation('minilm','shadow',performance.now()-started);return new Map();}
    observeRecommendation('minilm','active',performance.now()-started);
    return support;
  } catch {observeRecommendation('minilm','failed',performance.now()-started);if(loaded)await loaded.then(encoder=>encoder.close()).catch(()=>{});loaded=undefined;return new Map();}
}
