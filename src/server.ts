import { startPreviewCleanup } from './services/preview-stream/handler';
import { cleanupOrphanedTranscodes } from './lib/transcode-processes';
import { shutdownNativeStreams } from './lib/native-transcode';
import { shutdownConversions } from './media/conversions';
import { createApp } from './app';
import { ensureYouTubeTables, processNextDownload, pollAllSubscribedChannels } from './lib/youtube';
import { ensureMusicTables, startDownloadMonitor, processNextPlaylistTrack } from './lib/music';
import { ensureBookTables, startBooksMonitor } from './lib/books';
import { startNativeLibraryMonitor } from './lib/native-media';
import { startIntroDetectionScheduler, shutdownIntroDetection } from './lib/intro-fingerprints';
import { startBackupScheduler } from './lib/backups';
import { getMediaEngineSettings } from './lib/media-settings';
import { getNativeSubtitleFontStatus, getNativeHardwareAcceleration } from './lib/native-hardware';
const app = createApp();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, async () => { await shutdownIntroDetection(); shutdownConversions(); await shutdownNativeStreams(true); await app.close(); });
try {
  await cleanupOrphanedTranscodes(getMediaEngineSettings().transcodeTempDir || '/tmp/homestream-transcode');
  await app.listen({ host: process.env.HOST || '0.0.0.0', port: Number(process.env.PORT || '3001') });
  console.info('HomeStream backend listening');
  ensureYouTubeTables();
  processNextDownload();
  ensureMusicTables();
  startDownloadMonitor();
  ensureBookTables();
  startBooksMonitor();
  startNativeLibraryMonitor();
  startIntroDetectionScheduler();
  startBackupScheduler();
  void getNativeHardwareAcceleration(getMediaEngineSettings().vaapiDevice).catch(() => {});
  void getNativeSubtitleFontStatus().then(status => {
    if (!status.ready) console.warn('Subtitle burn-in has no usable fonts. Install fontconfig and a font family.');
  });
  startPreviewCleanup();
  processNextPlaylistTrack();
  const youtubePoller = setInterval(() => {
    pollAllSubscribedChannels().catch(() => {});
  }, 30 * 60 * 1000);
  youtubePoller.unref();
} catch (error) {
  console.error('HomeStream backend failed to start', {
    type: error instanceof Error ? error.name : 'unknown',
    code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
  });
  process.exitCode = 1;
}
