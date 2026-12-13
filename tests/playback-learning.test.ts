import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { ensureNativeMediaTables } from '@/lib/native-media';
import { saveMediaEngineSettings } from '@/lib/media-settings';
import { stateDatabase, closeStateDatabases } from '@/state/database';

test('native file aliases share an item session and seeking to the end does not mark it watched', async () => {
  const directory=await mkdtemp(join(tmpdir(),'homestream-playback-learning-')), previous=process.env.DATA_DIR;
  process.env.DATA_DIR=directory;
  const file=join(directory,'fixture.mp4');await writeFile(file,Buffer.alloc(32));
  saveMediaEngineSettings({mediaEngine:'native',libraries:[{id:'learning-library',name:'Learning fixture',type:'movie',paths:[directory],enabled:true,scanIntervalMinutes:0,preferNfo:true,autoDownloadArtwork:false}]});
  ensureNativeMediaTables();const db=stateDatabase(),now=new Date().toISOString();
  db.prepare(`INSERT INTO native_media_items(id,type,title,library_id,created_at,updated_at) VALUES('nat-m-learning','Movie','Learning fixture','learning-library',?,?)`).run(now,now);
  db.prepare(`INSERT INTO native_media_files(id,item_id,file_path,file_size,library_id,source_revision,duration_ticks,streams_json,chapters_json,updated_at)
    VALUES('nat-f-learning','nat-m-learning',?,32,'learning-library',1,1000000000,'[]','[]',?)`).run(file,now);
  const app=createApp(),started=Date.now()-300000;
  const report=async(seconds:number,at:number)=>{
    const response=await app.inject({method:'POST',url:'/api/v1/playback/progress',headers:{origin:'http://localhost',host:'localhost'},payload:{userId:'learning-profile',itemId:'nat-f-learning',sessionId:'file-session',positionTicks:seconds*10000000,isPaused:false,recordedAt:started+at*1000}});
    assert.equal(response.statusCode,200,response.body);
  };
  try {
    await report(0,0);await report(99,1);
    const history=()=>db.prepare('SELECT played,position_ticks FROM native_watch_history WHERE profile_id=? AND item_id=?').get('learning-profile','nat-m-learning');
    assert.equal(history()?.played,0);
    await report(0,2);
    for(let seconds=10;seconds<=100;seconds+=10)await report(seconds,seconds+2);
    assert.equal(history()?.played,1);
    const session=db.prepare('SELECT playable_id,completed,watch_seconds FROM recommendation_playback_sessions WHERE profile_id=?').get('learning-profile');
    assert.equal(session?.playable_id,'nat-m-learning');assert.equal(session?.completed,1);assert.equal(session?.watch_seconds,100);
  } finally {await app.close();closeStateDatabases();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;await rm(directory,{recursive:true,force:true});}
});
