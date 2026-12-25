import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { creditCandidates, creditVisible, detectVisualSkips, parsePgmImages, parseSilences, refineWithSilences, titleCandidates, titleVisible, type FrameEvidence } from '../src/lib/visual-skips';
import { runAnalysisTool } from '../src/lib/media-analysis-process';
import { closeStateDatabases } from '../src/state/database';
import { introAnalysisBusy } from '../src/lib/intro-fingerprints';
import { upsertPlaybackSession } from '../src/lib/playback-sessions';

test('direct-play sessions also hold background analysis until playback stops', () => {
  const session = {deviceId:'direct-analysis-test',deviceName:'Direct player',deviceType:'web' as const,profileId:'viewer',mediaId:'movie',mediaType:'video' as const,
    title:'Movie',subtitle:'',artworkUrl:'',isPlaying:true,positionMs:0,durationMs:120000,canSeek:true,canSkipNext:false,canSkipPrev:false};
  upsertPlaybackSession(session);
  assert.equal(introAnalysisBusy(),true);
  upsertPlaybackSession({...session,isStopped:true});
  assert.equal(introAnalysisBusy(),false);
});

const frame = (time: number): FrameEvidence => ({time,width:512,height:288,dark:0.95,uniform:0.9,contrast:1,saturation:0,words:[
  {text:'Executive',confidence:95,x:100,y:40,width:90,height:15,line:'1'},
  {text:'Producer',confidence:95,x:200,y:40,width:90,height:15,line:'1'},
  {text:'Jane',confidence:95,x:120,y:75,width:50,height:15,line:'2'},
  {text:'Example',confidence:95,x:190,y:75,width:70,height:15,line:'2'},
]});

test('visual credits need text and background evidence and preserve a post-credit scene', () => {
  assert.equal(creditVisible(frame(150)),true);
  assert.equal(creditVisible({...frame(150),dark:0.1,uniform:0.9,saturation:10}),true);
  assert.equal(creditVisible({...frame(150),dark:0.1,uniform:0.9,saturation:90}),false);
  assert.equal(creditVisible({...frame(150),words:[]}),false);
  assert.equal(creditVisible({...frame(150),words:frame(150).words.map(word => ({...word,y:260}))}),false);
  const samples = [150,153,156,159,162].map(frame);
  samples.push({...frame(165),words:[]},...([168,171,174,177].map(frame)));
  const found = creditCandidates(samples,200);
  assert.equal(found.length,2);
  assert.ok(found[0].segment.endSeconds < 165);
  assert.equal(found[1].segment.startSeconds,168);
  // A short unobserved tail must not be assumed to contain only credits.
  assert.ok(creditCandidates([184,187,190,193,196].map(frame),200)[0].segment.endSeconds < 197);
});

test('title-text detection excludes small dialogue captions and requires repeated frames', () => {
  const title = {...frame(10),words:[{text:'WILL',confidence:95,x:100,y:100,width:100,height:30,line:'1'}, {text:'TRENT',confidence:95,x:220,y:100,width:120,height:30,line:'1'}]};
  assert.equal(titleVisible(title,'Will Trent'),true);
  assert.equal(titleVisible({...title,words:title.words.map(word=>({...word,height:8,y:270}))},'Will Trent'),false);
  assert.equal(titleCandidates([title],'Will Trent').length,0);
  assert.equal(titleCandidates([title,{...title,time:10.5},{...title,time:11}],'Will Trent').length,1);
  assert.equal(titleVisible(title,'FROM'),false);
});

test('silence refinement never expands a skip into an unverified scene', () => {
  const segment = {type:'intro' as const,startSeconds:2.8,endSeconds:8.8};
  const intervals = parseSilences('silence_start: 1\nsilence_end: 2\nsilence_start: 6\nsilence_end: 6.5',2,10);
  assert.deepEqual(refineWithSilences(segment,intervals),{...segment,startSeconds:3,endSeconds:8.5});
  assert.deepEqual(refineWithSilences(segment,[{start:0,end:1},{start:10,end:11}]),segment);
});

test('PGM parsing preserves binary whitespace-valued pixels and rejects truncation', () => {
  const image=Buffer.concat([Buffer.from('P5\n2 2\n255\n'),Buffer.from([10,32,0,255])]);
  assert.deepEqual([...parsePgmImages(Buffer.concat([image,image]))[1].data],[10,32,0,255]);
  assert.throws(()=>parsePgmImages(image.subarray(0,image.length-1)),/Incomplete/);
});

test('analysis processes stop when aborted and bound tool output', {timeout:10000}, async () => {
  const controller = new AbortController();
  const pending=runAnalysisTool(process.execPath,['-e','setTimeout(()=>{},30000)'],controller.signal);
  setTimeout(()=>controller.abort(),50);
  await assert.rejects(pending,/cancelled/);
  await assert.rejects(runAnalysisTool(process.execPath,['-e','process.stdout.write(Buffer.alloc(10000))'],new AbortController().signal,undefined,{maxOutput:100}),/limit/);
});

const toolsAvailable = spawnSync('ffmpeg',['-version']).status===0 && spawnSync('tesseract',['--version']).status===0;
test('real OCR finds a title card and ending credits without skipping the following scene', {skip:!toolsAvailable,timeout:60000}, async () => {
  const directory=mkdtempSync(join(tmpdir(),'homestream-visual-skips-'));
  process.env.DATA_DIR=directory;
  try {
    const path=join(directory,'fixture.mp4'),credits=join(directory,'credits.txt');
    writeFileSync(credits,'Executive Producer\nJane Example\nMusic by\nExample Orchestra');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=gray:s=512x288:r=6:d=120','-vf',
      `drawtext=text='WILL TRENT':fontcolor=white:fontsize=42:x=(w-tw)/2:y=90:enable='between(t,6,10)',drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,90,114)',drawtext=textfile=${credits}:fontcolor=white:fontsize=20:line_spacing=8:x=100:y=60:enable='between(t,90,114)'`,
      '-c:v','libx264','-threads','1','-preset','ultrafast','-g','6','-pix_fmt','yuv420p',path]);
    const result=await detectVisualSkips({id:'fixture',file_path:path,duration_ticks:1200000000},'fixture-version','Will Trent',true,true,false,
      work=>work(new AbortController().signal));
    const intro=result.find(item=>item.segment.type==='intro' && item.automatic),ending=result.find(item=>item.segment.type==='credits' && item.automatic);
    assert.ok(intro,'no title card was detected');
    assert.ok(ending,'no ending credits were detected');
    assert.ok(intro.segment.startSeconds>=5.5 && intro.segment.endSeconds<=10.5);
    assert.ok(ending.segment.startSeconds>=89 && ending.segment.endSeconds<=114.5);
    // Reuse cached visual evidence with no decoder or OCR subprocess.
    const cached=await detectVisualSkips({id:'fixture',file_path:path,duration_ticks:1200000000},'fixture-version','Will Trent',true,true,false,
      async()=>{throw new Error('unexpected re-analysis');});
    assert.deepEqual(cached,result);
  } finally {closeStateDatabases();rmSync(directory,{recursive:true,force:true});}
});
