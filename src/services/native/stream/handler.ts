import { offsetSubtitleVtt } from '@/lib/subtitle-vtt';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { HttpRequest, HttpResponse } from '@/http';
import { streamLocalFile } from '@/media/local-file';
import { getMediaEngineSettings } from '@/lib/media-settings';
import { withParentalControls } from '@/lib/parental-controls';
import { onPlaybackRequestFailure } from '@/lib/playback-cleanup';
import {
  activateNativeTranscodeSession,
  extractNativeSubtitleVtt,
  getNativeTranscodeSession,
  prepareOfflineMp4,
  resolveNativeFileByItemOrFileId,
  stopNativeStreamSession,
} from '@/lib/native-transcode';

function mimeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v' || ext === '.m4s') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.avi') return 'video/x-msvideo';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.m3u8') return 'application/vnd.apple.mpegurl';
  if (ext === '.ts') return 'video/mp2t';
  if (ext === '.vtt') return 'text/vtt; charset=utf-8';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

async function handleGET(request: HttpRequest) {
  const { searchParams } = request.nextUrl;
  const settings = getMediaEngineSettings();

  // 1. Cached local artwork
  const artwork = searchParams.get('artwork');
  if (artwork) {
    if (!/^[a-zA-Z0-9._-]+$/.test(artwork) || artwork === '.' || artwork === '..') {
      return HttpResponse.json({ error: 'Artwork not found' }, { status: 404 });
    }
    const artRoot = path.resolve(settings.artworkCacheDir || '/app/data/artwork');
    const full = path.resolve(artRoot, artwork);
    if (!full.startsWith(artRoot + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return HttpResponse.json({ error: 'Artwork not found' }, { status: 404 });
    }
    const buf = fs.readFileSync(full);
    return new HttpResponse(buf, {
      status: 200,
      headers: { 'Content-Type': mimeForFile(full), 'Cache-Control': 'public, max-age=86400' },
    });
  }

  // 2. Trickplay VTT / sprite sheet
  const trickplayFileId = searchParams.get('trickplay');
  if (trickplayFileId) {
    const revParam = searchParams.get('rev') || '';
    const assetParam = searchParams.get('asset') || 'trickplay.vtt';
    if (
      !/^[a-zA-Z0-9_-]+$/.test(trickplayFileId) ||
      (revParam && !/^[a-zA-Z0-9_-]+$/.test(revParam)) ||
      !/^[a-zA-Z0-9._-]+\.(?:vtt|jpe?g|png|webp)$/i.test(assetParam)
    ) {
      return HttpResponse.json({ error: 'Trickplay not found' }, { status: 404 });
    }
    const root = path.resolve(settings.artworkCacheDir || '/app/data/artwork', 'trickplay');
    const folder = revParam ? `${trickplayFileId}-r${revParam}` : trickplayFileId;
    const full = path.resolve(root, folder, assetParam);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return HttpResponse.json({ error: 'Trickplay not found' }, { status: 404 });
    }
    const buf = fs.readFileSync(full);
    return new HttpResponse(buf, {
      status: 200,
      headers: { 'Content-Type': mimeForFile(full), 'Cache-Control': revParam ? 'public, max-age=86400, immutable' : 'public, max-age=3600' },
    });
  }

  // 2b. Extracted or sidecar WebVTT subtitles
  const subtitleFileId = searchParams.get('subtitle');
  if (subtitleFileId) {
    const fileRow = resolveNativeFileByItemOrFileId(subtitleFileId);
    if (!fileRow) return HttpResponse.json({ error: 'Subtitle source not found' }, { status: 404 });
    const idxParam = searchParams.get('index');
    const sidecar = searchParams.get('sidecar') || undefined;
    // Players may fetch a track only once. Wait for cues instead of returning
    // an empty successful VTT while extraction continues in the background.
    const vtt = await extractNativeSubtitleVtt(
      fileRow,
      idxParam !== null ? Number(idxParam) : undefined,
      sidecar
    );
    if (!vtt) return HttpResponse.json({ error: 'Subtitle track not found' }, { status: 404 });
    const subtitleOffset = Number(searchParams.get('subtitleStartTicks') || 0);
    if (!Number.isSafeInteger(subtitleOffset) || subtitleOffset < 0) return HttpResponse.json({ error: 'Invalid subtitle offset' }, { status: 400 });
    return new HttpResponse(offsetSubtitleVtt(vtt, subtitleOffset / 10000000), {
      status: 200,
      headers: {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // 3. HLS transcode playlist/segments
  const hlsSessionId = searchParams.get('hls');
  if (hlsSessionId) {
    const sess = getNativeTranscodeSession(hlsSessionId);
    if (!sess) return HttpResponse.json({ error: 'Transcode session expired' }, { status: 404 });
    // Preserve seek cancellations and retryable segment waits; retire terminal failures.
    onPlaybackRequestFailure(failure => {
      if (sess.startupFailed || (failure instanceof Error && failure.name !== 'AbortError')) stopNativeStreamSession(sess.id, 'stream-failed');
    });
    const asset = searchParams.get('segment') || 'master.m3u8';
    if (!/^(?:master\.m3u8|init\.mp4|seg_\d+\.(?:ts|m4s))$/.test(asset)) {
      return HttpResponse.json({ error: 'Invalid segment' }, { status: 400 });
    }
    const sessRoot = path.resolve(sess.dir);
    const full = path.resolve(sessRoot, asset);
    if (!full.startsWith(sessRoot + path.sep)) {
      return HttpResponse.json({ error: 'Invalid segment' }, { status: 400 });
    }
    const deadline = Date.now() + 20_000;
    while (!fs.existsSync(full) && Date.now() < deadline) {
      if (request.signal.aborted || sess.startupFailed || sess.process?.killed) break;
      if (!asset.endsWith('.m3u8') && sess.process && sess.process.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (sess.startupFailed) return HttpResponse.json({ error: 'Native transcoding failed to start' }, { status: 503, headers: { 'Retry-After': '2' } });
    if (!fs.existsSync(full)) return HttpResponse.json({ error: 'Segment not ready' }, { status: 503, headers: { 'Retry-After': '2' } });
    if (asset.endsWith('.m3u8')) {
      let text = fs.readFileSync(full, 'utf8').replace(
        /^(seg_\d+\.(?:ts|m4s))$/gm,
        `?hls=${encodeURIComponent(hlsSessionId)}&segment=$1`
      );
      text = text.replace(/URI="(init\.mp4)"/g, `URI="?hls=${encodeURIComponent(hlsSessionId)}&segment=$1"`);
      if (!text.includes('#EXT-X-START:')) {
        text = text.replace(/^#EXTM3U\r?\n/, '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n');
      }
      return new HttpResponse(text, {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' },
      });
    }
    const headers = { 'Content-Type': mimeForFile(full), 'Content-Length': String(fs.statSync(full).size) };
    if (request.method === 'HEAD') return new HttpResponse(null, { status: 200, headers });
    activateNativeTranscodeSession(sess);
    const stream = fs.createReadStream(full);
    return new HttpResponse(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers,
    });
  }

  // 4. Direct Play HTTP 206 byte-range video stream (or finite MP4 offline download)
  const fileId = searchParams.get('fileId') || searchParams.get('itemId') || '';
  const versionId = searchParams.get('versionId') || undefined;
  const fileRow = resolveNativeFileByItemOrFileId(fileId, versionId);
  if (!fileRow || !fs.existsSync(fileRow.file_path)) {
    return HttpResponse.json({ error: 'Media file not found' }, { status: 404 });
  }

  if (searchParams.get('download') === '1') {
    const rawMaxHeight = searchParams.get('maxHeight');
    const maxHeight = rawMaxHeight && /^\d+$/.test(rawMaxHeight) && Number(rawMaxHeight) > 0 ? Number(rawMaxHeight) : undefined;
    const job = prepareOfflineMp4(fileRow, maxHeight);
    if (searchParams.get('prepare') === '1') {
      if (job.status === 'failed') return HttpResponse.json({ status: 'failed', error: job.error || 'Offline export failed' }, { status: 500 });
      if (job.status === 'preparing') return HttpResponse.json({ status: 'preparing' }, { status: 202 });
      return HttpResponse.json({ status: 'ready' }, { status: 200 });
    }
    if (job.status === 'failed') return HttpResponse.json({ error: job.error || 'Offline MP4 delivery failed' }, { status: 500 });
    if (job.status === 'preparing' || !job.targetPath || !fs.existsSync(job.targetPath)) {
      return HttpResponse.json({ status: 'preparing' }, { status: 202 });
    }
    return streamLocalFile(request, job.targetPath, fs.statSync(job.targetPath).size, 'video/mp4');
  }

  return streamLocalFile(request, fileRow.file_path, fs.statSync(fileRow.file_path).size, mimeForFile(fileRow.file_path));
}

export const GET = withParentalControls(handleGET);
