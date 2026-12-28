import { VideoEncodeCapacityError, reserveVideoEncode, videoEncodeMetrics, videoEncodeSlotsFromStreams } from '../media/encode-capacity';
import { onPlaybackRequestFailure } from './playback-cleanup';
import { probeCopySeekOrigin } from './copy-seek-origin';
import { h264OutputProfile } from './stream-capabilities';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, ChildProcess, execFile } from 'child_process';
import { promisify } from 'util';
import { stateDatabase } from '@/state/database';
import { getMediaEngineSettings } from '@/lib/media-settings';
import { activeLibraryFileClause, ensureNativeMediaTables, getNativeSkipSegments, NativeMediaFileRow, resolveTrickplayUrlForFile } from '@/lib/native-media';
import { MediaAudioTrack, MediaVersion, SkipSegment, SubtitleTrack } from '@/types';
import { log } from '@/log';
import { prepareHardwareEncoding, getNativeHardwareAcceleration, hardwareDeviceArgs, hardwareEncoders, hardwareVideoFilters, hardwareRateControlArgs, getNativeHdrToneMapping, SOFTWARE_HDR_TONE_MAPPING } from './native-hardware';
import { getProfileMediaPrefs } from './profile-features';
import { normalizeMediaLanguage } from './media-language';
import type { TvVideoCapability } from './tv-playback-profile';

import { TranscodeLifecycle, type TranscodeStopReason } from './transcode-lifecycle';

const execFileAsync = promisify(execFile);
const lifecycle = new TranscodeLifecycle();
export const getNativeTranscodeLifecycle = () => lifecycle.snapshot();

export interface ActiveStreamSession {
  id: string;
  fileId: string;
  itemId: string;
  title: string;
  profileId: string;
  mode: 'direct' | 'hls';
  videoCodec: string;
  sourceStartSeconds?: number;
  hardwareDecoding?: boolean;
  toneMapping?: 'gpu' | 'cpu' | 'none';
  audioCodec: string;
  bitrateMbps: number;
  dir: string;
  process?: ChildProcess;
  pid?: number;
  startupFailed?: boolean;
  requestKey?: string;
  playbackSessionId?: string;
  sequence?: number;
  state?: 'starting' | 'running' | 'completed' | 'failed';
  exitCode?: number | null;
  startedAt: string;
  lastAccessAt: number;
  lastMediaAccessAt?: number;
  idleTimeoutMs?: number;
  paused?: boolean;
}

const activeSessions = new Map<string, ActiveStreamSession>();

function reuseNativeSession(requestKey: string): ActiveStreamSession | undefined {
  const existing = [...activeSessions.values()].find(session => session.requestKey === requestKey);
  if (!existing) return undefined;
  if (!existing.process) return undefined;
  if (!existing.startupFailed && !existing.process.killed && (!fs.existsSync(path.join(existing.dir, 'master.m3u8')) || existing.process.exitCode === null || existing.process.exitCode === 0)) {
    existing.lastAccessAt = Date.now();
    return existing;
  }
  stopNativeStreamSession(existing.id);
  return undefined;
}

let nextSequence = 0;
let shuttingDown = false;
const nativeBackgroundProcesses = new Set<ChildProcess>();
const terminatingNativeProcesses = new Set<ChildProcess>();

async function runNativeFfmpeg(args: string[], timeout: number) {
  if (shuttingDown) throw new Error('Media engine is shutting down');
  const execution = execFileAsync('ffmpeg', args, { timeout });
  const child = execution.child;
  nativeBackgroundProcesses.add(child);
  try { return await execution; }
  finally { nativeBackgroundProcesses.delete(child); }
}

function terminateNativeProcess(proc: ChildProcess, cleanup: () => void = () => {}, onForceKill?: () => void) {
  if (proc.exitCode !== null || proc.signalCode !== null) { cleanup(); return; }
  if (terminatingNativeProcesses.has(proc)) { proc.once('close', cleanup); return; }
  terminatingNativeProcesses.add(proc);
  const force = setTimeout(() => { onForceKill?.(); try { proc.kill('SIGKILL'); } catch {} }, 3000);
  force.unref();
  proc.once('close', () => { terminatingNativeProcesses.delete(proc); clearTimeout(force); cleanup(); });
  proc.kill('SIGTERM');
}

export function getActiveTranscodeCount(): number {
  let count = 0;
  for (const s of activeSessions.values()) {
    if (s.process?.exitCode === null && !s.process.killed && !s.startupFailed) count++;
  }
  return count;
}

// Reaping must not depend on the database: it also runs while playback setup is failing.
setInterval(() => {
  try {
    reapIdleNativeStreams();
  } catch {
    // Ignore reaper errors
  }
}, 10_000).unref();

export function reapIdleNativeStreams(now = Date.now()): void {
  for (const [id, sess] of activeSessions.entries()) {
    // A negotiated stream that is never consumed must promptly give back its slot.
    // Progress/heartbeat retries cannot keep that abandoned encoder alive.
    const timeoutMs = sess.lastMediaAccessAt === undefined ? 60_000 : sess.idleTimeoutMs || 300_000;
    const lastAccess = sess.lastMediaAccessAt === undefined ? Date.parse(sess.startedAt)
      : sess.paused ? Math.max(sess.lastMediaAccessAt, sess.lastAccessAt) : sess.lastMediaAccessAt;
    if (now - lastAccess > timeoutMs) {
      stopNativeStreamSession(id, sess.lastMediaAccessAt === undefined ? 'unused' : 'idle');
    }
  }
}

/** Monitoring must never retire a viewer's stream. */
export function listActiveNativeStreams(): Array<Omit<ActiveStreamSession, 'process'>> {
  return Array.from(activeSessions.values()).map(({ process: _proc, ...rest }) => rest);
}

/** Progress renews only this player's latest stream, never every stream of a title. */
export function updateNativePlaybackSession(owner: string, profileId: string, stopped = false, paused = false): void {
  const sessions = [...activeSessions.values()].filter(s => s.playbackSessionId === owner && s.profileId === profileId);
  if (stopped) {
    lifecycle.stop(profileId, owner);
    for (const session of sessions) stopNativeStreamSession(session.id, 'viewer-stopped');
    return;
  }
  const latest = sessions.sort((a, b) => (b.sequence || 0) - (a.sequence || 0))[0];
  if (latest) { latest.lastAccessAt = Date.now(); latest.paused = paused; }
}

/** Replace older attempts only once the new stream is actually being consumed. */
export function activateNativeTranscodeSession(session: ActiveStreamSession): void {
  if (activeSessions.get(session.id) !== session) return;
  session.lastMediaAccessAt = session.lastAccessAt = Date.now();
  if (session.state === 'starting') session.state = 'running';
  if (!session.playbackSessionId) return;
  for (const previous of activeSessions.values()) {
    if (previous.profileId === session.profileId && previous.playbackSessionId === session.playbackSessionId
      && (previous.sequence || 0) < (session.sequence || 0)) stopNativeStreamSession(previous.id, 'replaced');
  }
}

export function stopNativeStreamSession(sessionId: string, reason: TranscodeStopReason = 'manual'): boolean {
  const session = activeSessions.get(sessionId);
  if (!session) return false;
  activeSessions.delete(sessionId);
  const pid = session.process?.pid;
  lifecycle.record({ sessionId, pid, event: 'stop-requested', reason });
  const cleanup = () => {
    try {
      fs.rmSync(session.dir, { recursive: true, force: true });
      lifecycle.record({ sessionId, pid, event: 'files-removed', reason });
    } catch {
      lifecycle.record({ sessionId, pid, event: 'cleanup-failed', reason });
      log.warn(`[native-ffmpeg ${sessionId}] Output cleanup failed after process exit`);
    }
  };
  const proc = session.process;
  if (!proc) cleanup();
  else terminateNativeProcess(proc, cleanup, () => lifecycle.record({ sessionId, pid, event: 'force-kill', reason }));
  return true;
}

export async function shutdownNativeStreams(permanent = false): Promise<void> {
  if (permanent) shuttingDown = true;
  lifecycle.cancelPreparations();
  const processes = [...new Set([...activeSessions.values()].map(s => s.process).concat([...nativeBackgroundProcesses], [...terminatingNativeProcesses]))].filter((p): p is ChildProcess => !!p && p.exitCode === null && p.signalCode === null);
  const closed = processes.map(proc => new Promise<void>(resolve => proc.once('close', () => resolve())));
  for (const id of [...activeSessions.keys()]) stopNativeStreamSession(id, 'shutdown');
  for (const proc of nativeBackgroundProcesses) terminateNativeProcess(proc);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(closed), new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })]);
  if (timer) clearTimeout(timer);
}

export function resolveNativeFileByItemOrFileId(targetId: string, versionId?: string): NativeMediaFileRow | null {
  ensureNativeMediaTables();
  const db = stateDatabase();
  const libFile = activeLibraryFileClause('f');
  if (versionId) {
    const byVer = db.prepare(
      `SELECT f.* FROM native_media_files f WHERE f.id = ? AND (f.item_id = ? OR f.episode_id = ? OR f.id = ?) AND ${libFile.clause}`
    ).get(versionId, targetId, targetId, targetId, ...libFile.params) as NativeMediaFileRow | undefined;
    return byVer || null;
  }
  const byFile = db.prepare(`SELECT f.* FROM native_media_files f WHERE f.id = ? AND ${libFile.clause}`).get(targetId, ...libFile.params) as NativeMediaFileRow | undefined;
  if (byFile) return byFile;
  const byEp = db.prepare(`SELECT f.* FROM native_media_files f WHERE f.episode_id = ? AND ${libFile.clause} LIMIT 1`).get(targetId, ...libFile.params) as NativeMediaFileRow | undefined;
  if (byEp) return byEp;
  const byItem = db.prepare(`SELECT f.* FROM native_media_files f WHERE f.item_id = ? AND ${libFile.clause} LIMIT 1`).get(targetId, ...libFile.params) as NativeMediaFileRow | undefined;
  return byItem || null;
}

export async function startNativeHlsTranscode(options: {
  file: NativeMediaFileRow;
  title: string;
  profileId: string;
  playbackSessionId?: string;
  audioIndex?: number;
  burnSubtitleIndex?: number;
  startSeconds?: number;
  copyVideo?: boolean;
  h264Profile?: string;
  hlsSegmentType?: 'fmp4';
  inputHeaders?: string;
  maxWidth?: number;
  maxHeight?: number;
}): Promise<ActiveStreamSession> {
  const preparation = lifecycle.begin(options.profileId, options.playbackSessionId);
  let preparationDirectory: string | undefined;
  const assertActive = () => {
    if (shuttingDown) throw new Error('Media engine is shutting down');
    preparation.signal.throwIfAborted();
  };
  try {
    assertActive();
    onPlaybackRequestFailure(preparation.cancel);
    if (options.burnSubtitleIndex !== undefined) throw new Error('Burn-in subtitles are no longer supported');
    const settings = getMediaEngineSettings();
    const acceleration = settings.hwAccel === 'auto'
      ? (options.copyVideo ? 'none' : (await getNativeHardwareAcceleration(settings.vaapiDevice))[0] || 'none')
      : settings.hwAccel;
    const toneMapping = settings.hdrToneMapping && options.file.has_hdr
      ? await getNativeHdrToneMapping(settings.vaapiDevice, acceleration) : undefined;
    assertActive();
    const startSec = options.startSeconds && options.startSeconds > 0 ? Math.floor(options.startSeconds) : 0;
    const sourceRev = (options.file as NativeMediaFileRow & { source_revision?: number }).source_revision || 1;
    const sessionKey = JSON.stringify([
      options.file.id, sourceRev, options.profileId, options.playbackSessionId, options.audioIndex, startSec, Boolean(options.copyVideo),
      options.maxWidth ?? null, options.maxHeight ?? null, options.h264Profile ?? null, options.hlsSegmentType ?? null,
      acceleration, settings.vaapiDevice, settings.hdrToneMapping,
      settings.maxTranscodeBitrateMbps, settings.hlsSegmentSeconds, settings.transcodePreset, settings.transcodeTempDir, toneMapping,
    ]);
    const existing = reuseNativeSession(sessionKey);
    const sessionId = crypto.randomBytes(12).toString('hex');
    if (existing) return existing;

    const dir = path.resolve(settings.transcodeTempDir || '/tmp/homestream-transcode', sessionId);
    preparationDirectory = dir;
    fs.mkdirSync(dir, { recursive: true });
    const playlistPath = path.join(dir, 'master.m3u8');

    const filters: string[] = [];
    if (toneMapping) filters.push(toneMapping);
    if (options.maxWidth || options.maxHeight) {
      const maxW = options.maxWidth || 3840;
      const maxH = options.maxHeight || 2160;
      filters.push(`scale='min(${maxW},iw)':'min(${maxH},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`);
    }
    const bitrateMbps = settings.maxTranscodeBitrateMbps || 20;
    let videoCodec = options.copyVideo && filters.length === 0
      ? 'copy' : acceleration === 'none' ? 'libx264' : hardwareEncoders[acceleration] || 'libx264';
    let sourceStartSeconds = startSec;
    if (videoCodec === 'copy' && startSec > 0) {
      let probeCancelled = false;
      const origin = await probeCopySeekOrigin(options.file.file_path, startSec, child => {
        nativeBackgroundProcesses.add(child);
        const remove = () => nativeBackgroundProcesses.delete(child);
        child.once('close', remove); child.once('error', remove);
        const cancel = () => terminateNativeProcess(child);
        preparation.signal.addEventListener('abort', cancel, { once: true });
        child.once('close', () => preparation.signal.removeEventListener('abort', cancel));
        if (preparation.signal.aborted) cancel();
        onPlaybackRequestFailure(() => { probeCancelled = true; cancel(); });
      }, options.inputHeaders);
      if (shuttingDown) throw new Error('Media engine is shutting down');
      assertActive();
      if (probeCancelled) throw new Error('Playback request cancelled');
      if (origin === undefined) videoCodec = acceleration === 'none' ? 'libx264' : hardwareEncoders[acceleration] || 'libx264';
      else sourceStartSeconds = origin;
      // Another identical seek can finish probing while this request awaits FFprobe.
      // Recheck before registration; no await may separate this check from publication.
      const concurrent = reuseNativeSession(sessionKey);
      if (concurrent) return concurrent;
    }
    const session: ActiveStreamSession = {
      id: sessionId,
      requestKey: sessionKey, playbackSessionId: options.playbackSessionId, sequence: ++nextSequence, state: 'starting',
      fileId: options.file.id,
      itemId: options.file.item_id,
      title: options.title,
      profileId: options.profileId,
      mode: 'hls',
      videoCodec,
      sourceStartSeconds,
      audioCodec: 'aac',
      bitrateMbps,
      dir,
      startedAt: new Date().toISOString(),
      lastAccessAt: Date.now(),
      idleTimeoutMs: Math.max((settings.transcodeIdleTimeoutSeconds || 120) * 1000, 300_000),
    };

    assertActive();

    function launch(encoder: string) {
      assertActive();
      session.exitCode = undefined; session.state = 'starting';
      const args = ['-y', '-hide_banner', '-loglevel', 'warning'];
      if (startSec > 0) args.push('-ss', String(startSec));
      args.push(...hardwareDeviceArgs(encoder, settings.vaapiDevice));
      if (options.inputHeaders) args.push('-headers', options.inputHeaders);
      args.push('-i', options.file.file_path);
      const videoFilters = [...filters, ...hardwareVideoFilters(encoder)];
      args.push('-map', '0:v:0');
      if (videoFilters.length > 0 && encoder !== 'copy') args.push('-vf', videoFilters.join(','));
      args.push('-map', options.audioIndex !== undefined ? `0:${options.audioIndex}` : '0:a:0?');

      args.push('-c:v', encoder);
      if (encoder === 'copy' && options.file.video_codec.toLowerCase() === 'hevc' && options.hlsSegmentType === 'fmp4') args.push('-tag:v', 'hvc1');
      if (encoder !== 'copy') {
        if (options.h264Profile) {
          const mappedProfile = encoder === 'h264_vaapi' && options.h264Profile === 'baseline'
            ? 'constrained_baseline'
            : options.h264Profile;
          args.push('-profile:v', mappedProfile);
        }
        args.push('-force_key_frames', `expr:gte(t,n_forced*${settings.hlsSegmentSeconds || 4})`);
        if (encoder === 'libx264') {
          args.push('-preset', settings.transcodePreset || 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '20');
        } else {
          args.push(...hardwareRateControlArgs(encoder, bitrateMbps));
        }
        if (bitrateMbps > 0) args.push('-maxrate', `${bitrateMbps}M`, '-bufsize', `${bitrateMbps * 2}M`);
      }

      args.push(
        '-c:a', 'aac', '-ac', '2', '-b:a', '192k',
        ...(startSec > 0 ? ['-avoid_negative_ts', 'make_zero'] : []),
        '-f', 'hls', '-hls_time', String(settings.hlsSegmentSeconds || 4),
        '-hls_playlist_type', 'event', '-hls_flags', 'temp_file',
        ...(options.hlsSegmentType === 'fmp4' ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4'] : []),
        '-hls_segment_filename', path.join(dir, options.hlsSegmentType === 'fmp4' ? 'seg_%05d.m4s' : 'seg_%05d.ts'), playlistPath,
      );

      const releaseEncode = encoder === 'copy' ? undefined : reserveVideoEncode(videoEncodeSlotsFromStreams(options.file.streams_json));
      let proc: ChildProcess;
      try {
        proc = spawn('ffmpeg', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (spawnError) {
        releaseEncode?.();
        throw spawnError;
      }
      proc.once('error', () => releaseEncode?.());
      proc.once('close', () => releaseEncode?.());
      session.process = proc; session.pid = proc.pid;
      lifecycle.record({ sessionId, pid: proc.pid, event: 'started' });
      session.videoCodec = encoder;
      session.hardwareDecoding = false;
      session.toneMapping = !toneMapping ? 'none' : filters[0].startsWith('libplacebo=') ? 'gpu' : 'cpu';
      proc.stderr?.on('data', chunk => {
        const message = chunk.toString().trim();
        if (message) log.warn(`[native-ffmpeg ${sessionId}] ${message}`);
      });
      proc.once('error', error => {
        session.startupFailed = true; session.state = 'failed';
        log.error(`[native-ffmpeg ${sessionId}] Failed to start: ${error.message}`);
      });
      proc.once('close', (code, signal) => {
        lifecycle.record({ sessionId, pid: proc.pid, event: 'process-exited', exitCode: code, signal });
        if (session.process !== proc) return;
        session.exitCode = code;
        if (activeSessions.get(sessionId) !== session || session.startupFailed) return;
        if (code === 0) { session.state = 'completed'; return; }
        if (fs.existsSync(playlistPath)) { session.state = 'failed'; session.startupFailed = true; return; }
        if (filters[0]?.startsWith('libplacebo=')) {
          filters[0] = SOFTWARE_HDR_TONE_MAPPING;
          log.warn(`[native-ffmpeg ${sessionId}] GPU tone mapping failed before publishing HLS; retrying with CPU tone mapping`);
          try { launch(encoder); } catch { session.startupFailed = true; session.state = 'failed'; }
          return;
        }
        if (code !== 0 && encoder !== 'copy' && encoder !== 'libx264') {
          log.warn(`[native-ffmpeg ${sessionId}] ${encoder} failed before publishing HLS; retrying with libx264`);
          try { launch('libx264'); } catch { session.startupFailed = true; session.state = 'failed'; }
        } else {
          session.startupFailed = true;
        }
      });
    }

    activeSessions.set(sessionId, session);
    onPlaybackRequestFailure(() => stopNativeStreamSession(sessionId, 'request-failed'));
    try { launch(videoCodec); }
    catch (error) {
      // At capacity, the old encoder belonging to this player must release its
      // slot before a replacement can start. Never evict another viewer.
      const owned = options.playbackSessionId && error instanceof VideoEncodeCapacityError
        ? [...activeSessions.values()].filter(previous => previous.id !== sessionId
          && previous.playbackSessionId === options.playbackSessionId && previous.profileId === options.profileId
          && previous.process?.exitCode === null && !previous.process.killed) : [];
      if (owned.length) {
        const closed = owned.map(previous => new Promise<void>(resolve => previous.process!.once('close', () => resolve())));
        for (const previous of owned) stopNativeStreamSession(previous.id, 'replaced');
        let timeout: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(closed), new Promise<void>(resolve => { timeout = setTimeout(resolve, 4000); })]);
        if (timeout) clearTimeout(timeout);
        assertActive();
        if (activeSessions.get(sessionId) !== session || !fs.existsSync(dir)) {
          throw new Error('Transcode session was superseded during startup');
        }
        try { launch(videoCodec); return session; }
        catch (retryError) { error = retryError; }
      }
      activeSessions.delete(sessionId); fs.rmSync(dir, { recursive: true, force: true }); throw error;
    }
    return session;
  } finally {
    preparation.dispose();
    if (preparationDirectory && ![...activeSessions.values()].some(session => session.dir === preparationDirectory)) {
      try { fs.rmSync(preparationDirectory, { recursive: true, force: true }); } catch { /* Startup cleanup retries it. */ }
    }
  }
}

export function getNativeTranscodeSession(sessionId: string): ActiveStreamSession | null {
  const sess = activeSessions.get(sessionId);
  if (sess) sess.lastAccessAt = Date.now();
  return sess || null;
}

export function listNativeSubtitlesForFile(
  file: NativeMediaFileRow,
  prefs?: { subtitleLang?: string; subtitleMode?: string }
): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  try {
    const streams = JSON.parse(file.streams_json || '[]') as Array<Record<string, unknown>>;
    for (const s of streams) {
      if (s.codec_type !== 'subtitle') continue;
      const index = Number(s.index);
      const codec = String(s.codec_name || '').toLowerCase();
      const tags = (s.tags || {}) as Record<string, unknown>;
      const disp = (s.disposition || {}) as Record<string, unknown>;
      // Text-based subtitles can be extracted to WebVTT directly
      if (['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text'].includes(codec)) {
        tracks.push({
          id: `${file.id}-${index}`,
          index,
          title: String(tags.title || tags.language || `Track ${index}`),
          language: String(tags.language || 'und'),
          isDefault: Boolean(disp.default),
          isForced: Boolean(disp.forced),
          src: `/api/native/stream?subtitle=${encodeURIComponent(file.id)}&index=${index}`,
        });
      }
    }
  } catch {
    // Ignore malformed stream JSON
  }

  // Also check sidecar .srt / .vtt files next to the video
  const dir = path.dirname(file.file_path);
  const base = path.basename(file.file_path, path.extname(file.file_path));
  try {
    if (fs.existsSync(dir)) {
      const sidecars = fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.`) && /\.(vtt|srt)$/i.test(name));
      sidecars.forEach((name, idx) => {
        const langMatch = /\.([a-z]{2,3})\.(vtt|srt)$/i.exec(name);
        tracks.push({
          id: `${file.id}-sidecar-${idx}`,
          index: 1000 + idx,
          title: langMatch ? `${langMatch[1].toUpperCase()} (Sidecar)` : 'External Subtitles',
          language: langMatch?.[1] || 'und',
          src: `/api/native/stream?subtitle=${encodeURIComponent(file.id)}&sidecar=${encodeURIComponent(name)}`,
        });
      });
    }
  } catch {
    // Ignore sidecar errors
  }

  const settingsSub = getMediaEngineSettings();
  const effectiveMode = prefs?.subtitleMode && ['default', 'forced', 'always', 'none'].includes(prefs.subtitleMode)
    ? prefs.subtitleMode
    : (prefs?.subtitleMode === 'auto' ? 'default' : settingsSub.subtitleMode);
  const prefLang = normalizeMediaLanguage(prefs?.subtitleLang || settingsSub.defaultSubtitleLanguage);
  if (effectiveMode === 'none') {
    for (const t of tracks) t.isDefault = false;
  } else if (effectiveMode === 'forced') {
    for (const t of tracks) t.isDefault = Boolean(t.isForced);
  } else if (effectiveMode === 'always' && tracks.length > 0) {
    const match = (prefLang ? tracks.find((t) => normalizeMediaLanguage(t.language) === prefLang) : undefined)
      || tracks.find((t) => t.isDefault)
      || tracks[0];
    for (const t of tracks) t.isDefault = t === match;
  } else if (prefLang && tracks.length > 0 && !tracks.some((t) => t.isDefault)) {
    const match = tracks.find((t) => normalizeMediaLanguage(t.language) === prefLang);
    if (match) match.isDefault = true;
  }

  return tracks;
}

function nativeAudioTracks(file: NativeMediaFileRow): MediaAudioTrack[] {
  try {
    const streams = JSON.parse(file.streams_json || '[]') as Array<{ codec_type: string; index: number; tags?: { title?: string; language?: string } }>;
    return streams.filter(stream => stream.codec_type === 'audio' && Number.isSafeInteger(stream.index)).map((stream, index) => ({
      index: stream.index,
      title: stream.tags?.title || stream.tags?.language || `Audio ${index + 1}`,
      language: stream.tags?.language,
    }));
  } catch {
    return [];
  }
}

const inFlightSubtitles = new Map<string, Promise<string | null>>();
let activeSubtitleExtractions = 0;
const MAX_SUBTITLE_EXTRACTIONS = 3;
const subtitleWaiters: Array<() => void> = [];
const MAX_SIDECAR_SUBTITLE_BYTES = 20 * 1024 * 1024;
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text']);

async function withSubtitleSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeSubtitleExtractions >= MAX_SUBTITLE_EXTRACTIONS) {
    await new Promise<void>((resolve) => subtitleWaiters.push(resolve));
  }
  activeSubtitleExtractions++;
  try {
    return await task();
  } finally {
    activeSubtitleExtractions--;
    subtitleWaiters.shift()?.();
  }
}

async function cachedSubtitleExtraction(cached: string, inputArgs: string[], timeout: number): Promise<string | null> {
  const pending = inFlightSubtitles.get(cached);
  if (pending) return pending;
  if (fs.existsSync(cached)) {
    const vtt = fs.readFileSync(cached, 'utf8');
    if (vtt.replace(/^\uFEFF/, '').startsWith('WEBVTT')) return vtt;
    // Older extraction attempts could leave an empty/partial cache entry.
    // Recreate it atomically instead of serving it successfully forever.
    fs.rmSync(cached, { force: true });
  }
  const temporary = `${cached}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const job = withSubtitleSlot(async () => {
    try {
      await runNativeFfmpeg(['-y', ...inputArgs, '-f', 'webvtt', temporary], timeout);
      const vtt = fs.readFileSync(temporary, 'utf8');
      if (!vtt.replace(/^\uFEFF/, '').startsWith('WEBVTT')) throw new Error('Invalid extracted subtitle');
      fs.renameSync(temporary, cached);
      return vtt;
    } finally {
      inFlightSubtitles.delete(cached);
      fs.rmSync(temporary, { force: true });
    }
  });
  inFlightSubtitles.set(cached, job);
  return job;
}

export async function extractNativeSubtitleVtt(file: NativeMediaFileRow, index?: number, sidecar?: string): Promise<string | null> {
  const settings = getMediaEngineSettings();
  const cacheDir = path.join(settings.artworkCacheDir || '/app/data/artwork', 'subtitles');
  fs.mkdirSync(cacheDir, { recursive: true });
  const sourceRev = (file as NativeMediaFileRow & { source_revision?: number }).source_revision || 1;

  if (sidecar) {
    if (path.isAbsolute(sidecar) || sidecar.includes('/') || sidecar.includes('\\') || sidecar.includes('\0') || sidecar === '.' || sidecar === '..' || !/\.(vtt|srt)$/i.test(sidecar)) return null;
    const rawDir = path.resolve(path.dirname(file.file_path));
    if (!fs.existsSync(rawDir)) return null;
    const dir = fs.realpathSync(rawDir);
    const full = path.resolve(dir, sidecar);
    if (!full.startsWith(dir + path.sep) || !fs.existsSync(full)) return null;
    const realFull = fs.realpathSync(full);
    if (!realFull.startsWith(dir + path.sep)) return null;
    const stat = fs.statSync(realFull);
    if (!stat.isFile() || stat.size > MAX_SIDECAR_SUBTITLE_BYTES) return null;
    if (realFull.toLowerCase().endsWith('.vtt')) return fs.readFileSync(realFull, 'utf8');
    const sidecarMtime = Math.floor(stat.mtimeMs);
    const cached = path.join(cacheDir, `${file.id}-r${sourceRev}-${sidecarMtime}-${sidecar}.vtt`);
    return cachedSubtitleExtraction(cached, ['-i', realFull], 30000);
  }

  if (index === undefined || !Number.isInteger(index) || index < 0) return null;
  let validIndex = false;
  try {
    const streams = JSON.parse(file.streams_json || '[]') as Array<Record<string, unknown>>;
    validIndex = streams.some(
      (s) => s.codec_type === 'subtitle' && Number(s.index) === index && TEXT_SUBTITLE_CODECS.has(String(s.codec_name || '').toLowerCase())
    );
  } catch {
    return null;
  }
  if (!validIndex) return null;
  const cached = path.join(cacheDir, `${file.id}-r${sourceRev}-${index}.vtt`);
  return cachedSubtitleExtraction(cached, ['-i', file.file_path, '-vn', '-an', '-dn', '-map', `0:${index}`], 120000);
}

export function evaluateNativeFit(
  candidate: NativeMediaFileRow,
  options: {
    forceTranscode?: boolean;
    receiver?: string;
    videoCodecs?: string[];
    videoCapabilities?: TvVideoCapability[];
    audioCodecs?: string[];
    maxWidth?: number;
    maxHeight?: number;
    audioIndex?: number;
    burnSubtitleIndex?: number;
  } | undefined,
  settings: ReturnType<typeof getMediaEngineSettings>
) {
  const ext = path.extname(candidate.file_path).toLowerCase();
  const vCodec = (candidate.video_codec || '').toLowerCase();
  const aCodec = (candidate.audio_codec || '').toLowerCase();
  let videoWidth = 0;
  let videoHeight = 0;
  let videoProfile = '';
  try {
    const parsedStreams = JSON.parse(candidate.streams_json || '[]') as Array<Record<string, unknown>>;
    const vStream = parsedStreams.find((s) => s.codec_type === 'video');
    videoWidth = Number(vStream?.width) || 0;
    videoHeight = Number(vStream?.height) || 0;
    videoProfile = String(vStream?.profile || '').toLowerCase().trim();
  } catch {}
  if (!videoWidth || !videoHeight) {
    const resMap: Record<string, [number, number]> = { '4K': [3840, 2160], '1080p': [1920, 1080], '720p': [1280, 720], '480p': [854, 480] };
    const fallback = resMap[candidate.resolution];
    if (fallback) {
      videoWidth = videoWidth || fallback[0];
      videoHeight = videoHeight || fallback[1];
    }
  }
  const sourceCap = options?.videoCapabilities?.find((c) => c.codec === vCodec);
  const normalizedProfile = videoProfile.replace(/^constrained\s+/, '');
  const profileSupported = !sourceCap?.profiles?.length || !normalizedProfile
    || sourceCap.profiles.some((p) => p.toLowerCase() === videoProfile || p.toLowerCase() === normalizedProfile);
  const supportedVideo = (!options?.videoCodecs || options.videoCodecs.includes(vCodec)) && profileSupported;
  const supportedAudio = !aCodec || !options?.audioCodecs || options.audioCodecs.includes(aCodec);
  const containerSupported = ext === '.mp4' || ext === '.m4v' || ext === '.webm'
    || (ext === '.mkv' && options?.receiver !== 'browser' && options?.receiver !== 'cast');

  const sourceMaxW = [options?.maxWidth, sourceCap?.width].filter((v): v is number => typeof v === 'number' && v > 0).reduce((a, b) => Math.min(a, b), Infinity);
  const sourceMaxH = [options?.maxHeight, sourceCap?.height].filter((v): v is number => typeof v === 'number' && v > 0).reduce((a, b) => Math.min(a, b), Infinity);
  const sourceExceeds = Boolean((Number.isFinite(sourceMaxW) && videoWidth > sourceMaxW) || (Number.isFinite(sourceMaxH) && videoHeight > sourceMaxH));

  const canDirectPlay =
    settings.allowDirectPlay &&
    !options?.forceTranscode &&
    !sourceExceeds &&
    options?.audioIndex === undefined &&
    containerSupported &&
    supportedVideo &&
    supportedAudio;

  const canCopyVideo =
    settings.allowDirectStream &&
    !options?.forceTranscode &&
    !sourceExceeds &&
    supportedVideo &&
    (vCodec === 'h264' || (vCodec === 'hevc' && options?.receiver !== 'browser' && options?.receiver !== 'cast')) &&
    !(settings.hdrToneMapping && candidate.has_hdr);

  const outputCodec = (canDirectPlay || canCopyVideo) ? vCodec : 'h264';
  const outputCap = options?.videoCapabilities?.find((c) => c.codec === outputCodec);
  const effW = [options?.maxWidth, outputCap?.width].filter((v): v is number => typeof v === 'number' && v > 0).reduce((a, b) => Math.min(a, b), Infinity);
  const effH = [options?.maxHeight, outputCap?.height].filter((v): v is number => typeof v === 'number' && v > 0).reduce((a, b) => Math.min(a, b), Infinity);
  const maxWidth = Number.isFinite(effW) ? effW : undefined;
  const maxHeight = Number.isFinite(effH) ? effH : undefined;
  const exceedsMaxDimensions = Boolean((maxWidth && videoWidth > maxWidth) || (maxHeight && videoHeight > maxHeight));

  const reasons: string[] = [];
  if (options?.forceTranscode) reasons.push('forced');
  if (exceedsMaxDimensions) reasons.push('exceeds-dimensions');
  if (!supportedVideo) reasons.push('unsupported-video-codec');
  if (!supportedAudio) reasons.push('unsupported-audio-codec');
  if (!containerSupported) reasons.push('unsupported-container');
  if (options?.audioIndex !== undefined) reasons.push('audio-track-switch');
  if (settings.hdrToneMapping && candidate.has_hdr) reasons.push('hdr-tonemap');

  return { ext, canDirectPlay, canCopyVideo, maxWidth, maxHeight, exceedsMaxDimensions, videoWidth, videoHeight, transcodeReasons: reasons.join(', ') };
}

export async function negotiateNativePlayback(
  itemId: string,
  profileId: string,
  options?: {
    versionId?: string;
    playbackSessionId?: string;
    forceTranscode?: boolean;
    receiver?: string;
    videoCodecs?: string[];
    videoCapabilities?: TvVideoCapability[];
    audioCodecs?: string[];
    maxWidth?: number;
    maxHeight?: number;
    audioIndex?: number;
    burnSubtitleIndex?: number;
    startSeconds?: number;
  }
): Promise<{
  streamUrl: string;
  isTranscoding: boolean;
  playMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode';
  resolution?: string;
  selectedVersionId?: string;
  sourceVideoCodec?: string;
  sourceAudioCodec?: string;
  transcodeReasons?: string;
  contentType?: string;
  durationSeconds?: number;
  totalDurationTicks?: number;
  startTimeTicks?: number;
  resumePositionTicks?: number;
  versions?: MediaVersion[];
  skipSegments?: SkipSegment[];
  trickplayUrl?: string;
  subtitles: SubtitleTrack[];
  audioTracks?: MediaAudioTrack[];
  error?: string;
}> {
  if (options?.burnSubtitleIndex !== undefined) return { streamUrl: '', isTranscoding: false, subtitles: [], error: 'Burn-in subtitles are no longer supported' };
  ensureNativeMediaTables();
  const db = stateDatabase();
  const settings = getMediaEngineSettings();
  const libFile = activeLibraryFileClause('f');
  const explicitPinned = Boolean(options?.versionId || itemId.startsWith('nat-f-'));
  let file = resolveNativeFileByItemOrFileId(itemId, options?.versionId);

  const siblingFiles = file
    ? (db.prepare(`SELECT f.* FROM native_media_files f WHERE f.item_id = ? AND COALESCE(f.episode_id, '') = COALESCE(?, '') AND ${libFile.clause}`).all(file.item_id, file.episode_id, ...libFile.params) as unknown as NativeMediaFileRow[])
    : (db.prepare(`SELECT f.* FROM native_media_files f WHERE (f.item_id = ? OR f.episode_id = ? OR f.id = ?) AND ${libFile.clause}`).all(itemId, itemId, itemId, ...libFile.params) as unknown as NativeMediaFileRow[]);

  if (!explicitPinned && siblingFiles.length > 0) {
    const existingSiblings = siblingFiles.filter((f) => fs.existsSync(f.file_path));
    if (existingSiblings.length > 0) {
      const scored = existingSiblings
        .map((f) => {
          const fit = evaluateNativeFit(f, options, settings);
          const score = (fit.canDirectPlay ? 1000 : fit.canCopyVideo ? 500 : 100) + Math.min(fit.videoHeight, 2160) / 100;
          return { f, score };
        })
        .sort((a, b) => b.score - a.score);
      file = scored[0].f;
    }
  }

  if (!file || !fs.existsSync(file.file_path)) {
    return { streamUrl: '', isTranscoding: false, subtitles: [], error: 'Native media file not found' };
  }

  const versions: MediaVersion[] | undefined = siblingFiles.length > 1
    ? siblingFiles.map((f) => ({
        id: f.id,
        label: f.version_label,
        resolution: f.resolution,
        videoCodec: f.video_codec,
        audioCodec: f.audio_codec,
        fileSize: f.file_size,
      }))
    : undefined;

  let skipSegments: SkipSegment[] | undefined;
  if (settings.enableSkipIntroCredits) {
    try {
      const parsed = getNativeSkipSegments(file.id);
      if (parsed.length > 0) skipSegments = parsed;
    } catch {}
  }

  const trickplayUrl = resolveTrickplayUrlForFile(file as NativeMediaFileRow & { source_revision?: number });
  const epRow = file.episode_id
    ? (db.prepare('SELECT series_id FROM native_media_episodes WHERE id = ?').get(file.episode_id) as { series_id?: string } | undefined)
    : undefined;
  const profilePrefs = getProfileMediaPrefs(profileId, epRow?.series_id);
  const subtitles = listNativeSubtitlesForFile(file, {
    subtitleLang: profilePrefs.effective.subtitleLang,
    subtitleMode: profilePrefs.effective.subtitleMode,
  });
  // Pre-warm the default/forced text subtitle cache in the background while playback negotiates.
  const warmupSub = subtitles.find((s) => !s.burnIn && (s.isDefault || s.isForced) && s.src);
  if (warmupSub) {
    const sidecarMatch = /[?&]sidecar=([^&]+)/.exec(warmupSub.src);
    const sidecarName = sidecarMatch ? decodeURIComponent(sidecarMatch[1]) : undefined;
    void extractNativeSubtitleVtt(file, sidecarName ? undefined : warmupSub.index, sidecarName).catch(() => {});
  }
  const audioTracks = nativeAudioTracks(file);
  const preferredAudioLang = profilePrefs.effective.audioLang || settings.defaultAudioLanguage;
  const preferredTrack = preferredAudioLang
    ? audioTracks.find(track => track.language?.toLowerCase().startsWith(preferredAudioLang.toLowerCase()))
    : undefined;
  const audioIndex = options?.audioIndex ?? (preferredTrack && preferredTrack !== audioTracks[0] ? preferredTrack.index : undefined);
  if (options?.audioIndex !== undefined && !audioTracks.some(track => track.index === options.audioIndex)) {
    return { streamUrl: '', isTranscoding: false, subtitles, audioTracks, error: 'Audio track not found' };
  }

  const fit = evaluateNativeFit(file, { ...options, audioIndex }, settings);
  const totalDurationTicks = file.duration_ticks || 0;
  const durationSeconds = totalDurationTicks > 0 ? Math.round(totalDurationTicks / 10_000_000) : undefined;
  const watchTargetId = file.episode_id || file.item_id;
  const watchRow = db
    .prepare('SELECT position_ticks, played FROM native_watch_history WHERE profile_id = ? AND item_id = ?')
    .get(profileId, watchTargetId) as { position_ticks?: number; played?: number } | undefined;
  const resumePositionTicks = watchRow && !watchRow.played && Number(watchRow.position_ticks || 0) > 0
    ? Number(watchRow.position_ticks)
    : undefined;

  if (fit.canDirectPlay) {
    const mimeByExt: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.mov': 'video/quicktime',
    };
    return {
      streamUrl: `/api/native/stream?fileId=${encodeURIComponent(file.id)}`,
      isTranscoding: false,
      playMethod: 'DirectPlay',
      resolution: file.resolution || (fit.videoHeight ? `${fit.videoHeight}p` : undefined),
      selectedVersionId: file.id,
      sourceVideoCodec: file.video_codec || undefined,
      sourceAudioCodec: file.audio_codec || undefined,
      contentType: mimeByExt[fit.ext] || 'video/mp4',
      durationSeconds,
      totalDurationTicks: totalDurationTicks || undefined,
      startTimeTicks: 0,
      ...(resumePositionTicks !== undefined ? { resumePositionTicks } : {}),
      versions,
      skipSegments,
      trickplayUrl,
      subtitles,
      audioTracks,
    };
  }

  const itemRow = db.prepare('SELECT title FROM native_media_items WHERE id = ?').get(file.item_id) as { title?: string } | undefined;
  const session = await startNativeHlsTranscode({
    file,
    title: itemRow?.title || path.basename(file.file_path),
    profileId,
    audioIndex,
    playbackSessionId: options?.playbackSessionId,
    startSeconds: options?.startSeconds,
    copyVideo: fit.canCopyVideo,
    h264Profile: h264OutputProfile(options?.videoCapabilities),
    maxWidth: fit.exceedsMaxDimensions ? fit.maxWidth : undefined,
    maxHeight: fit.exceedsMaxDimensions ? fit.maxHeight : undefined,
  });

  const outRes = fit.exceedsMaxDimensions && fit.maxHeight
    ? `${fit.maxHeight}p`
    : (file.resolution || (fit.videoHeight ? `${fit.videoHeight}p` : undefined));

  return {
    streamUrl: `/api/native/stream?hls=${encodeURIComponent(session.id)}&segment=master.m3u8`,
    isTranscoding: true,
    playMethod: session.videoCodec === 'copy' ? 'DirectStream' : 'Transcode',
    resolution: outRes,
    selectedVersionId: file.id,
    sourceVideoCodec: file.video_codec || undefined,
    sourceAudioCodec: file.audio_codec || undefined,
    transcodeReasons: fit.transcodeReasons || undefined,
    contentType: 'application/x-mpegURL',
    durationSeconds,
    totalDurationTicks: totalDurationTicks || undefined,
    startTimeTicks: Math.round((session.sourceStartSeconds ?? 0) * 10_000_000),
    ...(resumePositionTicks !== undefined ? { resumePositionTicks } : {}),
    versions,
    skipSegments,
    trickplayUrl,
    subtitles,
    audioTracks,
  };
}

type OfflineExportJob = {
  status: 'preparing' | 'ready' | 'failed';
  targetPath?: string;
  error?: string;
  updatedAt: number;
};

const offlineExportJobs = new Map<string, OfflineExportJob>();
const MAX_OFFLINE_CACHE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB cap

function pruneOfflineCache(offlineDir: string): void {
  try {
    if (!fs.existsSync(offlineDir)) return;
    const entries = fs.readdirSync(offlineDir)
      .filter((n) => n.endsWith('.mp4'))
      .map((n) => {
        const full = path.join(offlineDir, n);
        const st = fs.statSync(full);
        return { full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    for (const e of entries) {
      if (total <= MAX_OFFLINE_CACHE_BYTES) break;
      try {
        fs.unlinkSync(e.full);
        total -= e.size;
      } catch {}
    }
  } catch {}
}

export function prepareOfflineMp4(file: NativeMediaFileRow, maxHeight?: number): OfflineExportJob {
  if (!fs.existsSync(file.file_path)) {
    return { status: 'failed', error: 'Source file not found', updatedAt: Date.now() };
  }
  const ext = path.extname(file.file_path).toLowerCase();
  const isSourceMp4 = ext === '.mp4' || ext === '.m4v';
  if (!maxHeight && isSourceMp4) {
    return { status: 'ready', targetPath: file.file_path, updatedAt: Date.now() };
  }

  const settings = getMediaEngineSettings();
  const rev = (file as NativeMediaFileRow & { source_revision?: number }).source_revision || 1;
  const heightTag = maxHeight ? `${maxHeight}p` : 'orig';
  const offlineDir = path.join(settings.transcodeTempDir || '/tmp/homestream-transcode', 'offline');
  fs.mkdirSync(offlineDir, { recursive: true });
  const target = path.join(offlineDir, `${path.basename(file.id)}-r${rev}-${heightTag}.mp4`);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    const ready: OfflineExportJob = { status: 'ready', targetPath: target, updatedAt: Date.now() };
    offlineExportJobs.set(target, ready);
    return ready;
  }

  const existing = offlineExportJobs.get(target);
  if (existing && existing.status === 'preparing') {
    return existing;
  }

  const activePreparing = Array.from(offlineExportJobs.values()).filter((j) => j.status === 'preparing').length;
  if (activePreparing >= 1 || videoEncodeMetrics().active >= getMediaEngineSettings().maxConcurrentTranscodes) {
    return { status: 'preparing', updatedAt: Date.now() };
  }

  const job: OfflineExportJob = { status: 'preparing', updatedAt: Date.now() };
  offlineExportJobs.set(target, job);
  pruneOfflineCache(offlineDir);

  const tmp = `${target}.${process.pid}.tmp`;
  void (async () => {
    let releaseEncode: (() => void) | undefined;
    try {
      const args = [
        '-y', '-v', 'error',
        '-i', file.file_path,
        '-map', '0:v:0', '-map', '0:a:0?',
      ];
      if (maxHeight) {
        args.push('-vf', `scale=-2:'min(${maxHeight},ih)'`, '-c:v', 'libx264', '-preset', 'fast', '-crf', '22', '-pix_fmt', 'yuv420p');
      } else if ((file.video_codec || '').toLowerCase() === 'h264') {
        args.push('-c:v', 'copy');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '22', '-pix_fmt', 'yuv420p');
      }
      args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-f', 'mp4', '-movflags', '+faststart', tmp);
      const encodingArgs = await prepareHardwareEncoding(args, settings);
      if (encodingArgs[encodingArgs.indexOf('-c:v') + 1] !== 'copy') releaseEncode = reserveVideoEncode(videoEncodeSlotsFromStreams(file.streams_json));
      await runNativeFfmpeg(encodingArgs, 600_000);
      if (fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
        fs.renameSync(tmp, target);
        offlineExportJobs.set(target, { status: 'ready', targetPath: target, updatedAt: Date.now() });
      } else {
        offlineExportJobs.set(target, { status: 'failed', error: 'Encoded output was empty', updatedAt: Date.now() });
      }
    } catch (err) {
      offlineExportJobs.set(target, {
        status: 'failed',
        error: err instanceof Error ? err.message : 'Offline encode failed',
        updatedAt: Date.now(),
      });
    } finally {
      releaseEncode?.();
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
  })();

  return job;
}
