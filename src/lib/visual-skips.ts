import { stateDatabase } from '@/state/database';
import type { SkipSegment } from '@/types';
import { runAnalysisTool } from './media-analysis-process';
import { getAnalysisHardwarePlan, recordAnalysisFrames, disableAnalysisHardware, analysisCancelled } from './analysis-hardware';

export const VISUAL_SKIP_VERSION = 'visual-skips-v2';
export type IdleAnalysis = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
export type VisualFile = { id: string; file_path: string; duration_ticks: number; streams_json?: string };
export type Word = { text: string; confidence: number; x: number; y: number; width: number; height: number; line: string };
export type FrameEvidence = { time: number; width: number; height: number; dark: number; uniform: number; contrast: number; saturation: number; words: Word[] };
export type VisualCandidate = { segment: SkipSegment; confidence: number; method: 'title-text' | 'visual-credits'; automatic: boolean };
type Image = { width: number; height: number; data: Buffer; image: Buffer };

export function parsePgmImages(buffer: Buffer): Image[] {
  const result: Image[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const token = () => {
      while (offset < buffer.length) {
        if (buffer[offset] === 35) { while (offset < buffer.length && buffer[offset] !== 10) offset++; }
        else if (buffer[offset] <= 32) offset++;
        else break;
      }
      const first = offset;
      while (offset < buffer.length && buffer[offset] > 32) offset++;
      return buffer.toString('ascii', first, offset);
    };
    const start = offset;
    if (token() !== 'P5') throw new Error('Invalid frame stream');
    const width = Number(token()), height = Number(token()), max = Number(token());
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 2_000_000 || max !== 255) throw new Error('Invalid frame dimensions');
    if (buffer[offset] === 13 && buffer[offset + 1] === 10) offset += 2; else offset++;
    const end = offset + width * height;
    if (end > buffer.length) throw new Error('Incomplete frame');
    result.push({ width, height, data: buffer.subarray(offset, end), image: buffer.subarray(start, end) });
    offset = end;
  }
  return result;
}

export function frameStatistics(data: Buffer): Pick<FrameEvidence, 'dark' | 'uniform' | 'contrast'> {
  const histogram = new Uint32Array(32);
  let dark = 0, low = 255, high = 0;
  for (const value of data) { histogram[value >>> 3]++; if (value < 45) dark++; low = Math.min(low, value); high = Math.max(high, value); }
  return { dark: dark / data.length, uniform: Math.max(...histogram) / data.length, contrast: (high - low) / 255 };
}

export function parseOcrTsv(tsv: string): Word[] {
  const result: Word[] = [];
  for (const line of tsv.split('\n').slice(1)) {
    const c = line.split('\t');
    if (c[0] !== '5' || c.length < 12) continue;
    const word = { text: c.slice(11).join(' ').trim(), confidence: Number(c[10]), x: Number(c[6]), y: Number(c[7]), width: Number(c[8]), height: Number(c[9]), line: c.slice(1, 5).join(':') };
    if (word.text && word.confidence >= 40 && [word.x, word.y, word.width, word.height].every(Number.isFinite)) result.push(word);
  }
  return result;
}

function text(value: string) { return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }
export function titleVisible(frame: FrameEvidence, title: string): boolean {
  const target = text(title.replace(/\s*\(\d{4}\)\s*$/, ''));
  if (target.length < 3) return false;
  // Exclude subtitle-sized text and lower-screen dialogue captions.
  const words = frame.words.filter(word => word.height >= frame.height * 0.045 && word.y + word.height / 2 < frame.height * 0.85 && word.confidence >= 65);
  const normalized = words.map(word => text(word.text)).join('');
  if (!normalized.includes(target)) return false;
  const relevant = words.filter(word => target.includes(text(word.text)) || text(word.text).includes(target));
  return relevant.length > 0 && relevant.reduce((sum, word) => sum + word.width, 0) >= frame.width * 0.16;
}

export function creditVisible(frame: FrameEvidence): boolean {
  if (frame.contrast < 0.12 || !((frame.dark >= 0.72) || (frame.uniform >= 0.70 && frame.saturation < 35))) return false;
  const words = frame.words.filter(word => word.confidence >= 55 && word.height >= 3 && word.y < frame.height * 0.82);
  if (words.length < 3) return false;
  const lines = new Set(words.map(word => word.line));
  const roles = /\b(?:director|producer|production|cast|starring|editor|costume|cinematography|copyright|executive|written|screenplay|sound|music|supervisor|coordinator|assistant|designer|special thanks)\b/i;
  return lines.size >= 2 && (roles.test(words.map(word => word.text).join(' ')) || (words.length >= 12 && lines.size >= 4));
}

export function titleCandidates(frames: FrameEvidence[], title: string): VisualCandidate[] {
  const groups: FrameEvidence[][] = [];
  let group: FrameEvidence[] | undefined;
  for (const frame of frames) {
    if (!titleVisible(frame,title)) { group = undefined; continue; }
    if (group && frame.time - group.at(-1)!.time <= 1.1) group.push(frame); else groups.push([frame]);
    group = groups.at(-1);
  }
  return groups.filter(group => group.length >= 2 && group.at(-1)!.time - group[0].time >= 0.5 && group.at(-1)!.time - group[0].time <= 30)
    .map(group => ({ segment: {type:'intro' as const,startSeconds:group[0].time,endSeconds:group.at(-1)!.time + 0.25}, confidence:0.95, method:'title-text' as const, automatic:true }));
}

export function creditCandidates(frames: FrameEvidence[], duration: number): VisualCandidate[] {
  const groups: FrameEvidence[][] = [];
  let group: FrameEvidence[] | undefined;
  for (const frame of frames.filter(frame => frame.time >= duration * 0.7)) {
    if (!creditVisible(frame)) { group = undefined; continue; }
    if (group && frame.time - group.at(-1)!.time <= 5) group.push(frame); else groups.push([frame]);
    group = groups.at(-1);
  }
  return groups.filter(group => group.length >= 3 && group.at(-1)!.time - group[0].time >= 8).map(group => ({
    segment: {type:'credits' as const,startSeconds:group[0].time,
      endSeconds:Math.min(duration,group.at(-1)!.time + 0.25)},
    confidence:0.94, method:'visual-credits' as const, automatic:true,
  }));
}

export async function sampleVisualFrames(file: VisualFile, start: number, seconds: number, dense: boolean, run: IdleAnalysis) {
  const interval = Math.max(2,Math.ceil(seconds / 300));
  const plan = await getAnalysisHardwarePlan(file,run);
  const execute = async (hardware: boolean) => {
    const scale = hardware && plan ? plan.scaleFilter : 'scale=512:288:force_original_aspect_ratio=decrease';
    const args = ['-nostdin','-v','info',...(hardware && plan ? plan.inputArgs : []),'-threads','1', ...(dense ? [] : ['-skip_frame','nokey']), '-ss',String(start),'-i',file.file_path,'-t',String(seconds),'-map','0:v:0','-an','-sn','-dn','-filter_threads','1',
      '-vf',`trim=duration=${seconds},${dense ? 'fps=2' : `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval})'`},${scale},format=yuv420p,signalstats,metadata=mode=print:key=lavfi.signalstats.SATAVG,format=gray,showinfo`,
      '-threads','1','-fps_mode','vfr','-c:v','pgm','-f','image2pipe','pipe:1'];
    const result = await run(signal => runAnalysisTool('ffmpeg', args, signal));
    const images = parsePgmImages(result.stdout);
    const times = [...result.stderr.matchAll(/\bn:\s*\d+\s+pts:.*?pts_time:([\d.e+-]+)/g)].map(match => start + Number(match[1]));
    const saturations = [...result.stderr.matchAll(/lavfi\.signalstats\.SATAVG=([\d.]+)/g)].map(match => Number(match[1]));
    if (images.length !== times.length) throw new Error(`Frame timestamps do not match sampled images (${images.length} images, ${times.length} timestamps)`);
    recordAnalysisFrames(hardware,images.length);
    return images.map((image, index) => ({ ...image, time:times[index], saturation:saturations[index] ?? 255 }));
  };
  if (plan) {
    let frames: Awaited<ReturnType<typeof execute>>;
    try { frames = await execute(true); }
    catch (error) {
      if (analysisCancelled(error)) throw error;
      disableAnalysisHardware(plan);
      console.warn('GPU frame analysis unavailable for this format; using software decoding.');
      return execute(false);
    }
    if (frames.length) return frames;
    // An empty end-of-file window can be legitimate. Only disable the GPU if
    // software finds frames that the hardware path silently failed to return.
    const software = await execute(false);
    if (software.length) disableAnalysisHardware(plan);
    return software;
  }
  return execute(false);
}

async function ocr(image: Buffer, run: IdleAnalysis): Promise<Word[]> {
  const frame = parsePgmImages(image)[0];
  let min = 255, max = 0, sum = 0;
  for (const value of frame.data) { min = Math.min(min,value); max = Math.max(max,value); sum += value; }
  const pixels = Buffer.alloc(frame.data.length);
  const invert = sum / frame.data.length < 128;
  for (let i = 0; i < pixels.length; i++) {
    const value = Math.round((frame.data[i] - min) * 255 / Math.max(1,max - min));
    pixels[i] = invert ? 255 - value : value;
  }
  const prepared = Buffer.concat([Buffer.from(`P5\n${frame.width} ${frame.height}\n255\n`),pixels]);
  const result = await run(signal => runAnalysisTool('tesseract', ['stdin','stdout','-l','eng','--psm','11','tsv'], signal, prepared, {timeout:15000,maxOutput:1_000_000}));
  return parseOcrTsv(result.stdout.toString());
}

const initializedVisualEvidenceDbs = new WeakSet<ReturnType<typeof stateDatabase>>();

export async function visualEvidence(file: VisualFile, identity: string, start: number, seconds: number, mode: 'title' | 'credits' | 'refine' | 'credits-refine', run: IdleAnalysis): Promise<FrameEvidence[]> {
  const db = stateDatabase();
  if (!initializedVisualEvidenceDbs.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_visual_evidence (file_id TEXT NOT NULL,window_start REAL NOT NULL,seconds REAL NOT NULL,mode TEXT NOT NULL,
      identity TEXT NOT NULL,evidence_json TEXT NOT NULL,PRIMARY KEY(file_id,window_start,seconds,mode));`);
    initializedVisualEvidenceDbs.add(db);
  }
  const key = JSON.stringify([VISUAL_SKIP_VERSION,identity]);
  const cached = db.prepare('SELECT evidence_json FROM native_visual_evidence WHERE file_id=? AND window_start=? AND seconds=? AND mode=? AND identity=?').get(file.id,start,seconds,mode,key);
  if (cached) { try { const parsed = JSON.parse(String(cached.evidence_json)); if (Array.isArray(parsed) && parsed.every(frame => Number.isFinite(frame.time) && Array.isArray(frame.words))) return parsed; } catch {} }
  const frames = await sampleVisualFrames(file,start,seconds,mode === 'refine' || mode === 'credits-refine',run);
  const evidence: FrameEvidence[] = [];
  for (const frame of frames) {
    const stats = frameStatistics(frame.data);
    const eligible = !mode.startsWith('credits') || (stats.contrast >= 0.12 && (stats.dark >= 0.72 || (stats.uniform >= 0.70 && frame.saturation < 35)));
    evidence.push({time:frame.time,width:frame.width,height:frame.height,saturation:frame.saturation,...stats,words:eligible ? await ocr(frame.image,run) : []});
  }
  db.prepare(`INSERT INTO native_visual_evidence VALUES(?,?,?,?,?,?) ON CONFLICT(file_id,window_start,seconds,mode)
    DO UPDATE SET identity=excluded.identity,evidence_json=excluded.evidence_json`).run(file.id,start,seconds,mode,key,JSON.stringify(evidence));
  return evidence;
}

export async function detectVisualSkips(file: VisualFile, identity: string, title: string | undefined, findIntro: boolean, findCredits: boolean, movie: boolean, run: IdleAnalysis): Promise<VisualCandidate[]> {
  const duration = file.duration_ticks / 10_000_000;
  const results: VisualCandidate[] = [];
  if (findIntro && title && duration >= 30) {
    const opening = await visualEvidence(file,identity,0,Math.min(600,duration * 0.25),'title',run);
    const hits = opening.filter(frame => titleVisible(frame,title));
    const checked: number[] = [];
    for (const hit of hits) {
      if (checked.some(time => Math.abs(time - hit.time) < 8)) continue;
      checked.push(hit.time);
      const start = Math.max(0,hit.time - 3), seconds = Math.min(12,duration - start);
      const refined = await visualEvidence(file,identity,start,seconds,'refine',run);
      const candidates = titleCandidates(refined,title);
      results.push(...candidates);
      if (!candidates.length) results.push({segment:{type:'intro',startSeconds:hit.time,endSeconds:Math.min(duration,hit.time + 1)},confidence:0.8,method:'title-text',automatic:false});
      if (results.filter(result => result.automatic).length) break;
    }
  }
  if (findCredits && duration >= 60) {
    const seconds = Math.min(movie ? 900 : 300,duration * 0.3), start = duration - seconds;
    let ending = await visualEvidence(file,identity,start,seconds,'credits',run);
    // Static credit cards can have very long GOPs. Fill promising gaps instead
    // of mistaking sparse keyframes for evidence that no credits are present.
    const gaps = ending.slice(1).map((frame,index) => ({before:ending[index],after:frame}))
      .filter(gap => gap.after.time - gap.before.time > 6 && (gap.before.dark > 0.72 || gap.after.dark > 0.72 || gap.before.uniform > 0.7 || gap.after.uniform > 0.7))
      .sort((a,b) => b.after.time - a.after.time);
    let budget = 90;
    for (const gap of gaps) {
      const span = Math.min(budget,gap.after.time - gap.before.time);
      if (span < 1) break;
      const frames = await visualEvidence(file,identity,gap.after.time - span,span,'credits-refine',run);
      ending = [...ending,...frames]; budget -= span;
    }
    ending.sort((a,b)=>a.time-b.time);
    for (const candidate of creditCandidates(ending,duration)) {
      const endStart = Math.max(0,candidate.segment.endSeconds - 3);
      const endFrames = await visualEvidence(file,identity,endStart,Math.min(6,duration - endStart),'refine',run);
      // Stop at the first non-credit frame after this run, preserving a stinger.
      let lastCredit: FrameEvidence | undefined;
      for (const frame of endFrames) {
        if (creditVisible(frame)) lastCredit = frame;
        else if (lastCredit) break;
      }
      if (lastCredit) candidate.segment.endSeconds = duration - lastCredit.time <= 0.5 ? duration : Math.min(duration,lastCredit.time + 0.25);
      results.push(candidate);
    }
  }
  return results;
}

export function parseSilences(stderr: string, offset: number, windowEnd: number): Array<{start: number; end: number}> {
  const intervals: Array<{start:number;end:number}> = [];
  let start: number | undefined;
  for (const match of stderr.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    const time = offset + Number(match[2]);
    if (match[1] === 'start') start = Math.max(offset,time);
    else if (start !== undefined && time > start) { intervals.push({start,end:Math.min(windowEnd,time)}); start = undefined; }
  }
  if (start !== undefined && start < windowEnd) intervals.push({start,end:windowEnd});
  return intervals;
}

/** Never expand a skip into unverified dialogue: start moves later, end earlier. */
export function refineWithSilences(segment: SkipSegment, silences: Array<{start:number;end:number}>, radius = 1.5): SkipSegment {
  const start = silences.map(interval => Math.max(segment.startSeconds,interval.start)).filter(time => time >= segment.startSeconds && time - segment.startSeconds <= radius && silences.some(interval => time >= interval.start && time < interval.end));
  const end = silences.map(interval => Math.min(segment.endSeconds,interval.end)).filter(time => time <= segment.endSeconds && segment.endSeconds - time <= radius && silences.some(interval => time > interval.start && time <= interval.end));
  const adjusted = {...segment,startSeconds:start.length ? Math.min(...start) : segment.startSeconds,endSeconds:end.length ? Math.max(...end) : segment.endSeconds};
  return adjusted.endSeconds - adjusted.startSeconds >= 1 ? adjusted : segment;
}

export async function refineSkipSilence(file: VisualFile, segment: SkipSegment, run: IdleAnalysis): Promise<SkipSegment> {
  // Files without audio can still use visual detection.
  if (file.streams_json) {
    try {
      const parsed = JSON.parse(file.streams_json);
      if (Array.isArray(parsed) && !parsed.some((stream: {codec_type?:string}) => stream.codec_type === 'audio')) return segment;
    } catch {}
  }
  const silence: Array<{start:number;end:number}> = [];
  for (const boundary of [segment.startSeconds,segment.endSeconds]) {
    const start = Math.max(0,boundary - 2), seconds = Math.min(4,file.duration_ticks / 10_000_000 - start);
    const result = await run(signal => runAnalysisTool('ffmpeg',['-nostdin','-v','info','-threads','1','-ss',String(start),'-i',file.file_path,'-t',String(seconds),'-map','0:a:0','-vn','-sn','-filter_threads','1','-af','silencedetect=noise=-35dB:d=0.15','-f','null','-'],signal,undefined,{maxOutput:1000}));
    silence.push(...parseSilences(result.stderr,start,start + seconds));
  }
  return refineWithSilences(segment,silence);
}
