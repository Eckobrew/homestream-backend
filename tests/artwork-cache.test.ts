import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {cachedArtwork,cardArtworkSource,pruneArtworkCache} from '@/lib/artwork-cache';
import {closeStateDatabases,stateDatabase,writeState} from '@/state/database';
import {handleImage} from '@/lib/image-proxy';import {HttpRequest} from '@/http';
const directory=mkdtempSync(join(tmpdir(),'homestream-artwork-cache-')),previous=process.env.DATA_DIR,original=globalThis.fetch;process.env.DATA_DIR=directory;
after(()=>{globalThis.fetch=original;closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;rmSync(directory,{recursive:true,force:true});});
const url=(name:string)=>`https://image.tmdb.org/t/p/w780/${name}.jpg`;
const image=(body:Uint8Array=new Uint8Array([255,216,255,217]),headers:Record<string,string>={})=>new Response(new Uint8Array(body),{headers:{'Content-Type':'image/jpeg','Cache-Control':'public, max-age=86400',...headers}});
async function consume(response:Response|null){assert.ok(response);return new Uint8Array(await response.arrayBuffer());}
test('concurrent misses fetch once and another process reuses persisted artwork',async()=>{
 let calls=0;globalThis.fetch=(async()=>{calls++;await new Promise(r=>setTimeout(r,20));return image();}) as typeof fetch;
 const responses=await Promise.all(Array.from({length:10},()=>cachedArtwork(url('shared'))));await Promise.all(responses.map(consume));assert.equal(calls,1);
 const hit=await cachedArtwork(url('shared'));assert.equal(hit?.headers.get('X-HomeStream-Artwork-Cache'),'hit');await consume(hit);
 closeStateDatabases();
 const code=`import {cachedArtwork} from './src/lib/artwork-cache.ts';globalThis.fetch=async()=>{throw Error('must use disk')};const image=await cachedArtwork('${url('shared')}');console.log(JSON.stringify({cache:image?.headers.get('X-HomeStream-Artwork-Cache'),bytes:(await image?.arrayBuffer())?.byteLength}));`;
 const result=JSON.parse((await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',code],{env:process.env})).stdout);
 assert.deepEqual(result,{cache:'hit',bytes:4});
});
test('cache expiry refetches and no-store images are not persisted',async()=>{
 let calls=0;globalThis.fetch=(async()=>{calls++;return image();}) as typeof fetch;
 await consume(await cachedArtwork(url('expiry')));stateDatabase().prepare('UPDATE artwork_cache SET expires=0').run();await consume(await cachedArtwork(url('expiry')));assert.equal(calls,2);
 globalThis.fetch=(async()=>{calls++;return image(undefined,{'Cache-Control':'no-store'});}) as typeof fetch;
 await consume(await cachedArtwork(url('private')));await consume(await cachedArtwork(url('private')));assert.equal(calls,4);
});
test('disk budget evicts older artwork instead of growing without a bound',async()=>{
 process.env.ARTWORK_CACHE_MAX_BYTES=String(10485760);
 globalThis.fetch=(async()=>image(new Uint8Array(6*1024*1024))) as typeof fetch;
 try{await consume(await cachedArtwork(url('large-one')));await consume(await cachedArtwork(url('large-two')));await pruneArtworkCache();
 const stats=stateDatabase().prepare('SELECT SUM(bytes) bytes FROM artwork_cache').get() as {bytes:number};assert.ok(stats.bytes<=10485760);
 }finally{delete process.env.ARTWORK_CACHE_MAX_BYTES;}
});
test('unknown hosts, oversized files and non-images cannot enter the cache',async()=>{
 let calls=0;globalThis.fetch=(async()=>{calls++;return image();}) as typeof fetch;
 assert.equal(await cachedArtwork('http://image.tmdb.org/t/p/w780/a.jpg'),null);assert.equal(await cachedArtwork('https://localhost/a.jpg'),null);assert.equal(calls,0);
 globalThis.fetch=(async()=>new Response('html',{headers:{'Content-Type':'text/html'}})) as typeof fetch;assert.equal(await cachedArtwork(url('html')),null);
 globalThis.fetch=(async()=>image(undefined,{'Content-Length':'10485761'})) as typeof fetch;assert.equal(await cachedArtwork(url('huge')),null);
 writeState('profiles',[]);const fallback=await handleImage(new HttpRequest('http://localhost/api/image?url='+encodeURIComponent('https://localhost/art')));assert.equal(fallback.headers.get('Cache-Control'),'no-store');
});
test('warming uses the same card-sized cache key as clients without requesting native/scoped artwork',()=>{
 const raw='/api/mobile/v1/image?url='+encodeURIComponent('https://image.tmdb.org/t/p/original/a.jpg');
 assert.equal(cardArtworkSource(raw),url('a'));assert.equal(cardArtworkSource(raw+'&itemId=restricted'),null);assert.equal(cardArtworkSource('/api/native/stream?artwork=a.jpg'),null);
});
test('upstream rate-limit cooldown survives another URL on the same host',async()=>{
 let calls=0;globalThis.fetch=(async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'120'}});}) as typeof fetch;
 assert.equal(await cachedArtwork(url('limited')),null);assert.equal(await cachedArtwork(url('limited-again')),null);assert.equal(calls,1);
});
