import { observationDatabase } from '@/recommender/observations';
import { MODEL_SCHEMA_VERSION } from '@/recommender/types';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fuseCandidates, metadataSimilarity, candidateKey } from '@/lib/recommendation-fusion';
import { rememberCandidateSources, recordSourceOutcome, sourceReport, sourceWeights, resetSourceLearning } from '@/lib/recommendation-source-learning';
import { TraktSuggestions } from '@/lib/trakt';
import { TmdbClient } from '@/lib/tmdb';
import { saveServerConfig } from '@/lib/config';
import type { MediaItem } from '@/types';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-fusion-'));
const previous = process.env.DATA_DIR;
process.env.DATA_DIR = directory;
after(() => { if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, {recursive:true,force:true}); });
function item(id: number, type: 'Movie' | 'Series' = 'Movie'): MediaItem { return {id:`tmdb-${id}`,tmdbId:id,type,title:`Title ${id}`,genres:['Drama'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb',status:'not_requested'}; }

test('rank fusion rewards source agreement, deduplicates source votes and preserves movie/TV identity and library playback', () => {
  const a = item(1), b = item(2), series = item(1, 'Series');
  const local = {...a, id:'nat-one',source:'native' as const,status:'available' as const};
  const single = fuseCandidates([{source:'tmdb_recommendations',items:[a,b]}]);
  const duplicates = fuseCandidates([{source:'tmdb_recommendations',items:[a,b,a]}, {source:'tmdb_recommendations',items:[a,b]}]);
  assert.deepEqual(single.scores, duplicates.scores);
  const combined = fuseCandidates([{source:'tmdb_recommendations',items:[a,b]}, {source:'trakt',items:[b,series]}, {source:'library',items:[local]}]);
  assert.equal(combined.items.length,3);
  assert.equal(combined.items.find(entry => entry.type === 'Movie' && entry.tmdbId === 1)?.id,'nat-one');
  assert.ok(combined.scores.get(candidateKey(b))! > single.scores.get(candidateKey(b))!);
  assert.deepEqual(new Set(combined.sources.get(candidateKey(b))), new Set(['tmdb_recommendations','trakt']));
});

test('metadata matching uses plot, keywords and people without inventing matches for missing metadata', () => {
  const seed = {...item(1),overview:'An astronaut investigates a vanished spacecraft near Jupiter.',keywords:['space mission'],director:'A Director'};
  assert.equal(metadataSimilarity(item(2),[seed]),0);
  assert.equal(metadataSimilarity({...item(2),overview:'No description available.'},[{...seed,overview:'No description available.',keywords:[],director:undefined}]),0);
  assert.ok(metadataSimilarity({...item(2),overview:seed.overview,keywords:seed.keywords,director:seed.director},[seed]) > 0.8);
  assert.equal(metadataSimilarity(seed,[seed]),0);
});

test('source outcomes are profile isolated, freeze evidence, require measured viewing and reset independently', () => {
  const title = item(2), row = {id:'recommended-for-you',title:'For You',items:[title]}, key = candidateKey(title);
  const origin = {id:'one',rowId:row.id};
  const freeze = (id:string,sources:string[]) => observationDatabase().prepare('INSERT INTO recommender_exposures VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('alice',id,row.id,key,'feed',MODEL_SCHEMA_VERSION,'test','[]',null,null,1,1,1,null,null,0.5,JSON.stringify(sources),Date.now());
  freeze(origin.id,['trakt']);
  rememberCandidateSources('alice',[row],new Map([[key,['trakt']]]));
  recordSourceOutcome('bob',key,origin,'impression',0);
  assert.deepEqual(sourceReport('bob'),[]);
  recordSourceOutcome('alice',key,origin,'impression',0);
  rememberCandidateSources('alice',[row],new Map([[key,['metadata']]]));
  recordSourceOutcome('alice',key,origin,'attempt',0);
  recordSourceOutcome('alice',key,origin,'play',0);
  recordSourceOutcome('alice',key,origin,'watch',60);
  assert.equal(sourceReport('alice')[0].sustained,0);
  recordSourceOutcome('alice',key,origin,'watch',65);
  assert.equal(sourceReport('alice')[0].sustained,1);
  assert.equal(sourceReport('alice').length,1);
  assert.equal(sourceReport('alice')[0].source,'trakt');
  assert.equal(sourceWeights('alice').trakt,1);
  for(let i=0;i<40;i++) {
    const exposure = {id:`exposure-${i}`,rowId:row.id};
    freeze(exposure.id,['metadata']);
    recordSourceOutcome('alice',key,exposure,'impression',0);
  }
  assert.ok(sourceWeights('alice').metadata! >= 0.8 && sourceWeights('alice').metadata! <= 1.2);
  resetSourceLearning('bob'); assert.ok(sourceReport('alice').length);
  resetSourceLearning('alice'); assert.deepEqual(sourceReport('alice'),[]);
});

test('Trakt requests use exact TMDB IDs, cache public data and preserve mixed media types within a hydration budget', async () => {
  const oldFetch = globalThis.fetch, calls: string[] = [];
  let hydration = 0;
  class Catalog extends TmdbClient { override isConfigured() { return true; } override async getRecommendationMetadata(id:number,type:'movie'|'tv') { hydration++; return item(id,type==='movie'?'Movie':'Series'); } }
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input)); calls.push(url.pathname);
    assert.equal((init?.headers as Record<string,string>)['trakt-api-key'],'test-public-client');
    assert.equal(init?.method,undefined); // All access is read-only.
    let data:unknown;
    if(url.pathname.startsWith('/search/')) data=[{movie:{ids:{trakt:10}}}];
    else if(url.pathname.endsWith('/related')) data=[{ids:{tmdb:101}},{ids:{tmdb:102}}];
    else if(url.pathname.includes('/movies/')) data=[{movie:{ids:{tmdb:101}}},{movie:{ids:{tmdb:null}}}];
    else data=[{show:{ids:{tmdb:101}}}];
    return new Response(JSON.stringify(data),{status:200});
  }) as typeof fetch;
  try {
    const provider = new TraktSuggestions('test-public-client');
    const result = await provider.candidates([{tmdbId:603,type:'movie'}],new Catalog());
    assert.ok(calls.includes('/search/tmdb/603'));
    assert.ok(calls.includes('/movies/10/related'));
    assert.deepEqual(new Set(result.map(candidateKey)),new Set(['Movie:101','Movie:102','Series:101']));
    assert.equal(hydration,3);
    const requests = calls.length;
    await provider.candidates([{tmdbId:603,type:'movie'}],new Catalog());
    assert.equal(calls.length,requests);
    saveServerConfig({traktClientId:'test-public-client',traktEnabled:false});
    assert.equal(new TraktSuggestions().isConfigured(),false);
  } finally { globalThis.fetch=oldFetch; }
});

test('Trakt rate limits trigger a shared cooldown and never break local recommendations', async () => {
  const oldFetch = globalThis.fetch; let calls=0;
  globalThis.fetch = (async () => { calls++; return new Response('',{status:429,headers:{'retry-after':'120'}}); }) as typeof fetch;
  try {
    const provider = new TraktSuggestions('rate-limited-test');
    assert.equal((await provider.testConnection()).success,false);
    assert.equal((await provider.testConnection()).success,false);
    assert.deepEqual(await provider.candidates([],new TmdbClient('configured')),[]);
    assert.equal(calls,1);
  } finally { globalThis.fetch=oldFetch; }
});
