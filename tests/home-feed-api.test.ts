import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { closeStateDatabases, writeState } from '@/state/database';
import { SmartRecommendationEngine } from '@/lib/recommendations';
import { TmdbClient } from '@/lib/tmdb';
import type { MediaItem } from '@/types';

test('legacy full-home requests use the external worker without running discovery in the playback API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-legacy-worker-'));
  const previousData = process.env.DATA_DIR, previousWorker = process.env.RECOMMENDATION_WORKER;
  process.env.DATA_DIR = directory; process.env.RECOMMENDATION_WORKER = 'external';
  writeState('profiles', [{id:'legacy-viewer',name:'Viewer'}]);
  writeState('config', {tmdbApiKey:'fixture-key',appName:'Fixture'});
  const { claimFeedBuild, finishFeedBuild } = await import('@/lib/recommendation-jobs');
  const original = SmartRecommendationEngine.prototype.getDynamicSections;
  let inlineBuilds = 0;
  SmartRecommendationEngine.prototype.getDynamicSections = async () => { inlineBuilds++; return []; };
  const app = createApp();
  try {
    await app.ready();
    const initial = await app.inject('/api/v1/home?userId=legacy-viewer');
    assert.equal(initial.statusCode,200);
    assert.equal(initial.json().recommendationsPending,true,'cold discovery returns a usable fallback without waiting for the worker');
    let job: ReturnType<typeof claimFeedBuild>;
    for (let attempt=0;attempt<20;attempt++) {
      await new Promise(resolve=>setTimeout(resolve,50));
      job=claimFeedBuild(); if(job)break;
    }
    assert.ok(job, 'a worker job is queued for a non-paginated request');
    finishFeedBuild(job.id,job.lease,{sections:[{id:'prepared',title:'Prepared',items:[]}],isDemoMode:false});
    const response=await app.inject('/api/v1/home?userId=legacy-viewer');
    assert.equal(response.statusCode,200);
    assert.equal(response.json().sections[0].id,'prepared');
    assert.equal(response.json().nextCursor,undefined,'legacy clients still receive a full feed');
    assert.equal(inlineBuilds,0);
  } finally {
    SmartRecommendationEngine.prototype.getDynamicSections=original;
    await app.close();closeStateDatabases();
    if(previousData===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previousData;
    if(previousWorker===undefined)delete process.env.RECOMMENDATION_WORKER;else process.env.RECOMMENDATION_WORKER=previousWorker;
    await rm(directory,{recursive:true,force:true});
  }
});

test('paged home serves before slow discovery and protects the continuation from another profile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-home-feed-api-'));
  const previous = process.env.DATA_DIR; process.env.DATA_DIR = directory;
  writeState('config',{tmdbApiKey:'fixture-key',appName:'Fixture'});
  const recs=SmartRecommendationEngine.prototype.getDynamicSections, trending=TmdbClient.prototype.getTrending,
    movies=TmdbClient.prototype.getPopularMovies, tv=TmdbClient.prototype.getPopularTv;
  const item: MediaItem={id:'tmdb-movie-777',tmdbId:777,type:'Movie',title:'Personalised hero',genres:['Crime'],overview:'A personalised title',posterUrl:'/fixture.jpg',backdropUrl:'/fixture.jpg',source:'tmdb',status:'not_requested'};
  let releaseDiscovery!: () => void;
  const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  SmartRecommendationEngine.prototype.getDynamicSections=async()=>{await discoveryGate;return [{id:'recommended-for-you',title:'For You',items:[item]}];};
  TmdbClient.prototype.getTrending=async()=>[]; TmdbClient.prototype.getPopularMovies=async()=>[]; TmdbClient.prototype.getPopularTv=async()=>[];
  const app=createApp();
  try {
    await app.ready();
    const utility=await app.inject('/api/v1/home?userId=viewer-a&pageSize=6&utilityOnly=1');
    assert.equal(utility.statusCode,200); assert.equal(utility.json().nextCursor,undefined);
    const first=await app.inject('/api/v1/home?userId=viewer-a&pageSize=6');
    assert.equal(first.statusCode,200);
    assert.equal(first.json().recommendationsPending,true);
    releaseDiscovery();
    const cursor=encodeURIComponent(first.json().nextCursor);
    const wrong=await app.inject(`/api/v1/home?userId=viewer-b&pageSize=6&cursor=${cursor}`);
    assert.equal(wrong.statusCode,409);
    const next=await app.inject(`/api/v1/home?userId=viewer-a&pageSize=6&cursor=${cursor}`);
    assert.equal(next.statusCode,200); assert.equal(next.json().recommendationsPending,false);
    assert.equal(next.json().hero.id,item.id); assert.equal(next.json().sections[0].id,'recommended-for-you');
    assert.equal((await app.inject('/api/v1/home?pageSize=99')).statusCode,400);
  } finally {
    releaseDiscovery();
    SmartRecommendationEngine.prototype.getDynamicSections=recs; TmdbClient.prototype.getTrending=trending; TmdbClient.prototype.getPopularMovies=movies; TmdbClient.prototype.getPopularTv=tv;
    await app.close(); closeStateDatabases();
    if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;
    await rm(directory,{recursive:true,force:true});
  }
});

test('first and cached home pages include fresh non-library resume progress for the active profile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-streamed-home-'));
  const previous = process.env.DATA_DIR; process.env.DATA_DIR = directory;
  writeState('config', { tmdbApiKey: 'fixture-key', isConfigured: true });
  const originals = { recs: SmartRecommendationEngine.prototype.getDynamicSections, movie: TmdbClient.prototype.getMovieDetails,
    trending: TmdbClient.prototype.getTrending, movies: TmdbClient.prototype.getPopularMovies, tv: TmdbClient.prototype.getPopularTv };
  const item: MediaItem = { id:'tmdb-movie-991',tmdbId:991,title:'Streamed outside the library',type:'Movie',genres:['Drama'],overview:'',posterUrl:'',backdropUrl:'',durationMinutes:90,source:'tmdb',status:'not_requested' };
  SmartRecommendationEngine.prototype.getDynamicSections = async () => { await new Promise(resolve => setTimeout(resolve,900)); return []; };
  TmdbClient.prototype.getMovieDetails = async () => item;
  TmdbClient.prototype.getTrending = async () => []; TmdbClient.prototype.getPopularMovies = async () => []; TmdbClient.prototype.getPopularTv = async () => [];
  const { saveCatalogStreamProgress, streamResumeAction } = await import('@/lib/stream-progress');
  const app = createApp();
  try {
    await app.ready();
    await saveCatalogStreamProgress('stream-viewer', item.id, 150000000);
    const first = (await app.inject('/api/v1/home?userId=stream-viewer&pageSize=6')).json();
    const resume = (page: any) => page.sections.find((row: any) => row.id === 'continue-watching')?.items || [];
    assert.equal(resume(first)[0].id,item.id);
    assert.match(resume(first)[0].videoStreamUrl,/stream\/torrent/);
    if(first.nextCursor) await app.inject(`/api/v1/home?userId=stream-viewer&pageSize=6&cursor=${encodeURIComponent(first.nextCursor)}`);
    await saveCatalogStreamProgress('stream-viewer', item.id, 300000000);
    const updated = (await app.inject('/api/v1/home?userId=stream-viewer&pageSize=6')).json();
    assert.equal(resume(updated)[0].playbackPositionTicks,300000000);
    const other = (await app.inject('/api/v1/home?userId=other-viewer&pageSize=6')).json();
    assert.equal(resume(other).length,0);
    if(other.nextCursor) await app.inject(`/api/v1/home?userId=other-viewer&pageSize=6&cursor=${encodeURIComponent(other.nextCursor)}`);
    streamResumeAction('stream-viewer',item.id,'hideContinueWatching');
    assert.equal(resume((await app.inject('/api/v1/home?userId=stream-viewer&pageSize=6')).json()).length,0);
  } finally {
    SmartRecommendationEngine.prototype.getDynamicSections=originals.recs; TmdbClient.prototype.getMovieDetails=originals.movie;
    TmdbClient.prototype.getTrending=originals.trending; TmdbClient.prototype.getPopularMovies=originals.movies; TmdbClient.prototype.getPopularTv=originals.tv;
    await app.close(); closeStateDatabases();
    if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;
    await rm(directory,{recursive:true,force:true});
  }
});

test('background builds retain recommendations that finish beyond the old five-second API cutoff', async () => {
  const directory=await mkdtemp(join(tmpdir(),'homestream-worker-cutoff-'));
  const previous=process.env.DATA_DIR,background=process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND;process.env.DATA_DIR=directory;process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND='1';
  writeState('config',{tmdbApiKey:'fixture',isConfigured:true});
  const original=SmartRecommendationEngine.prototype.getDynamicSections;
  const trending=TmdbClient.prototype.getTrending,movies=TmdbClient.prototype.getPopularMovies,tv=TmdbClient.prototype.getPopularTv;
  SmartRecommendationEngine.prototype.getDynamicSections=async()=>{await new Promise(resolve=>setTimeout(resolve,5100));return [{id:'recommended-for-you',title:'For You',items:[{id:'tmdb-movie-1',tmdbId:1,type:'Movie',title:'Prepared',genres:[],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const}]}];};
  TmdbClient.prototype.getTrending=async()=>[];TmdbClient.prototype.getPopularMovies=async()=>[];TmdbClient.prototype.getPopularTv=async()=>[];
  try {
    const {buildHome}=await import('@/services/home/handler');const {HttpRequest}=await import('@/http');
    const result=await(await buildHome(new HttpRequest('http://localhost/api/home?userId=fixture'))).json();
    assert.ok(result.sections.some((row:{id:string})=>row.id==='recommended-for-you'));
  } finally {
    SmartRecommendationEngine.prototype.getDynamicSections=original;TmdbClient.prototype.getTrending=trending;TmdbClient.prototype.getPopularMovies=movies;TmdbClient.prototype.getPopularTv=tv;
    closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;if(background===undefined)delete process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND;else process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND=background;
    await rm(directory,{recursive:true,force:true});
  }
});
