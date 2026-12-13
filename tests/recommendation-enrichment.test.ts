import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {saveEvidence,evidenceFor,evidenceBoost,parseMdbEvidence} from '@/lib/recommendation-enrichment';
import {rankRowTitles,selectRecommendationRows} from '@/lib/recommendation-rows';
import {providerBudget} from '@/lib/provider-cache';
import {closeStateDatabases} from '@/state/database';
import type {MediaItem} from '@/types';
const directory=mkdtempSync(join(tmpdir(),'recommendation-evidence-'));const previous=process.env.DATA_DIR;process.env.DATA_DIR=directory;
after(()=>{closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;rmSync(directory,{recursive:true,force:true});});
const item:MediaItem={id:'tmdb-movie-603',tmdbId:603,title:'Film',type:'Movie',genres:['Drama'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const};
test('external evidence is bounded, absent/invalid data is neutral, and repeated sources do not multiply boosts',()=>{
 assert.equal(evidenceBoost([],item),0);assert.equal(evidenceBoost([{rating:NaN,votes:500,revenue:-1,awards:Infinity}],item),0);
 const evidence={rating:9,votes:10000,revenue:1e9,awards:20,critics:[{source:'tomatoes',score:95}]};
 assert.equal(evidenceBoost([evidence,evidence],item),evidenceBoost([evidence],item));assert.ok(evidenceBoost([evidence],item)<=1.5);
 assert.ok(evidenceBoost([{rating:9,votes:100}],item)<evidenceBoost([{rating:9,votes:10000}],item));
});
test('ratings require exact catalogue identity and media type and exclude audience scores from critics',()=>{
 const raw={ids:{tmdb:603},type:'movie',ratings:[{source:'tomatoes',score:90,votes:100},{source:'popcorn',score:99},{source:'metacritic',score:80}]};
 assert.equal(parseMdbEvidence(raw,604,'Movie'),null);assert.equal(parseMdbEvidence(raw,603,'Series'),null);
 assert.deepEqual(parseMdbEvidence(raw,603,'Movie')?.critics?.map(v=>v.source),['tomatoes','metacritic']);
 assert.deepEqual(parseMdbEvidence({...raw,ratings:{}},603,'Movie')?.critics,[]);
});
test('evidence expires independently and never appears in returned media items or row metadata',()=>{
 saveEvidence('Movie:603','tmdb',{rating:9,votes:5000},1000);assert.equal(evidenceFor('Movie:603').length,1);
 const clock=Date.now;try{Date.now=()=>clock()+2000;assert.deepEqual(evidenceFor('Movie:603'),[]);}finally{Date.now=clock;}
 const rows=selectRecommendationRows([{id:'recommended-for-you',title:'Picks',purpose:'personal',items:[item]}],['Drama'],'viewer',{support:new Map([['Movie:603',1]])});
 assert.deepEqual(Object.keys(rows[0]).sort(),['id','items','title']);assert.deepEqual(rows[0].items[0],item);
 const rated=rankRowTitles({id:'rated',title:'Rated',purpose:'rated',items:[{...item,id:'tmdb-movie-2',tmdbId:2,communityRating:9},{...item,communityRating:7}]},[],'viewer',Date.now(),undefined,new Map([['Movie:603',1000]]));
 assert.equal(rated[0].tmdbId,2);
});
test('MDBList free requests cannot be configured above the free daily ceiling',()=>{
 process.env.MDBLIST_DAILY_REQUEST_BUDGET='5000';try{assert.equal(providerBudget('mdblist','fixture').budget,1000);}finally{delete process.env.MDBLIST_DAILY_REQUEST_BUDGET;}
});

test('box-office support needs a release-year cohort and does not compare TV revenues',()=>{
 const entry={revenue:100000000,year:2024};
 const peers=Array.from({length:10},(_,i)=>({revenue:10000000*(i+1),year:2024}));
 assert.equal(evidenceBoost([entry],item),0);
 assert.ok(evidenceBoost([entry],item,undefined,peers)>0);
 assert.equal(evidenceBoost([entry],{...item,type:'Series'},undefined,peers),0);
 assert.equal(evidenceBoost([entry],item,undefined,peers.map(p=>({...p,year:1980}))),0);
});

test('derived evidence cannot outlive provider retention or persist no-store data',async()=>{
 const {providerJson,providerRetainUntil}=await import('@/lib/provider-cache');
 const raw=await providerJson({provider:'mdblist',credential:'retention-fixture',resource:'title:603',ttlMs:86400000,timeoutMs:1000,fetch:async()=>Response.json({ids:{tmdb:603},type:'movie',ratings:[{source:'tomatoes',score:90}]},{headers:{'Cache-Control':'no-store'}})});
 assert.ok(providerRetainUntil(raw)!<=Date.now());
 const parsed=parseMdbEvidence(raw,603,'Movie')!;saveEvidence('Movie:retention','mdblist',parsed);
 assert.deepEqual(evidenceFor('Movie:retention'),[]);
});

test('warmEnrichmentStep paces queued titles and stops when background budgets are exhausted',async()=>{
 const {enrichCandidates,warmEnrichmentStep,clearEnrichmentCatchup}=await import('@/lib/recommendation-enrichment');
 const {recommendationSignals}=await import('@/lib/recommendation-signals');
 const prevBg=process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND,prevWiki=process.env.WIKIDATA_ENRICHMENT,prevMdb=process.env.MDBLIST_API_KEY,prevTmdbBudget=process.env.TMDB_DAILY_REQUEST_BUDGET;
 process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND='1';process.env.WIKIDATA_ENRICHMENT='0';delete process.env.MDBLIST_API_KEY;
 let calls=0;
 const fakeTmdb={isConfigured:()=>true,getRecommendationEvidence:async(id:number)=>{calls++;return {rating:8,votes:1000,year:2020,revenue:id*1000};}} as never;
 const batch=Array.from({length:20},(_,i)=>({...item,id:`tmdb-movie-${700+i}`,tmdbId:700+i}));
 try{
  clearEnrichmentCatchup();
  await enrichCandidates(batch,fakeTmdb,recommendationSignals('viewer'));
  assert.equal(calls,16);
  assert.equal(await warmEnrichmentStep(2),2);
  assert.equal(calls,18);
  assert.equal(await warmEnrichmentStep(5),2);
  assert.equal(calls,20);
  assert.equal(await warmEnrichmentStep(5),0);
  // Zero budget stops further enrichment without throwing
  process.env.TMDB_DAILY_REQUEST_BUDGET='0';
  const more=[{...item,id:'tmdb-movie-999',tmdbId:999}];
  await enrichCandidates(more,fakeTmdb,recommendationSignals('viewer'));
  assert.equal(await warmEnrichmentStep(2),0);
 }finally{
  clearEnrichmentCatchup();
  if(prevBg===undefined)delete process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND;else process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND=prevBg;
  if(prevWiki===undefined)delete process.env.WIKIDATA_ENRICHMENT;else process.env.WIKIDATA_ENRICHMENT=prevWiki;
  if(prevMdb===undefined)delete process.env.MDBLIST_API_KEY;else process.env.MDBLIST_API_KEY=prevMdb;
  if(prevTmdbBudget===undefined)delete process.env.TMDB_DAILY_REQUEST_BUDGET;else process.env.TMDB_DAILY_REQUEST_BUDGET=prevTmdbBudget;
 }
});
