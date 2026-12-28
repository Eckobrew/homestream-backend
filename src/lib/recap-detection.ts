import fs from 'node:fs';
import path from 'node:path';
import { stateDatabase } from '@/state/database';
import { getMediaEngineSettings } from './media-settings';
import { runAnalysisTool } from './media-analysis-process';
import type { SkipSegment } from '@/types';
import type { IdleAnalysis } from './visual-skips';
import { MAX_RECAP_SECONDS, MIN_RECAP_BLACK_SECONDS, recapBlackRuns, recapEndLimit, scanRecapBlackFrames, selectRecapBoundary, RECAP_BOUNDARY_VERSION, type BlackRun, type RecapAnchor } from './recap-boundaries';

export const RECAP_DETECTOR_VERSION = `recap-dialogue-boundaries-v3-${RECAP_BOUNDARY_VERSION}`;
type Cue = { start: number; end: number; text: string };
type RecapFile = { id: string; file_path: string; source_revision: number; duration_ticks: number; streams_json?: string; chapters_json?: string };
export type RecapCandidate = { segment: SkipSegment; confidence: number; method: 'subtitle-black' | 'subtitle-chapter' | 'audio-black' };
export type RecapContext = { intros?: SkipSegment[]; chapterStarts?: number[]; audioAnchors?: RecapAnchor[] };
export type RecapEvidence = { intros?: SkipSegment[]; chapters?: number[]; blackRuns?: BlackRun[] };

export function recapCaptionCues(text: string): Cue[] {
  const seconds = (value: string) => value.replace(',', '.').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/).flatMap(block => {
    const lines = block.split('\n');
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) return [];
    const index = lines.findIndex(line => line.includes('-->'));
    const match = lines[index]?.match(/^\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}[.,]\d{3})(?:\s|$)/);
    if (!match) return [];
    const start = seconds(match[1]), end = seconds(match[2]);
    const value = lines.slice(index + 1).join(' ').replace(/<[^>]+>|\{[^}]*\}/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return Number.isFinite(start) && start >= 0 && end > start && value ? [{ start, end, text: value }] : [];
  }).sort((a, b) => a.start - b.start);
}

/** Keep the cue search inside the episode's opening analysis window, including after an intro. */
export function recapCueWindow(duration: number): number { return Math.min(600, duration * 0.25); }
export function findRecapCue(text: string, duration: number): Cue | undefined {
  return recapCaptionCues(text).find(cue => cue.start < recapCueWindow(duration) && [
    /^(?:previously(?:\s+on(?:\s+.+)?)?|last\s+time\s+on\s+.+)[.!…]*$/i,
    /^(?:précédemment|precedemment)(?:\s+dans\b.*)?[.!…]*$/i,
    /^(?:anteriormente|previamente)(?:\s+(?:en|em)\b.*)?[.!…]*$/i,
    /^(?:negli episodi precedenti|nelle puntate precedenti|precedentemente(?:\s+in\b.*)?)[.!…]*$/i,
    /^(?:bisher|zuvor)(?:\s+(?:bei|in)\b.*)?[.!…]*$/i,
    /^(?:i tidigare avsnitt|tidigare i|tidligere i|aikaisemmin)(?:\b.*)?[.!…]*$/i,
  ].some(pattern => pattern.test(cue.text.replace(/^[\[(]|[\])]$/g, '').replace(/^(?:announcer|narrator):\s*/i, '').trim())));
}

/** Black transitions need a nearby completed cue and a real gap, never ongoing dialogue. */
export function supportedRecapTransitions(cues: Cue[], runs: BlackRun[]): BlackRun[] {
  return runs.filter(run => {
    if (cues.some(cue => cue.start < run.start && cue.end > run.start)) return false;
    const before = cues.filter(cue => cue.end <= run.start).sort((a, b) => b.end - a.end)[0];
    const after = cues.find(cue => cue.start >= run.start);
    return before !== undefined && run.start - before.end <= 3 &&
      (!after || after.start - before.end >= 4) && (!after || after.start >= Math.min(run.end, run.start + 1));
  });
}

/** A caption gap is never proof. Require an authored chapter or a sustained black interval. */
export function recapCandidateFromCaptions(text: string, duration: number, evidence: RecapEvidence = {}): RecapCandidate | undefined {
  const cue = findRecapCue(text, duration);
  if (!cue) return;
  const boundary = selectRecapBoundary(cue.start, duration, { ...evidence, blackRuns: supportedRecapTransitions(recapCaptionCues(text), evidence.blackRuns || []), minimumBlackSeconds: 1 });
  return boundary ? { segment: { type: 'recap', startSeconds: cue.start, endSeconds: Number(boundary.end.toFixed(3)) },
    confidence: 0.89, method: boundary.method === 'black' ? 'subtitle-black' : 'subtitle-chapter' } : undefined;
}

export function recapCandidateFromAudio(anchor: RecapAnchor, duration: number, evidence: RecapEvidence): RecapCandidate | undefined {
  if (!Number.isFinite(anchor.start) || !Number.isFinite(anchor.end) || anchor.start < 0 || anchor.end - anchor.start < 3 || anchor.end > 120 || evidence.intros?.some(intro => intro.type === 'intro' && anchor.start < intro.endSeconds && anchor.end > intro.startSeconds)) return;
  // Preserve any cold open rather than skipping new footage before a later sting.
  const start = anchor.start > 5 ? anchor.start : 0;
  const boundary = selectRecapBoundary(start, Math.min(duration, 120), { intros: evidence.intros, blackRuns: evidence.blackRuns, after: anchor.end });
  return boundary ? { segment: { type: 'recap', startSeconds: start, endSeconds: Number(boundary.end.toFixed(3)) },
    confidence: 0.85, method: 'audio-black' } : undefined;
}

const initializedRecapEvidenceDbs = new WeakSet<ReturnType<typeof stateDatabase>>();

function sources(file: RecapFile): Array<{ sidecar?: string; index?: number; identity: unknown }> {
  const found: Array<{ sidecar?: string; index?: number; identity: unknown }> = [];
  const directory = path.dirname(file.file_path), base = path.basename(file.file_path, path.extname(file.file_path));
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!(name.startsWith(`${base}.`) && /\.(?:srt|vtt)$/i.test(name))) continue;
      const sidecar = path.join(directory, name);
      try {
        const stat = fs.statSync(sidecar);
        if (stat.isFile() && stat.size <= 2_000_000) found.push({ sidecar, identity: [name, stat.size, stat.mtimeMs] });
      } catch {}
    }
  } catch {}
  let streams: Array<{index?: number; codec_type?: string; codec_name?: string; tags?: {language?: string}; disposition?: {forced?: number}}> = [];
  try { const parsed = JSON.parse(file.streams_json || '[]'); if (Array.isArray(parsed)) streams = parsed; } catch {}
  for (const stream of streams) {
    if (stream.codec_type !== 'subtitle' || !Number.isInteger(stream.index) || Number(stream.index) < 0 ||
      !['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text'].includes(stream.codec_name || '')) continue;
    found.push({ index: stream.index, identity: stream });
  }
  return found;
}

export function recapSourceSignature(file: RecapFile): string {
  return JSON.stringify(sources(file).map(source => source.identity));
}

/** Runs only through the same cancellable idle gate as intro/credits extraction. */
export async function detectRecap(file: RecapFile, fileIdentity: string, run: IdleAnalysis, context: RecapContext = {}): Promise<RecapCandidate | undefined> {
  const inputs = sources(file);
  if (!inputs.length && !context.audioAnchors?.length) return;
  const duration = file.duration_ticks / 10_000_000;
  const db = stateDatabase();
  if (!initializedRecapEvidenceDbs.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_recap_evidence (
      file_id TEXT PRIMARY KEY, identity TEXT NOT NULL, candidate_json TEXT NOT NULL)`);
    initializedRecapEvidenceDbs.add(db);
  }
  const identity = JSON.stringify([RECAP_DETECTOR_VERSION, fileIdentity, file.duration_ticks, file.chapters_json, context, inputs.map(source => source.identity)]);
  const cached = db.prepare('SELECT candidate_json FROM native_recap_evidence WHERE file_id=? AND identity=?').get(file.id, identity);
  if (cached) {
    try {
      const result = JSON.parse(String(cached.candidate_json));
      if (result === null) return;
      if (result.segment?.type === 'recap' && Number.isFinite(result.segment.startSeconds) && result.segment.startSeconds >= 0 &&
          Number.isFinite(result.segment.endSeconds) && result.segment.endSeconds <= duration &&
          result.segment.endSeconds - result.segment.startSeconds >= 15 && result.segment.endSeconds - result.segment.startSeconds <= MAX_RECAP_SECONDS &&
          ['subtitle-black', 'subtitle-chapter', 'audio-black'].includes(result.method) && [0.85, 0.89].includes(result.confidence)) return result;
    } catch { /* Recompute malformed cached evidence. */ }
  }
  const markers: Cue[] = [];
  const captionTracks: Cue[][] = [];
  for (const input of inputs) {
    let text: string;
    if (input.sidecar) text = await run(async signal => { signal.throwIfAborted(); return fs.promises.readFile(input.sidecar!, 'utf8'); });
    else {
      const existing = path.join(getMediaEngineSettings().artworkCacheDir || '/app/data/artwork', 'subtitles', `${file.id}-r${file.source_revision}-${input.index}.vtt`);
      if (fs.existsSync(existing) && fs.statSync(existing).size > 10 && fs.statSync(existing).size <= 2_000_000) text = fs.readFileSync(existing, 'utf8');
      else {
        const output = await run(signal => runAnalysisTool('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1',
          '-i', file.file_path, '-t', String(recapCueWindow(duration)), '-map', `0:${input.index}`, '-vn', '-an', '-dn', '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1'],
          signal, undefined, { timeout: 30000, maxOutput: 1_000_000 }));
        text = output.stdout.toString();
      }
    }
    const marker = findRecapCue(text, duration);
    if (marker) { markers.push(marker); captionTracks.push(recapCaptionCues(text)); }
  }
  const marker = markers.sort((a, b) => a.start - b.start)[0];
  let candidate: RecapCandidate | undefined;
  if (marker) {
    const chapters = [...(context.chapterStarts || [])];
    let named: SkipSegment[] = [];
    try { const parsed = JSON.parse(file.chapters_json || '[]'); if (Array.isArray(parsed)) named = parsed; } catch {}
    chapters.push(...named.map(segment => segment.startSeconds));
    const intros = [...(context.intros || []), ...named.filter(segment => segment.type === 'intro')];
    let boundary = selectRecapBoundary(marker.start, duration, { chapters, intros });
    // Generic scene chapters are not stored in chapters_json; probe the file headers too.
    if (!boundary) {
      const result = await run(signal => runAnalysisTool('ffprobe', ['-v', 'error', '-show_entries', 'chapter=start_time', '-of', 'json', file.file_path],
        signal, undefined, { timeout: 15000, maxOutput: 1_000_000 }));
      try {
        const probed = JSON.parse(result.stdout.toString()) as { chapters?: Array<{ start_time?: string }> };
        chapters.push(...(probed.chapters || []).map(chapter => Number(chapter.start_time)).filter(Number.isFinite));
      } catch {}
      boundary = selectRecapBoundary(marker.start, duration, { chapters, intros });
    }
    if (!boundary) {
      const latest = recapEndLimit(marker.start, duration, intros);
      if (latest >= marker.start + 15) {
        const frames = await scanRecapBlackFrames(file, fileIdentity, 0, Math.min(duration, latest + MIN_RECAP_BLACK_SECONDS), run);
        const runs = recapBlackRuns(frames);
        const supported = runs.filter(transition => captionTracks.every(cues => supportedRecapTransitions(cues, [transition]).length > 0));
        boundary = selectRecapBoundary(marker.start, duration, { intros, blackRuns: supported, minimumBlackSeconds: 1 });
      }
    }
    if (boundary) candidate = { segment: { type: 'recap', startSeconds: marker.start, endSeconds: Number(boundary.end.toFixed(3)) },
      confidence: 0.89, method: boundary.method === 'chapter' ? 'subtitle-chapter' : 'subtitle-black' };
  } else if (context.audioAnchors?.length) {
    const anchors = context.audioAnchors.filter(anchor => anchor.start >= 0 && anchor.end - anchor.start >= 3 && anchor.end <= 120 &&
      !(context.intros || []).some(intro => intro.type === 'intro' && anchor.start < intro.endSeconds && anchor.end > intro.startSeconds)).sort((a, b) => a.start - b.start);
    if (anchors.length) {
      const frames = await scanRecapBlackFrames(file, fileIdentity, 0, Math.min(duration, 120 + MIN_RECAP_BLACK_SECONDS), run);
      const blackRuns = recapBlackRuns(frames);
      for (const anchor of anchors) {
        candidate = recapCandidateFromAudio(anchor, duration, { blackRuns, intros: context.intros });
        if (candidate) break;
      }
    }
  }
  // An explicit cue with no trustworthy end must not be replaced by a different audio guess.
  if (JSON.stringify(inputs.map(source => source.identity)) !== recapSourceSignature(file)) throw new Error('Recap subtitle source changed during analysis');
  db.prepare(`INSERT INTO native_recap_evidence VALUES(?,?,?) ON CONFLICT(file_id)
    DO UPDATE SET identity=excluded.identity,candidate_json=excluded.candidate_json`).run(file.id, identity, JSON.stringify(candidate || null));
  return candidate;
}
