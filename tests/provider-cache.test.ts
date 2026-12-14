import { createHash } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { providerJson, providerBudget, type ProviderRequest } from '@/lib/provider-cache';
import { closeStateDatabases, stateDatabase } from '@/state/database';
const directory=mkdtempSync(join(tmpdir(),'provider-cache-'));
const previous=process.env.DATA_DIR;
process.env.DATA_DIR=directory;
after(()=>{closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;rmSync(directory,{recursive:true,force:true});});
function options(credential: string, fetch:()=>Promise<Response>,extra:Partial<ProviderRequest>={}): ProviderRequest {
  return {provider:'tmdb',credential,resource:'title:1',ttlMs:60000,timeoutMs:2000,priority:'background',fetch,...extra};
}
test('concurrent requests share one fetch and persistent data is reused by another process',async()=>{
  let calls=0;
  const opts=options('private-cache-key',async()=>{calls++;await new Promise(r=>setTimeout(r,20));return Response.json({title:'cached title'});});
  const results=await Promise.all(Array.from({length:20},()=>providerJson(opts)));
  assert.equal(calls,1); assert.deepEqual(results[0],{title:'cached title'});
  closeStateDatabases();
  const code=`import {providerJson,providerBudget} from './src/lib/provider-cache.ts';console.log(JSON.stringify({value:await providerJson({provider:'tmdb',credential:'private-cache-key',resource:'title:1',ttlMs:60000,timeoutMs:2000,fetch:async()=>{throw Error('must use cache')}}),budget:providerBudget('tmdb','private-cache-key')}));`;
  const result=JSON.parse((await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',code],{env:process.env})).stdout);
  assert.equal(result.value.title,'cached title'); assert.equal(result.budget.used,1);
  const stored=stateDatabase().prepare('SELECT key,identity FROM provider_responses').all();
  assert.ok(!JSON.stringify(stored).includes('private-cache-key'));
});
test('budgets reserve interactive capacity, survive reopen, and reset by UTC date',async()=>{
  process.env.TMDB_DAILY_REQUEST_BUDGET='4';
  let calls=0;const fetch=async()=>{calls++;return Response.json({ok:true});};
  try {
    for(let i=0;i<3;i++) assert.ok(await providerJson(options('budget-key',fetch,{resource:`title:${i}`})));
    closeStateDatabases();
    assert.equal(await providerJson(options('budget-key',fetch,{resource:'blocked'})),null);
    assert.ok(await providerJson(options('budget-key',fetch,{resource:'interactive',priority:'interactive'})));
    assert.equal(await providerJson(options('budget-key',fetch,{resource:'blocked-too',priority:'interactive'})),null);
    assert.equal(calls,4);assert.equal(providerBudget('tmdb','budget-key').remaining,0);
    const clock=Date.now;
    try { Date.now=()=>clock()+86400000;assert.ok(await providerJson(options('budget-key',fetch,{resource:'tomorrow'})));assert.equal(providerBudget('tmdb','budget-key').used,1); }
    finally {Date.now=clock;}
  } finally {delete process.env.TMDB_DAILY_REQUEST_BUDGET;}
});
test('429 cooldown is shared across resources and process reopen',async()=>{
  let calls=0;
  const fetch=async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'120'}});};
  assert.equal(await providerJson(options('cooldown-key',fetch)),null);
  closeStateDatabases();
  assert.equal(await providerJson(options('cooldown-key',fetch,{resource:'another-title'})),null);
  assert.equal(calls,1);
});
test('no-store responses are not persisted and expired entries are fetched again',async()=>{
  let calls=0;
  const fetch=async()=>{calls++;return Response.json({ok:true},{headers:{'Cache-Control':'no-store'}});};
  await providerJson(options('no-store-key',fetch));await providerJson(options('no-store-key',fetch));assert.equal(calls,2);
  const cachedFetch=async()=>{calls++;return Response.json({ok:true});};
  await providerJson(options('expired-key',cachedFetch));
  stateDatabase().prepare('UPDATE provider_responses SET expires=0').run();
  await providerJson(options('expired-key',cachedFetch));assert.equal(calls,4);
});
test('expired process leases recover and credentials have isolated quotas',async()=>{
  const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
  const identity=hash('tmdb:one-key'),key=hash(`${identity}:title:1`);
  stateDatabase().prepare('INSERT INTO provider_leases VALUES(?,?,?,?)').run(key,identity,'crashed-process',Date.now()-1000);
  const fetch=async()=>Response.json({ok:true});
  process.env.TMDB_DAILY_REQUEST_BUDGET='1';
  try {
    assert.ok(await providerJson(options('one-key',fetch,{priority:'interactive'})));
    assert.equal(await providerJson(options('one-key',fetch,{priority:'interactive',resource:'two'})),null);
    assert.ok(await providerJson(options('another-key',fetch,{priority:'interactive'})));
  } finally {delete process.env.TMDB_DAILY_REQUEST_BUDGET;}
});

test('simultaneous processes cannot spend beyond the shared background budget',async()=>{
  process.env.TMDB_DAILY_REQUEST_BUDGET='4';
  try {
    const code=`import {providerJson} from './src/lib/provider-cache.ts'; const results=await Promise.all(Array.from({length:6},(_,i)=>providerJson({provider:'tmdb',credential:'process-budget',resource:process.argv[1]+i,ttlMs:60000,timeoutMs:2000,fetch:async()=>Response.json({ok:true})})));console.log(JSON.stringify(results.filter(Boolean).length));`;
    const child=(id:string)=>promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',code,id],{env:process.env});
    const results=await Promise.all([child('a'),child('b')]);
    assert.equal(results.reduce((sum,result)=>sum+JSON.parse(result.stdout),0),3);
    assert.equal(providerBudget('tmdb','process-budget').used,3);
  } finally { delete process.env.TMDB_DAILY_REQUEST_BUDGET; }
});

test('another process waits for an in-flight lease instead of duplicating its request',async()=>{
  const {spawn}=await import('node:child_process');
  const code=`import {providerJson} from './src/lib/provider-cache.ts'; await providerJson({provider:'tmdb',credential:'lease-sharing',resource:'title:1',ttlMs:60000,timeoutMs:3000,fetch:async()=>{console.log('claimed');await new Promise(r=>setTimeout(r,500));return Response.json({from:'child'});}});`;
  const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',code],{env:process.env,stdio:['ignore','pipe','pipe']});
  const completion=new Promise<void>((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error(`child status ${code}`)));});
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);});
  let calls=0;
  const result=await providerJson(options('lease-sharing',async()=>{calls++;return Response.json({from:'parent'});}));
  await completion;
  assert.deepEqual(result,{from:'child'});assert.equal(calls,0);
  assert.equal(providerBudget('tmdb','lease-sharing').used,1);
});

test('application cachePolicy retains private/short-max-age responses up to 7d while still honoring no-store',async()=>{
  const {providerRetainUntil}=await import('@/lib/provider-cache');
  let calls=0;
  const sevenDays=7*86400000;
  const appOpts=(resource:string,control:string,ttlMs=sevenDays)=>options('app-policy-key',async()=>{calls++;return Response.json({ok:resource},{headers:{'Cache-Control':control}});},{provider:'wikidata',resource,ttlMs,cachePolicy:'application'});
  const wd=await providerJson(appOpts('P166:Q1','private, must-revalidate, max-age=0'));
  assert.ok((providerRetainUntil(wd)||0) > Date.now() + 6*86400000);
  await providerJson(appOpts('P166:Q1','private, must-revalidate, max-age=0'));
  assert.equal(calls,1);
  const mdb=await providerJson(appOpts('movie:550','public, max-age=900, s-maxage=900',30*86400000));
  const mdbUntil=providerRetainUntil(mdb)||0;
  assert.ok(mdbUntil > Date.now() + 6*86400000 && mdbUntil <= Date.now() + sevenDays + 5000);
  const noStore=await providerJson(appOpts('no-store-res','no-store'));
  assert.ok((providerRetainUntil(noStore)||0) <= Date.now());
  await providerJson(appOpts('no-store-res','no-store'));
  assert.equal(calls,4);
});

test('credential whitespace shares a budget and application retention cannot override TMDB HTTP restrictions',async()=>{
  let calls=0;
  const load=async()=>{calls++;return Response.json({ok:true},{headers:{'Cache-Control':'private,max-age=0'}});};
  await providerJson(options(' whitespace-key ',load,{resource:'restricted',cachePolicy:'application'}));
  await providerJson(options('whitespace-key',load,{resource:'restricted',cachePolicy:'application'}));
  assert.equal(calls,2);
  assert.equal(providerBudget('tmdb','whitespace-key').used,2);
  assert.equal(providerBudget('tmdb',' whitespace-key ').used,2);
});
