import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {tasteGroups,embedding,semanticText,semanticSupport,cosine} from '@/lib/recommendation-semantic';
import {loadSemanticModel,MODEL_REVISION,type TextEncoder} from '@/lib/semantic-model';
import {closeStateDatabases} from '@/state/database';
import {recommendationSignals} from '@/lib/recommendation-signals';
import type {MediaItem} from '@/types';
const directory=mkdtempSync(join(tmpdir(),'recommendation-semantic-'));const previous=process.env.DATA_DIR;process.env.DATA_DIR=directory;
after(()=>{closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;rmSync(directory,{recursive:true,force:true});});
const item:MediaItem={id:'tmdb-movie-1',tmdbId:1,title:'Film',type:'Movie',genres:['Drama'],overview:'A detective investigates a mysterious disappearance in an isolated town.',posterUrl:'',backdropUrl:'',source:'tmdb',status:'not_requested'};
test('taste groups retain separate interests and do not mix profile inputs',()=>{
 const a=tasteGroups([[1,0,0],[0.99,0.01,0],[0,1,0],[0,0,1]]);assert.equal(a.length,3);
 assert.ok(a.some(v=>cosine(v,[0,0,1])>0.99));assert.deepEqual(tasteGroups([[0,1,0]]),[[0,1,0]]);
 assert.deepEqual(tasteGroups([]),[]);
});
test('embeddings reuse identical text but recompute for changed metadata or model version',async()=>{
 let calls=0;const encoder:TextEncoder={version:'fixture-v1',encode:async()=>{calls++;return [1,...Array(383).fill(0)];},close:async()=>{}};
 await embedding(item,encoder);await embedding({...item,title:'Different display title'},encoder);assert.equal(calls,1);
 await embedding({...item,overview:item.overview+' A new clue emerges.'},encoder);assert.equal(calls,2);
 await embedding(item,{...encoder,version:'fixture-v2'});assert.equal(calls,3);
 assert.equal(semanticText({...item,overview:''}),'');
});
test('model loading is local-only, integrity checked, and unavailable models preserve fallback ranking',async()=>{
 writeFileSync(join(directory,'manifest.json'),JSON.stringify({revision:MODEL_REVISION,files:{'tokenizer.json':'incorrect'}}));writeFileSync(join(directory,'tokenizer.json'),'{}');
 await assert.rejects(loadSemanticModel(directory),/integrity/);
 process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND='1';process.env.SEMANTIC_MODEL_DIR=directory;
 try{assert.equal((await semanticSupport([item],recommendationSignals('viewer'),'viewer')).size,0);}finally{delete process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND;delete process.env.SEMANTIC_MODEL_DIR;}
 const {recommendationDiagnostics}=await import('@/lib/recommendation-observability');
 const metrics=(await recommendationDiagnostics()).metrics as Array<{kind:string;outcome:string;samples:number}>;
 assert.ok(metrics.some(m=>m.kind==='minilm:encode'&&m.outcome==='computed'&&m.samples>=3));
 assert.ok(metrics.some(m=>m.kind==='minilm'&&m.outcome==='failed'&&m.samples>=1));
});
test('embeddings persist for 7 days and warmSemanticStep is safe when idle',async()=>{
 const {stateDatabase}=await import('@/state/database');
 const {warmSemanticStep,clearSemanticCatchup}=await import('@/lib/recommendation-semantic');
 clearSemanticCatchup();
 const row=stateDatabase().prepare('SELECT MAX(expires) exp FROM recommendation_embeddings').get() as {exp:number};
 assert.ok(row.exp > Date.now() + 6*86400000);
 assert.equal(await warmSemanticStep(8), 0);
});
