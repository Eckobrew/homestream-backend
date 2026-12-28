import fs from 'node:fs';
import { setTimeout as delay, setImmediate as yieldToRequests } from 'node:timers/promises';
import { stateDatabase } from '@/state/database';
import { activeLibraryFileClause, ensureNativeMediaTables, getNativeSkipSegments, parseSkipPreviewItems, serializeSkipPreviewItems } from './native-media';
import { getMediaEngineSettings } from './media-settings';
import { getActiveTranscodeCount, listActiveNativeStreams } from './native-transcode';
import { hasActiveVideoPlayback } from './playback-sessions';
import { extractChromaprint, matchFingerprints, FINGERPRINT_VERSION, FINGERPRINT_STEP } from './chromaprint';
import type { SkipSegment } from '@/types';
import { detectVisualSkips, refineSkipSilence, VISUAL_SKIP_VERSION } from './visual-skips';
import { analysisHardwareMetrics } from './analysis-hardware';
import { detectRecap, recapSourceSignature, RECAP_DETECTOR_VERSION } from './recap-detection';
import type { RecapAnchor } from './recap-boundaries';

export const INTRO_DETECTOR_VERSION = `${FINGERPRINT_VERSION}-consensus-v1-${VISUAL_SKIP_VERSION}-${RECAP_DETECTOR_VERSION}`;
type File = { id: string; episode_id: string; file_path: string; file_size: number; file_mtime_ms: number;
  source_revision: number; season_number: number; episode_number: number; duration_ticks: number; streams_json?: string;
  manual_skip_json?: string | null; chapters_json?: string };
export type IntroAnalysisOptions = { seasonNumber?: number; previewOnly?: boolean; force?: boolean };
const status = { running: false, total: 0, completed: 0, detected: 0, fingerprintsCached: 0, fingerprintsExtracted: 0,
  currentSeries: undefined as string | undefined, phase: 'idle', error: undefined as string | undefined,
  visualSegments: 0,
  recapCandidates: 0,
  lastFinishedAt: undefined as string | undefined };
let controller: AbortController | undefined;
let running: Promise<void> | undefined;
let scheduler: ReturnType<typeof setInterval> | undefined;
let firstScan: ReturnType<typeof setTimeout> | undefined;

const initializedIntroDbs = new WeakSet<ReturnType<typeof stateDatabase>>();

function tables() {
  ensureNativeMediaTables();
  const db = stateDatabase();
  if (!initializedIntroDbs.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_audio_fingerprints (
      file_id TEXT NOT NULL, window_start REAL NOT NULL, window_seconds INTEGER NOT NULL,
      identity TEXT NOT NULL, fingerprint_json TEXT NOT NULL,
      PRIMARY KEY(file_id,window_start,window_seconds)
    );
    CREATE TABLE IF NOT EXISTS native_intro_analysis (
      series_id TEXT NOT NULL, season_number INTEGER NOT NULL, signature TEXT NOT NULL,
      completed_at TEXT NOT NULL, PRIMARY KEY(series_id,season_number)
    );`);
    initializedIntroDbs.add(db);
  }
  return db;
}

export function fingerprintIdentity(file: Pick<File, 'file_path' | 'file_size' | 'file_mtime_ms' | 'source_revision'>): string {
  const stat = fs.statSync(file.file_path);
  return JSON.stringify([FINGERPRINT_VERSION, file.file_path, stat.size, stat.mtimeMs, file.source_revision]);
}

export function introAnalysisBusy(): boolean {
  return hasActiveVideoPlayback() || getActiveTranscodeCount() > 0 || listActiveNativeStreams().some(stream => Date.now() - stream.lastAccessAt < 30_000);
}

async function idle(signal: AbortSignal) {
  while (introAnalysisBusy()) { status.phase = 'waiting-for-playback'; await delay(1500, undefined, { signal }); }
  signal.throwIfAborted();
  status.phase = 'analyzing';
}

export async function runIntroAnalysisTask<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  for (;;) {
    await idle(signal);
    const extraction = new AbortController();
    const abort = () => extraction.abort();
    signal.addEventListener('abort', abort, { once: true });
    let interrupted = false;
    const monitor = setInterval(() => { if (introAnalysisBusy()) { interrupted = true; extraction.abort(); } }, 250);
    try { return await work(extraction.signal); }
    catch (error) { if (!interrupted || signal.aborted) throw error; }
    finally { clearInterval(monitor); signal.removeEventListener('abort', abort); }
  }
}

export async function cachedFingerprint(file: File, start: number, seconds: number, signal: AbortSignal): Promise<number[]> {
  const db = tables();
  const identity = fingerprintIdentity(file);
  const cached = db.prepare('SELECT fingerprint_json FROM native_audio_fingerprints WHERE file_id=? AND window_start=? AND window_seconds=? AND identity=?')
    .get(file.id, start, seconds, identity);
  if (cached) {
    try {
      const values = JSON.parse(String(cached.fingerprint_json));
      if (Array.isArray(values) && values.length > 0 && values.every(value => Number.isInteger(value) && value >= 0 && value <= 4294967295)) {
        status.fingerprintsCached++; return values;
      }
    } catch { /* Recompute an incomplete cache entry. */ }
  }
  for (;;) {
    await idle(signal);
    const extraction = new AbortController();
    const abort = () => extraction.abort();
    signal.addEventListener('abort', abort, { once: true });
    let interrupted = false;
    const monitor = setInterval(() => { if (introAnalysisBusy()) { interrupted = true; extraction.abort(); } }, 250);
    try {
      const values = await extractChromaprint(file.file_path, start, seconds, extraction.signal);
      if (interrupted) continue;
      if (fingerprintIdentity(file) !== identity) throw new Error('Media file changed during intro analysis');
      if (!values.length) throw new Error('No usable audio fingerprint');
      db.prepare(`INSERT INTO native_audio_fingerprints VALUES(?,?,?,?,?)
        ON CONFLICT(file_id,window_start,window_seconds) DO UPDATE SET identity=excluded.identity,fingerprint_json=excluded.fingerprint_json`)
        .run(file.id, start, seconds, identity, JSON.stringify(values));
      status.fingerprintsExtracted++;
      return values;
    } catch (error) { if (!interrupted || signal.aborted) throw error; }
    finally { clearInterval(monitor); signal.removeEventListener('abort', abort); }
  }
}

type Candidate = { file: File; peer: string; type: SkipSegment['type']; start: number; end: number; confidence: number };

/** Independent-episode support avoids blessing a coincidental two-file match. */
export function consensusSegments(candidates: Array<{ peer: string; start: number; end: number; confidence: number }>): Array<{ start: number; end: number; confidence: number; peers: number }> {
  const clusters: typeof candidates[] = [];
  for (const candidate of [...candidates].sort((a, b) => b.confidence - a.confidence)) {
    const cluster = clusters.find(group => Math.abs(group[0].start - candidate.start) <= 3 && Math.abs(group[0].end - candidate.end) <= 3);
    if (cluster) { if (!cluster.some(other => other.peer === candidate.peer)) cluster.push(candidate); }
    else clusters.push([candidate]);
  }
  return clusters.map(group => {
    const median = (key: 'start' | 'end') => [...group].sort((a, b) => a[key] - b[key])[Math.floor(group.length / 2)][key];
    return { start: median('start'), end: median('end'), confidence: group.reduce((sum, item) => sum + item.confidence, 0) / group.length, peers: group.length };
  }).sort((a, b) => b.peers - a.peers || b.confidence - a.confidence);
}

async function analyzeSeason(files: File[], signal: AbortSignal, previewOnly: boolean, title: string, movie = false) {
  const candidates: Candidate[] = [];
  let complete = true;
  // Recaps vary between episodes. Analyze captions independently so missing
  // audio/OCR tools cannot prevent an otherwise useful recap review candidate.
  const recapDetected = new Set<string>();
  const audioAnchors = new Map<string, RecapAnchor[]>();
  const analyzeRecapFile = async (file: File, extraIntros: SkipSegment[] = []) => {
    await idle(signal);
    let chapters: SkipSegment[] = [];
    try { chapters = JSON.parse(file.chapters_json || '[]'); } catch {}
    if (file.manual_skip_json != null || chapters.some(segment => segment.type === 'recap')) return;
    try {
      const identity = fingerprintIdentity(file);
      const recap = await detectRecap(file, identity, work => runIntroAnalysisTask(work, signal), {
        intros: [...getNativeSkipSegments(file.id).filter(segment => segment.type === 'intro'), ...extraIntros],
        audioAnchors: audioAnchors.get(file.id),
      });
      const db = tables();
      const current = db.prepare('SELECT source_revision,file_size,file_mtime_ms,skip_preview_json FROM native_media_files WHERE id=?').get(file.id);
      if (!current || identity !== fingerprintIdentity(file) || Number(current.source_revision) !== file.source_revision ||
        Number(current.file_size) !== file.file_size || Number(current.file_mtime_ms) !== file.file_mtime_ms) { complete = false; return; }
      const previews = parseSkipPreviewItems(String(current.skip_preview_json || '')).filter(item => item.segment.type !== 'recap');
      if (recap) {
        previews.push({ confidence: recap.confidence, detectedAt: new Date().toISOString(), segment: recap.segment });
        if (!recapDetected.has(file.id)) status.recapCandidates++;
        recapDetected.add(file.id);
      } else if (recapDetected.delete(file.id)) status.recapCandidates--;
      db.prepare('UPDATE native_media_files SET skip_preview_json=? WHERE id=? AND source_revision=? AND file_size=? AND file_mtime_ms=?')
        .run(serializeSkipPreviewItems(previews), file.id, file.source_revision, file.file_size, file.file_mtime_ms);
    } catch (error) {
      signal.throwIfAborted(); complete = false;
      status.error = `Recap analysis failed for ${file.id}: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  if (!movie) for (const file of files) await analyzeRecapFile(file);
  // All episodes receive fingerprints. Compare against several references and
  // neighbours, so a different opening on episode one cannot poison the season.
  const openings = new Map<string, number[]>(), endings = new Map<string, { values: number[]; offset: number }>();
  for (const file of files) {
    await idle(signal);
    const duration = file.duration_ticks / 10_000_000;
    try {
      if (!movie) openings.set(file.id, await cachedFingerprint(file, 0, Math.ceil(Math.min(duration || 480, 480)), signal));
      if (!movie && duration >= 300) {
        const offset = Math.max(0, duration - 240);
        endings.set(file.id, { offset, values: await cachedFingerprint(file, offset, 240, signal) });
      }
    } catch (error) {
      signal.throwIfAborted(); complete = false;
      status.error = `Audio analysis failed for ${file.id}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  for (let i = 0; i < files.length; i++) for (let j = i + 1; j < files.length; j++) {
    if (i >= 3 && j - i > 2) continue;
    await idle(signal);
    const a = files[i], b = files[j];
    // Recap cards/stings can be short and need not repeat the whole montage.
    const recapA = openings.get(a.id)?.slice(0, Math.ceil(120 / FINGERPRINT_STEP));
    const recapB = openings.get(b.id)?.slice(0, Math.ceil(120 / FINGERPRINT_STEP));
    if (recapA && recapB) for (const match of matchFingerprints(recapA, recapB, { minSeconds: 3, maxSeconds: 15 })) {
      if (match.confidence < 0.9) continue;
      for (const [file, start] of [[a, match.startA], [b, match.startB]] as const) {
        const anchors = audioAnchors.get(file.id) || [];
        if (!anchors.some(anchor => Math.abs(anchor.start - start) < 1)) anchors.push({ start, end: start + match.lengthSec });
        audioAnchors.set(file.id, anchors.sort((a, b) => a.start - b.start).slice(0, 6));
      }
    }
    for (const type of ['intro', 'credits'] as const) {
      const left = type === 'intro' ? (openings.has(a.id) ? { values: openings.get(a.id)!, offset: 0 } : undefined) : endings.get(a.id);
      const right = type === 'intro' ? (openings.has(b.id) ? { values: openings.get(b.id)!, offset: 0 } : undefined) : endings.get(b.id);
      if (!left || !right) continue;
      for (const match of matchFingerprints(left.values, right.values, { minSeconds: type === 'intro' ? 8 : 15, maxSeconds: type === 'intro' ? 130 : 180 })) {
        if (match.confidence < 0.85) continue;
        candidates.push({ file: a, peer: b.episode_id, type, start: left.offset + match.startA, end: left.offset + match.startA + match.lengthSec - 0.4, confidence: match.confidence });
        candidates.push({ file: b, peer: a.episode_id, type, start: right.offset + match.startB, end: right.offset + match.startB + match.lengthSec - 0.4, confidence: match.confidence });
      }
    }
    await yieldToRequests();
  }
  if (!movie) for (const file of files) {
    const intro = consensusSegments(candidates.filter(candidate => candidate.file.id === file.id && candidate.type === 'intro'))[0];
    const intros: SkipSegment[] = intro && intro.peers >= 2 && intro.confidence >= 0.9
      ? [{ type: 'intro', startSeconds: intro.start, endSeconds: intro.end }] : [];
    // Recheck an earlier caption result when this pass discovers a new intro cap.
    if (intros.length || (!recapDetected.has(file.id) && audioAnchors.has(file.id))) await analyzeRecapFile(file, intros);
  }
  const db = tables();
  for (const file of files) {
    signal.throwIfAborted();
    const sourceIdentity = fingerprintIdentity(file);
    const approved: SkipSegment[] = [], previews = [];
    for (const type of ['intro', 'credits'] as const) {
      const best = consensusSegments(candidates.filter(candidate => candidate.file.id === file.id && candidate.type === type))[0];
      if (!best) continue;
      const segment: SkipSegment = { type, startSeconds: Math.max(0, Number(best.start.toFixed(2))),
        endSeconds: Number(Math.min(best.end, file.duration_ticks / 10_000_000).toFixed(2)) };
      if (segment.endSeconds <= segment.startSeconds) continue;
      // One peer can nominate a review candidate, never automatically skip it.
      if (!previewOnly && best.peers >= 2 && best.confidence >= 0.9) approved.push(segment);
      else previews.push({ confidence: Math.min(0.89, best.confidence), detectedAt: new Date().toISOString(), segment });
    }
    const run = <T>(work: (signal: AbortSignal) => Promise<T>) => runIntroAnalysisTask(work,signal);
    let hasVideo = false;
    try { hasVideo = JSON.parse(file.streams_json || '[]').some((stream: {codec_type?:string}) => stream.codec_type === 'video'); } catch {}
    if (hasVideo) {
      try {
        let chapters: SkipSegment[] = [];
        try { chapters = JSON.parse(file.chapters_json || '[]'); } catch {}
        const manual = file.manual_skip_json !== undefined && file.manual_skip_json !== null;
        const audioTypes = new Set(approved.map(segment => segment.type));
        const visual = await detectVisualSkips(file,sourceIdentity,title,!manual && !movie && !chapters.some(segment => segment.type === 'intro') && !approved.some(segment => segment.type === 'intro'),!manual && !chapters.some(segment => segment.type === 'credits') && !approved.some(segment => segment.type === 'credits'),movie,run);
        for (const found of visual) {
          if (audioTypes.has(found.segment.type)) continue;
          if (!previewOnly && found.automatic) { approved.push(found.segment); status.visualSegments++; }
          else previews.push({confidence:Math.min(0.89,found.confidence),detectedAt:new Date().toISOString(),segment:found.segment});
        }
        for (let i = 0; i < approved.length; i++) approved[i] = await refineSkipSilence(file,approved[i],run);
      } catch (error) {
        signal.throwIfAborted(); complete = false;
        status.error = `Visual analysis failed for ${file.id}: ${error instanceof Error ? error.message : String(error)}`;
        continue; // Preserve previous usable results and retry this file on the next scan.
      }
    }
    // Recheck identity/revision before publishing after asynchronous extraction.
    const current = db.prepare('SELECT source_revision,file_size,file_mtime_ms FROM native_media_files WHERE id=?').get(file.id);
    if (sourceIdentity !== fingerprintIdentity(file)) { complete = false; continue; }
    if (!current || Number(current.source_revision) !== file.source_revision || Number(current.file_size) !== file.file_size || Number(current.file_mtime_ms) !== file.file_mtime_ms) { complete = false; continue; }
    if (!movie && openings.has(file.id)) {
      const identity = db.prepare('SELECT identity FROM native_audio_fingerprints WHERE file_id=? AND window_start=0').get(file.id);
      if (!identity || String(identity.identity) !== fingerprintIdentity(file)) { complete = false; continue; }
    }
    if (!previewOnly) db.prepare(`INSERT INTO native_auto_skip_segments VALUES(?,?,?,?,?,?)
      ON CONFLICT(file_id) DO UPDATE SET source_revision=excluded.source_revision,file_size=excluded.file_size,file_mtime_ms=excluded.file_mtime_ms,
      segments_json=excluded.segments_json,detector_version=excluded.detector_version`)
      .run(file.id, file.source_revision, file.file_size, file.file_mtime_ms, JSON.stringify(approved), INTRO_DETECTOR_VERSION);
    const row = db.prepare('SELECT skip_preview_json FROM native_media_files WHERE id=?').get(file.id);
    const manualPreviews = parseSkipPreviewItems(String(row?.skip_preview_json || '')).filter(item => !['intro', 'credits'].includes(item.segment.type));
    db.prepare('UPDATE native_media_files SET skip_preview_json=? WHERE id=?').run(serializeSkipPreviewItems([...manualPreviews, ...previews]), file.id);
    status.detected += approved.length;
  }
  return complete;
}

async function analyze(seriesId: string | undefined, options: IntroAnalysisOptions, signal: AbortSignal) {
  const db = tables();
  if (!seriesId) {
    try {
      const existingTables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name)
      );
      for (const table of ['native_audio_fingerprints', 'native_auto_skip_segments', 'native_visual_evidence', 'native_recap_evidence', 'native_recap_black_frames']) {
        if (existingTables.has(table)) {
          db.prepare(`DELETE FROM ${table} WHERE file_id NOT IN (SELECT id FROM native_media_files)`).run();
        }
      }
      if (existingTables.has('native_intro_analysis')) {
        db.prepare('DELETE FROM native_intro_analysis WHERE series_id NOT IN (SELECT id FROM native_media_items)').run();
      }
    } catch {}
  }
  const series = (seriesId ? db.prepare("SELECT id,title,type FROM native_media_items WHERE type IN ('Series','Movie') AND id=?").all(seriesId)
    : db.prepare("SELECT id,title,type FROM native_media_items WHERE type IN ('Series','Movie')").all()) as Array<{ id: string; title: string; type: string }>;
  status.total = series.length;
  for (const show of series) {
    status.currentSeries = show.title;
    const activeFile = activeLibraryFileClause('f');
    if (show.type === 'Movie') {
      const file = db.prepare(`SELECT f.* FROM native_media_files f WHERE f.item_id=? AND ${activeFile.clause} ORDER BY f.file_size DESC LIMIT 1`).get(show.id,...activeFile.params) as unknown as File | undefined;
      if (file && fs.existsSync(file.file_path) && options.seasonNumber === undefined) {
        const signature = JSON.stringify([INTRO_DETECTOR_VERSION,fingerprintIdentity(file),file.manual_skip_json,file.chapters_json]);
        const prior = db.prepare('SELECT signature FROM native_intro_analysis WHERE series_id=? AND season_number=-1').get(show.id);
        if (options.force === true || prior?.signature !== signature) {
          const complete = await analyzeSeason([file],signal,Boolean(options.previewOnly),show.title,true);
          if (complete && !options.previewOnly) db.prepare(`INSERT INTO native_intro_analysis VALUES(?,-1,?,?) ON CONFLICT(series_id,season_number) DO UPDATE SET signature=excluded.signature,completed_at=excluded.completed_at`).run(show.id,signature,new Date().toISOString());
        }
      }
      status.completed++; continue;
    }
    const rows = db.prepare(`SELECT f.*,e.season_number,e.episode_number FROM native_media_files f JOIN native_media_episodes e ON e.id=f.episode_id
      WHERE e.series_id=? AND ${activeFile.clause} ORDER BY e.season_number,e.episode_number,f.file_size DESC`).all(show.id, ...activeFile.params) as unknown as File[];
    const seasons = new Map<number, File[]>();
    const episodes = new Set<string>();
    for (const file of rows) {
      if (episodes.has(file.episode_id) || !fs.existsSync(file.file_path) || (options.seasonNumber !== undefined && file.season_number !== options.seasonNumber)) continue;
      episodes.add(file.episode_id);
      const files = seasons.get(file.season_number) || []; files.push(file); seasons.set(file.season_number, files);
    }
    for (const [season, files] of seasons) {
      const signature = JSON.stringify([INTRO_DETECTOR_VERSION, ...files.map(file => [file.id, fingerprintIdentity(file),file.duration_ticks,file.manual_skip_json,file.chapters_json,recapSourceSignature(file)])]);
      const prior = db.prepare('SELECT signature FROM native_intro_analysis WHERE series_id=? AND season_number=?').get(show.id, season);
      if (options.force !== true && prior?.signature === signature) continue;
      const complete = await analyzeSeason(files, signal, Boolean(options.previewOnly), show.title);
      if (complete && !options.previewOnly) db.prepare(`INSERT INTO native_intro_analysis VALUES(?,?,?,?)
        ON CONFLICT(series_id,season_number) DO UPDATE SET signature=excluded.signature,completed_at=excluded.completed_at`)
        .run(show.id, season, signature, new Date().toISOString());
    }
    status.completed++;
  }
}

export function startIntroDetectionJob(seriesId?: string, options: IntroAnalysisOptions = {}) {
  if (status.running) return { started: false, status: { ...status } };
  Object.assign(status, { running: true, total: 0, completed: 0, detected: 0, visualSegments: 0, recapCandidates: 0, fingerprintsCached: 0, fingerprintsExtracted: 0, error: undefined });
  controller = new AbortController();
  const signal = controller.signal;
  running = analyze(seriesId, options, signal).catch(error => {
    if (!signal.aborted) { status.error = error instanceof Error ? error.message : String(error); console.warn('Intro analysis failed:', status.error); }
  }).finally(() => { status.running = false; status.phase = 'idle'; status.currentSeries = undefined; status.lastFinishedAt = new Date().toISOString(); });
  return { started: true, status: { ...status } };
}

export function getIntroDetectionStatus() { return { ...status, hardwareAcceleration:analysisHardwareMetrics() }; }
export async function waitForIntroDetection() { await running; return getIntroDetectionStatus(); }
export async function shutdownIntroDetection() {
  if (scheduler) clearInterval(scheduler);
  if (firstScan) clearTimeout(firstScan);
  scheduler = undefined; firstScan = undefined;
  controller?.abort(); await running;
}
export function startIntroDetectionScheduler() {
  if (scheduler) return;
  const scan = () => { if (getMediaEngineSettings().enableSkipIntroCredits) startIntroDetectionJob(); };
  firstScan = setTimeout(scan, 60_000); firstScan.unref();
  scheduler = setInterval(scan, 15 * 60_000); scheduler.unref();
}
