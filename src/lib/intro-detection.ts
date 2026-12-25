import { stateDatabase } from '@/state/database';
import { autoApproveHighConfidenceSkips, ensureNativeMediaTables, getNativeSkipSegments, parseSkipPreviewItems, serializeSkipPreviewItems, setManualSkipSegments } from './native-media';
import type { SkipSegment } from '@/types';
export { startIntroDetectionJob, getIntroDetectionStatus } from './intro-fingerprints';
export { autoApproveHighConfidenceSkips };
export const AUTO_APPROVE_SKIP_CONFIDENCE = 0.9;
export type IntroPreviewEntry = {
  fileId: string; itemId: string; title: string; seriesTitle?: string;
  seasonNumber?: number; episodeNumber?: number; type: SkipSegment['type'];
  confidence: number; startSeconds: number; endSeconds: number; detectedAt: string;
};

export function listIntroPreviews(): IntroPreviewEntry[] {
  ensureNativeMediaTables();
  autoApproveHighConfidenceSkips(AUTO_APPROVE_SKIP_CONFIDENCE);
  const db = stateDatabase();
  const rows = db.prepare(`
    SELECT f.id AS file_id, f.item_id, f.skip_preview_json,
           COALESCE(e.name, m.title) AS title,
           s.title AS series_title,
           e.season_number, e.episode_number
    FROM native_media_files f
    LEFT JOIN native_media_episodes e ON e.id = f.episode_id
    LEFT JOIN native_media_items s ON s.id = e.series_id
    LEFT JOIN native_media_items m ON m.id = f.item_id
    WHERE f.skip_preview_json IS NOT NULL
  `).all() as Array<{
    file_id: string;
    item_id: string;
    skip_preview_json: string;
    title: string | null;
    series_title: string | null;
    season_number: number | null;
    episode_number: number | null;
  }>;

  const out: IntroPreviewEntry[] = [];
  for (const row of rows) {
    for (const item of parseSkipPreviewItems(row.skip_preview_json)) {
      out.push({
        fileId: row.file_id,
        itemId: row.item_id,
        title: row.title || row.item_id,
        seriesTitle: row.series_title || undefined,
        seasonNumber: row.season_number ?? undefined,
        episodeNumber: row.episode_number ?? undefined,
        type: item.segment.type,
        confidence: item.confidence,
        startSeconds: item.segment.startSeconds,
        endSeconds: item.segment.endSeconds,
        detectedAt: item.detectedAt,
      });
    }
  }
  return out;
}

export function approveIntroPreview(
  fileId: string,
  startSeconds: number,
  endSeconds: number,
  segmentType?: SkipSegment['type']
): boolean {
  ensureNativeMediaTables();
  const db = stateDatabase();
  const row = db
    .prepare('SELECT manual_skip_json, chapters_json, skip_preview_json FROM native_media_files WHERE id = ?')
    .get(fileId) as { manual_skip_json: string | null; chapters_json: string | null; skip_preview_json: string | null } | undefined;
  if (!row) return false;
  const previews = parseSkipPreviewItems(row.skip_preview_json);
  const matchedPreview = previews.find(
    (p) => Math.abs(p.segment.startSeconds - startSeconds) < 0.05 && Math.abs(p.segment.endSeconds - endSeconds) < 0.05
  );
  const resolvedType: SkipSegment['type'] = segmentType || matchedPreview?.segment.type || 'intro';
  const existing = getNativeSkipSegments(fileId);
  const filtered = existing.filter(s => s.type !== resolvedType);
  filtered.push({ type: resolvedType, startSeconds, endSeconds });
  setManualSkipSegments(fileId, filtered);
  const remaining = previews.filter((p) => p.segment.type !== resolvedType);
  db.prepare('UPDATE native_media_files SET skip_preview_json = ? WHERE id = ?').run(
    serializeSkipPreviewItems(remaining),
    fileId
  );
  return true;
}

export function dismissIntroPreview(fileId: string): boolean {
  ensureNativeMediaTables();
  return stateDatabase().prepare('UPDATE native_media_files SET skip_preview_json = NULL WHERE id = ?').run(fileId).changes > 0;
}
