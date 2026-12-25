import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analysisHardwareMetrics, createAnalysisHardwarePlan, parseVaapiDecodeProfiles } from '../src/lib/analysis-hardware';
import { sampleVisualFrames } from '../src/lib/visual-skips';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { closeStateDatabases } from '../src/state/database';
import { runAnalysisTool } from '../src/lib/media-analysis-process';

const caps = ['VAProfileH264High','VAProfileHEVCMain','VAProfileMPEG2Main','VAProfileVP8Version0_3'];
const file = (video: Record<string,unknown> = {}) => ({streams_json:JSON.stringify([{codec_type:'video',codec_name:'h264',profile:'High',pix_fmt:'yuv420p',width:1920,height:1080,...video}])});

test('analysis uses hardware decoding and resizes before downloading the small image', () => {
  const plan = createAnalysisHardwarePlan(file(),caps,'/dev/dri/renderD128');
  assert.ok(plan);
  assert.ok(plan.inputArgs.includes('-hwaccel_output_format'));
  assert.match(plan.scaleFilter,/^scale_vaapi=.*512.*288.*hwdownload/);
  assert.doesNotMatch(plan.scaleFilter,/hwupload/);
});

test('an encode-capable device is insufficient without the matching decode profile', () => {
  assert.deepEqual(parseVaapiDecodeProfiles('VAProfileHEVCMain : VAEntrypointEncSlice\nVAProfileH264High : VAEntrypointVLD'),['VAProfileH264High']);
  assert.equal(createAnalysisHardwarePlan(file({codec_name:'hevc',profile:'Main'}),['VAProfileH264High'],'gpu'),null);
  assert.equal(createAnalysisHardwarePlan(file({codec_name:'hevc',profile:'Main 10',pix_fmt:'yuv420p10le'}),caps,'gpu'),null);
  assert.ok(createAnalysisHardwarePlan(file({codec_name:'hevc',profile:'Main 10',pix_fmt:'yuv420p10le'}),['VAProfileHEVCMain10'],'gpu'));
});

test('unhandled formats and geometry stay on software while supported older codecs use the GPU', () => {
  for (const video of [{width:0},{width:20000},{codec_name:'av1'},{profile:'High 4:4:4 Predictive'}, {pix_fmt:'yuv422p'}, {sample_aspect_ratio:'16:15'}]) {
    assert.equal(createAnalysisHardwarePlan(file(video),caps,'gpu'),null);
  }
  assert.ok(createAnalysisHardwarePlan(file({codec_name:'vp8',profile:undefined}),caps,'gpu'));
  assert.ok(createAnalysisHardwarePlan(file({codec_name:'mpeg2video',profile:'Main'}),caps,'gpu'));
});

test('failed or silently empty GPU attempts return real CPU frames and back off', {skip:process.platform!=='linux',timeout:20000}, async () => {
  const directory = mkdtempSync(join(tmpdir(),'homestream-analysis-gpu-'));
  const previousPath=process.env.PATH;
  process.env.DATA_DIR=directory;
  try {
    const video=join(directory,'fixture.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=24:d=3','-c:v','libx264','-threads','1','-preset','ultrafast','-g','24','-pix_fmt','yuv420p',video]);
    const node=join(directory,'missing-gpu-device');writeFileSync(node,'');
    const vainfo=join(directory,'vainfo');
    writeFileSync(vainfo,"#!/bin/sh\nprintf 'VAProfileH264High : VAEntrypointVLD\\n'\n");chmodSync(vainfo,0o755);
    process.env.PATH=directory+':'+previousPath;
    saveMediaEngineSettings({hwAccel:'vaapi',vaapiDevice:node});
    const source={id:'fixture',file_path:video,duration_ticks:30000000,...file({width:320,height:180,profile:'Constrained Baseline'})};
    const before=analysisHardwareMetrics();
    const frames=await sampleVisualFrames(source,0,2,false,work=>work(new AbortController().signal));
    assert.ok(frames.length);
    assert.ok(frames[0].data.some(value=>value>150));
    assert.equal(analysisHardwareMetrics().fallbacks,before.fallbacks+1);
    await sampleVisualFrames(source,0,1,true,work=>work(new AbortController().signal));
    assert.equal(analysisHardwareMetrics().fallbacks,before.fallbacks+1,'the failed codec/device should not be retried immediately');
    // A driver can also exit successfully without yielding any frames.
    const emptyDevice=join(directory,'empty-gpu-device');writeFileSync(emptyDevice,'');
    const ffmpeg=join(directory,'ffmpeg');
    writeFileSync(ffmpeg,'#!/bin/sh\nfor argument in "$@"; do\n if [ "$argument" = "-hwaccel" ]; then exit 0; fi\ndone\nexec /usr/bin/ffmpeg "$@"\n');chmodSync(ffmpeg,0o755);
    saveMediaEngineSettings({vaapiDevice:emptyDevice});
    const recovered=await sampleVisualFrames(source,0,2,false,work=>work(new AbortController().signal));
    assert.ok(recovered.length,'silently empty GPU output must not become cached evidence');
    assert.equal(analysisHardwareMetrics().fallbacks,before.fallbacks+2);
  } finally {process.env.PATH=previousPath;closeStateDatabases();rmSync(directory,{recursive:true,force:true});}
});

test('actual VA-API produces sampled frames and identical timeline positions', {skip:process.env.HOMESTREAM_TEST_VAAPI!=='1',timeout:30000}, async () => {
  const directory=mkdtempSync(join(tmpdir(),'homestream-analysis-vaapi-'));
  process.env.DATA_DIR=directory;
  try {
    const video=join(directory,'fixture.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=black:s=320x180:r=24:d=6','-vf',"drawtext=text='GPU CAPTIONS':fontsize=24:fontcolor=white:x=20:y=60",'-c:v','libx264','-threads','1','-g','24','-pix_fmt','yuv420p',video]);
    const source={id:'fixture',file_path:video,duration_ticks:60000000,...file({width:320,height:180})};
    saveMediaEngineSettings({hwAccel:'vaapi',vaapiDevice:process.env.HOMESTREAM_TEST_VAAPI_DEVICE||'/dev/dri/renderD128'});
    const run=<T>(work:(signal:AbortSignal)=>Promise<T>)=>work(new AbortController().signal);
    const before=analysisHardwareMetrics();
    const hardware=await sampleVisualFrames(source,1,3,true,run);
    assert.equal(analysisHardwareMetrics().hardwareJobs,before.hardwareJobs+1,'GPU path must actually succeed, not fall back');
    saveMediaEngineSettings({hwAccel:'none'});
    const software=await sampleVisualFrames(source,1,3,true,run);
    assert.deepEqual(hardware.map(frame=>frame.time),software.map(frame=>frame.time));
    assert.deepEqual(hardware.map(frame=>[frame.width,frame.height]),software.map(frame=>[frame.width,frame.height]));
    assert.ok(hardware.every(frame=>frame.data.some(value=>value>150)));
    const image=hardware[0];
    const ocr=await runAnalysisTool('tesseract',['stdin','stdout','-l','eng','--psm','11'],new AbortController().signal,
      Buffer.concat([Buffer.from(`P5\n${image.width} ${image.height}\n255\n`),image.data]));
    assert.match(ocr.stdout.toString(),/GPU CAPTIONS/i);
    saveMediaEngineSettings({hwAccel:'vaapi'});
    const sparseHardware=await sampleVisualFrames(source,1,3,false,run);
    assert.equal(analysisHardwareMetrics().hardwareJobs,before.hardwareJobs+2);
    saveMediaEngineSettings({hwAccel:'none'});
    const sparseSoftware=await sampleVisualFrames(source,1,3,false,run);
    assert.deepEqual(sparseHardware.map(frame=>frame.time),sparseSoftware.map(frame=>frame.time));
  } finally {closeStateDatabases();rmSync(directory,{recursive:true,force:true});}
});
