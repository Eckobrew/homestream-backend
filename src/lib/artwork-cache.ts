import { observeRecommendation } from './recommendation-observability';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdir,rename,unlink,readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {stateDatabase,dataDirectory} from '@/state/database';
import {fetch} from '@/upstream';
import type {HomeResponse} from '@/public-api';
const ready=new WeakSet<ReturnType<typeof stateDatabase>>();
const inflight=new Map<string,Promise<Response|null>>();
const directory=()=>join(dataDirectory(),'artwork');
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
function database(){const db=stateDatabase();if(!ready.has(db)){db.exec(`CREATE TABLE IF NOT EXISTS artwork_cache (
 key TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes INTEGER NOT NULL,expires INTEGER NOT NULL,accessed INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS artwork_cache_access ON artwork_cache(accessed);
 CREATE TABLE IF NOT EXISTS artwork_leases (key TEXT PRIMARY KEY,token TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS artwork_backoff (host TEXT PRIMARY KEY,until INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS artwork_failures (key TEXT PRIMARY KEY,until INTEGER NOT NULL);`);ready.add(db);}return db;}
export function artworkSource(raw:string):string|null{try{const u=new URL(raw);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&['image.tmdb.org','images.unsplash.com'].includes(u.hostname)?u.href:null;}catch{return null;}}
function response(body:Buffer,mime:string,seconds:number,cache:string){return new Response(new Uint8Array(body),{headers:{'Content-Type':mime,'Content-Length':String(body.length),'Cache-Control':seconds>0?`public, max-age=${seconds}`:'no-store','X-Content-Type-Options':'nosniff','X-HomeStream-Artwork-Cache':cache}});}
async function cached(key:string):Promise<Response|null>{
 const db=database(),now=Date.now();const row=db.prepare('SELECT mime,bytes,expires,accessed FROM artwork_cache WHERE key=? AND expires>?').get(key,now) as {mime:string;bytes:number;expires:number;accessed:number}|undefined;
 if(!row)return null;
 try{const body=await readFile(join(directory(),key));if(body.length!==row.bytes)throw Error('Incomplete artwork');if(now-row.accessed>60000)db.prepare('UPDATE artwork_cache SET accessed=? WHERE key=?').run(now,key);return response(body,row.mime,Math.max(0,Math.floor((row.expires-now)/1000)),'hit');}
 catch{db.prepare('DELETE FROM artwork_cache WHERE key=?').run(key);return null;}
}
function claim(key:string,background:boolean){const db=database(),now=Date.now(),token=randomUUID();
 return db.prepare(`INSERT INTO artwork_leases SELECT ?,?,? WHERE
 (SELECT COUNT(*) FROM artwork_leases WHERE expires>?)<?
 ON CONFLICT(key) DO UPDATE SET token=excluded.token,expires=excluded.expires WHERE artwork_leases.expires<=?
 RETURNING token`).get(key,token,now+12000,now,background?2:6,now) as {token:string}|undefined;
}
async function retrieve(url:string,key:string,background:boolean):Promise<Response|null>{
 const until=Date.now()+(background?1500:12000),host=new URL(url).hostname;
 while(Date.now()<until){
  const hit=await cached(key);if(hit)return hit;
  const failure=database().prepare('SELECT until FROM artwork_failures WHERE key=?').get(key) as {until:number}|undefined;if((failure?.until||0)>Date.now())return null;
  const cooldown=database().prepare('SELECT until FROM artwork_backoff WHERE host=?').get(host) as {until:number}|undefined;if((cooldown?.until||0)>Date.now())return null;
  const lease=claim(key,background);if(!lease){await pause(100);continue;}
  let temporary:string|undefined;
  try{
   // The owning process may have published while this process was waiting for its lease.
   const published=await cached(key);if(published)return published;
   const remote=await fetch(url,{headers:{Accept:'image/*'},redirect:'error',signal:AbortSignal.timeout(10000)});
   if(!remote.ok){
    if(remote.status===429||remote.status===503){const raw=remote.headers.get('retry-after');const delay=raw&&/^\d+$/.test(raw)?Number(raw)*1000:raw?Date.parse(raw)-Date.now():60000;database().prepare('INSERT INTO artwork_backoff VALUES(?,?) ON CONFLICT(host) DO UPDATE SET until=MAX(until,excluded.until)').run(host,Date.now()+Math.max(1000,Number.isFinite(delay)?delay:60000));}
    database().prepare('INSERT OR REPLACE INTO artwork_failures VALUES(?,?)').run(key,Date.now()+(remote.status===404?300000:30000));
    await remote.body?.cancel();return null;
   }
   const mime=remote.headers.get('content-type')||'';if(!/^image\/(jpeg|png|webp|avif|gif)(?:;|$)/i.test(mime)){await remote.body?.cancel();return null;}
   if(Number(remote.headers.get('content-length'))>10485760){await remote.body?.cancel();return null;}
   const reader=remote.body?.getReader();if(!reader)return null;
   const chunks:Uint8Array[]=[];let bytes=0;
   while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>10485760){await reader.cancel();return null;}chunks.push(part.value);}
   if(!bytes)return null;
   const body=Buffer.concat(chunks),now=Date.now(),control=remote.headers.get('cache-control')||'';
   let ttl=86400000;const ages=[...control.matchAll(/(?:^|,)\s*(?:s-maxage|max-age)=(\d+)/gi)].map(match=>Number(match[1])*1000);
   if(ages.length)ttl=Math.min(7*86400000,...ages)-Math.max(0,Number(remote.headers.get('age')||0))*1000;
   const expires=Date.parse(remote.headers.get('expires')||'');if(Number.isFinite(expires))ttl=Math.min(ttl,expires-now);
   if(/\b(no-store|no-cache|private)\b/i.test(control))ttl=0;
   if(ttl>0){
    await mkdir(directory(),{recursive:true,mode:0o700});temporary=join(directory(),`${key}.${lease.token}.tmp`);await writeFile(temporary,body,{mode:0o600});
    const owner=database().prepare('SELECT 1 FROM artwork_leases WHERE key=? AND token=? AND expires>?').get(key,lease.token,Date.now());
    if(owner){await rename(temporary,join(directory(),key));temporary=undefined;database().prepare('INSERT OR REPLACE INTO artwork_cache VALUES(?,?,?,?,?)').run(key,mime,bytes,now+ttl,now);await pruneArtworkCache();}
   }
   return response(body,mime,Math.max(0,Math.floor(ttl/1000)),'miss');
  }catch{database().prepare('INSERT OR REPLACE INTO artwork_failures VALUES(?,?)').run(key,Date.now()+30000);return null;}
  finally{if(temporary)await unlink(temporary).catch(()=>{});database().prepare('DELETE FROM artwork_leases WHERE key=? AND token=?').run(key,lease.token);}
 }
 return null;
}
/** Shared filesystem cache with cross-process request leases and bounded network work. */
export async function cachedArtwork(raw:string,background=false):Promise<Response|null>{
 const url=artworkSource(raw);if(!url)return null;const key=createHash('sha256').update(url).digest('hex'),scope=`${dataDirectory()}:${key}`;
 const active=inflight.get(scope);if(active)return (await active)?.clone()||null;
 const started=performance.now();
 const task=retrieve(url,key,background);inflight.set(scope,task);
 try{const result=await task;observeRecommendation(background?'artwork:prefetch':'artwork:browse',result?.headers.get('X-HomeStream-Artwork-Cache')||'unavailable',performance.now()-started);return result?.clone()||null;}finally{if(inflight.get(scope)===task)inflight.delete(scope);}
}
export async function pruneArtworkCache(){
 const db=database(),now=Date.now();const configured=Number(process.env.ARTWORK_CACHE_MAX_BYTES||536870912),limit=Number.isFinite(configured)&&configured>=10485760?configured:536870912;
 const rows=db.prepare('SELECT key,bytes,expires FROM artwork_cache ORDER BY accessed ASC').all() as {key:string;bytes:number;expires:number}[];
 const expired=rows.filter(row=>row.expires<=now),live=rows.filter(row=>row.expires>now);
 let total=live.reduce((sum,row)=>sum+row.bytes,0),count=live.length;const remove=expired.map(row=>row.key);
 for(const row of live){if(total>limit||count>5000){remove.push(row.key);total-=row.bytes;count--;}}
 for(const key of remove){db.prepare('DELETE FROM artwork_cache WHERE key=?').run(key);await unlink(join(directory(),key)).catch(()=>{});}
 const known=new Set((db.prepare('SELECT key FROM artwork_cache').all() as {key:string}[]).map(row=>row.key));
 for(const name of await readdir(directory()).catch(()=>[])){
  if(!/^[a-f0-9]{64}(?:\.[a-f0-9-]+\.tmp)?$/.test(name)||known.has(name))continue;
  const file=join(directory(),name);const info=await stat(file).catch(()=>null);
  if(info && now-info.mtimeMs>60000)await unlink(file).catch(()=>{});
 }
 db.prepare('DELETE FROM artwork_leases WHERE expires<=?').run(now);db.prepare('DELETE FROM artwork_backoff WHERE until<=?').run(now);db.prepare('DELETE FROM artwork_failures WHERE until<=?').run(now);
}
export function cardArtworkSource(raw:string):string|null{
 try{
  let allowed=artworkSource(raw);
  if(!allowed){const wrapper=new URL(raw,'https://homestream.invalid');if(!/^\/api\/(?:mobile\/v1\/|v1\/)?image$/.test(wrapper.pathname)||wrapper.searchParams.size!==1)return null;allowed=artworkSource(wrapper.searchParams.get('url')||'');}
  if(!allowed)return null;const u=new URL(allowed);if(u.hostname==='image.tmdb.org'&&/^\/t\/p\/(original|w1280)\//.test(u.pathname))u.pathname=u.pathname.replace(/^\/t\/p\/[^/]+\//,'/t/p/w780/');return u.href;
 }catch{return null;}
}

const queue:string[]=[];const queued=new Set<string>();let warming=false;let warmTask:Promise<unknown>|undefined;
/** Warm the leading cards in every row, keeping network requests separate from feed publication. */
export function warmFeedArtwork(feed:HomeResponse){
 const urls=new Set<string>();
 const hero=feed.heroItems?.[0]||feed.hero;if(hero){const raw=hero.backdropUrl||hero.posterUrl;try{const u=new URL(raw,'https://homestream.invalid');const source=artworkSource(u.searchParams.get('url')||raw);if(source)urls.add(source);}catch{}}
 for(const row of feed.sections)for(const item of row.items.slice(0,4))for(const raw of [item.posterUrl,item.backdropUrl]){const source=cardArtworkSource(raw);if(source)urls.add(source);}
 for(const source of urls){if(queue.length>=256)break;if(!queued.has(source)){queued.add(source);queue.push(source);}}
 if(warming)return;warming=true;
 warmTask=Promise.all(Array.from({length:2},async()=>{while(queue.length){const source=queue.shift()!;try{const result=await cachedArtwork(source,true);await result?.body?.cancel();}catch{}finally{queued.delete(source);}}})).finally(()=>{warming=false;void pruneArtworkCache().catch(()=>{});});
}

export async function stopArtworkWarmup(){queue.length=0;queued.clear();await warmTask;}
