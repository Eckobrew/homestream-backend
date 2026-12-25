import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { copySeekOrigin, probeCopySeekOrigin } from '../src/lib/copy-seek-origin';
import { startNativeHlsTranscode, stopNativeStreamSession } from '../src/lib/native-transcode';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { closeStateDatabases } from '../src/state/database';
import type { NativeMediaFileRow } from '../src/lib/native-media';
import { offsetSubtitleVtt } from '../src/lib/subtitle-vtt';

test('copied seek origin uses the real preceding keyframe, rejecting incomplete probe data', () => {
  assert.equal(copySeekOrigin('{"packets":[{"pts_time":"643.601","flags":"K__"}]}', 645), 643.601);
  for (const json of ['{}','{"packets":[{"pts_time":"NaN","flags":"K"}]}','{"packets":[{"pts_time":"644","flags":"___"}]}','{"packets":[{"pts_time":"646","flags":"K"}]}']) assert.equal(copySeekOrigin(json,645),undefined);
});

test('real long-GOP seek retains pre-roll and captions must use that earlier source origin', async () => {
  const parent=path.join(process.cwd(),'../test-results');fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'subtitle-copy-seek-'));
  const previous=process.env.DATA_DIR; process.env.DATA_DIR=dir;
  let sessionId: string | undefined;
  try {
    const file=path.join(dir,'fixture.mkv');
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=64x48:r=24:d=8','-c:v','libx264','-threads','1','-g','96','-keyint_min','96','-sc_threshold','0','-bf','0',file],{timeout:20000});
    const origin=await probeCopySeekOrigin(file,5);
    assert.equal(origin,4);
    saveMediaEngineSettings({hwAccel:'none',hdrToneMapping:false,transcodeTempDir:path.join(dir,'hls')});
    const session=await startNativeHlsTranscode({ file: {id:'timeline',item_id:'timeline-item',file_path:file,video_codec:'h264',has_hdr:0,source_revision:1} as unknown as NativeMediaFileRow, title:'Timeline fixture',profileId:'fixture',startSeconds:5,copyVideo:true });
    sessionId=session.id;
    assert.equal(session.videoCodec,'copy');
    assert.equal(session.sourceStartSeconds,4,'session metadata must expose retained keyframe pre-roll');
    const vtt='WEBVTT\n\n00:00:05.500 --> 00:00:06.500\nA line timed to the source.\n';
    const shifted=offsetSubtitleVtt(vtt,origin!);
    assert.match(shifted,/00:00:01.500 --> 00:00:02.500/);
    assert.equal(origin!+1.5,5.5,'caption and video retain the same source timestamp');
    assert.notEqual(offsetSubtitleVtt(vtt,5),shifted,'the requested seek is not the copied video origin');
  } finally {
    if(sessionId)stopNativeStreamSession(sessionId);
    closeStateDatabases();
    if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
