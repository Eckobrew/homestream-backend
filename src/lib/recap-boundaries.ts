import { stateDatabase } from '@/state/database';
import type { SkipSegment } from '@/types';
import { runAnalysisTool } from './media-analysis-process';
import { analysisCancelled, disableAnalysisHardware, getAnalysisHardwarePlan, recordAnalysisFrames } from './analysis-hardware';
import type { IdleAnalysis, VisualFile } from './visual-skips';

export const RECAP_BOUNDARY_VERSION = 'recap-black-frames-v1';
export const MIN_RECAP_SECONDS = 15;
export const MAX_RECAP_SECONDS = 120;
export const MIN_RECAP_BLACK_SECONDS = 2;
export type BlackFrame = { frame: number; time: number; percentage: number };
export type BlackRun = { start: number; end: number };
export type RecapAnchor = { start: number; end: number };
export type RecapBoundary = { end: number; method: 'chapter' | 'black' };

/** Read only the filter's dedicated stdout, never FFmpeg diagnostics or media tags. */
export function parseRecapBlackFrames(output: string, offset = 0): BlackFrame[] {
  const frames: BlackFrame[] = [];
  let header: { frame: number; time: number } | undefined;
  for (const line of output.split(/\r?\n/)) {
    const match = /^frame:(\d+)\s+pts:\s*-?\d+\s+pts_time:([-+\deE.]+)\s*$/.exec(line);
    if (match) {
      if (header) throw new Error('Missing black-frame percentage');
      header = { frame: Number(match[1]), time: offset + Number(match[2]) };
      continue;
    }
    const percentage = /^lavfi\.blackframe\.pblack=([\d.]+)\s*$/.exec(line);
    if (!percentage) { if (line.trim()) throw new Error('Unexpected black-frame metadata'); continue; }
    const value = Number(percentage[1]);
    const previous = frames.at(-1);
    if (!header || !Number.isFinite(header.time) || header.time < offset - 0.01 || !Number.isFinite(value) || value < 0 || value > 100 ||
        (previous ? header.frame !== previous.frame + 1 || header.time <= previous.time : header.frame !== 0)) throw new Error('Invalid black-frame sequence');
    frames.push({ ...header, percentage: value }); header = undefined;
  }
  if (header) throw new Error('Incomplete black-frame metadata');
  return frames;
}

/** Account for fixed borders/letterboxing before deciding whether a whole frame is black. */
export function recapBlackThreshold(frames: BlackFrame[]): number {
  if (!frames.length) return 85;
  const values = frames.map(frame => frame.percentage).sort((a, b) => a - b);
  const baseline = Math.min(30, values[Math.floor(values.length * 0.01)]);
  return Math.floor(baseline + (100 - baseline) * 0.85);
}

export function recapBlackRuns(frames: BlackFrame[], threshold = recapBlackThreshold(frames)): BlackRun[] {
  const runs: BlackRun[] = [];
  let first: BlackFrame | undefined, last: BlackFrame | undefined, count = 0;
  const finish = () => {
    if (first && last && count >= 2) {
      const interval = (last.time - first.time) / (count - 1);
      runs.push({ start: first.time, end: last.time + interval });
    }
    first = last = undefined; count = 0;
  };
  for (const frame of frames) {
    if (frame.percentage < threshold) { finish(); continue; }
    if (last && frame.frame !== last.frame + 1) finish();
    first ||= frame; last = frame; count++;
  }
  finish(); return runs;
}

export function recapEndLimit(start: number, duration: number, intros: SkipSegment[] = []): number {
  return Math.min(duration, start + MAX_RECAP_SECONDS,
    ...intros.filter(segment => segment.type === 'intro' && segment.startSeconds > start).map(segment => segment.startSeconds));
}

/** An intro caps a search; it is not itself evidence that the recap ends there. */
export function selectRecapBoundary(start: number, duration: number, evidence: {
  chapters?: number[]; intros?: SkipSegment[]; blackRuns?: BlackRun[]; after?: number; minimumBlackSeconds?: number;
}): RecapBoundary | undefined {
  const earliest = Math.max(start + MIN_RECAP_SECONDS, evidence.after ?? start);
  const latest = recapEndLimit(start, duration, evidence.intros);
  const chapter = evidence.chapters?.filter(time => Number.isFinite(time) && time >= earliest && time <= latest).sort((a, b) => a - b)[0];
  if (chapter !== undefined) return { end: chapter, method: 'chapter' };
  const run = evidence.blackRuns?.filter(run => Number.isFinite(run.start) && Number.isFinite(run.end) &&
    run.start >= earliest && run.start <= latest && run.end - run.start >= (evidence.minimumBlackSeconds ?? MIN_RECAP_BLACK_SECONDS) - 0.00001)
    .sort((a, b) => a.start - b.start)[0];
  return run ? { end: run.start, method: 'black' } : undefined;
}

const initializedRecapFramesDbs = new WeakSet<ReturnType<typeof stateDatabase>>();

/** Dense decoded-frame evidence, cached separately so subtitle/audio anchors share scans. */
export async function scanRecapBlackFrames(file: VisualFile, identity: string, start: number, end: number, run: IdleAnalysis): Promise<BlackFrame[]> {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 722) throw new Error('Invalid recap scan window');
  const db = stateDatabase();
  if (!initializedRecapFramesDbs.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_recap_black_frames (
      file_id TEXT NOT NULL,start REAL NOT NULL,end REAL NOT NULL,identity TEXT NOT NULL,frames_json TEXT NOT NULL,
      PRIMARY KEY(file_id,start,end))`);
    initializedRecapFramesDbs.add(db);
  }
  const key = JSON.stringify([RECAP_BOUNDARY_VERSION, identity]);
  const cached = db.prepare('SELECT frames_json FROM native_recap_black_frames WHERE file_id=? AND start=? AND end=? AND identity=?').get(file.id, start, end, key);
  if (cached) {
    try {
      const frames: BlackFrame[] = JSON.parse(String(cached.frames_json));
      if (Array.isArray(frames) && frames.length >= 2 && frames.at(-1)!.time >= end - 1 && frames.every((frame, index) => frame.frame === index && Number.isFinite(frame.time) &&
        frame.time >= start && frame.time <= end && Number.isFinite(frame.percentage) && frame.percentage >= 0 && frame.percentage <= 100 &&
        (!index || frame.time > frames[index - 1].time))) return frames;
    } catch { /* Recompute invalid evidence. */ }
  }
  const plan = await getAnalysisHardwarePlan(file, run);
  const execute = async (hardware: boolean) => {
    const scale = hardware && plan ? plan.scaleFilter : 'scale=512:288:force_original_aspect_ratio=decrease';
    const result = await run(signal => runAnalysisTool('ffmpeg', ['-nostdin', '-v', 'error', '-nostats',
      ...(hardware && plan ? plan.inputArgs : []), '-threads', '1', '-ss', String(start), '-i', file.file_path,
      '-t', String(end - start), '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-filter_threads', '1',
      '-vf', `trim=duration=${end - start},setpts=PTS-STARTPTS,${scale},format=yuv420p,blackframe=amount=0:threshold=32,metadata=mode=print:key=lavfi.blackframe.pblack:file=-`,
      '-threads', '1', '-f', 'null', '-'], signal, undefined, { timeout: 180000, maxOutput: 8_000_000 }));
    const frames = parseRecapBlackFrames(result.stdout.toString(), start);
    if (frames.length < 2 || frames.at(-1)!.time < end - 1) throw new Error('Incomplete recap video scan');
    recordAnalysisFrames(hardware, frames.length);
    return frames;
  };
  let frames: BlackFrame[];
  if (plan) {
    try { frames = await execute(true); }
    catch (error) { if (analysisCancelled(error)) throw error; disableAnalysisHardware(plan); frames = await execute(false); }
  } else frames = await execute(false);
  db.prepare(`INSERT INTO native_recap_black_frames VALUES(?,?,?,?,?) ON CONFLICT(file_id,start,end)
    DO UPDATE SET identity=excluded.identity,frames_json=excluded.frames_json`).run(file.id, start, end, key, JSON.stringify(frames));
  return frames;
}
