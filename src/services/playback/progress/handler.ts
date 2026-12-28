import { contextFromHeaders, recordLearningProgress, validRecommendationOrigin, canonicalPlayableId } from '@/lib/recommendation-signals';
import { requestParentalProfile } from '@/lib/parental-runtime';
import { stateDatabase } from '@/state/database';
import type { MediaItem } from '@/types';
import { log } from '@/log';
import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { resolveProfileId } from '@/lib/profiles';
import { readSession } from '@/lib/session';
import { isRequestLocalOrTailscale } from '@/lib/network';
import { saveStreamProgress, saveCatalogStreamProgress, isCatalogStreamId, streamResumeAction } from '@/lib/stream-progress';
import { hideFromContinueWatching, recordNativeWatchProgress, startOverNativeItem } from '@/lib/native-media';
import { resolveNativeFileByItemOrFileId, updateNativePlaybackSession } from '@/lib/native-transcode';
import { notifyAppActivity } from '@/recommender/llm-wol';

async function handlePOST(request: HttpRequest) {
  try {
    const text = await request.text();
    if (!text) {
      return HttpResponse.json({ success: false }, { status: 400 });
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return HttpResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return HttpResponse.json({ error: 'JSON object required' }, { status: 400 });
    }
    const { itemId, positionTicks, isPaused, isStopped, isStarted, userId, action, recordedAt } = body;

    if (typeof itemId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(itemId)) {
      return HttpResponse.json({ error: 'Valid itemId is required' }, { status: 400 });
    }

    if (action !== 'startOver' && action !== 'hideContinueWatching' && (!Number.isSafeInteger(positionTicks) || positionTicks < 0 || [isPaused, isStopped, isStarted].some(flag => flag !== undefined && typeof flag !== 'boolean'))) {
      return HttpResponse.json({ error: 'Valid itemId, positionTicks and playback flags required' }, { status: 400 });
    }
    if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.sessionId))) return HttpResponse.json({ error: 'Invalid playback session' }, { status: 400 });
    if (body.playbackSessionId !== undefined && (typeof body.playbackSessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.playbackSessionId))) return HttpResponse.json({ error: 'Invalid playback session' }, { status: 400 });
    // Authentication/profile validation already happened in the wrapper. Stop
    // owned work before any database-backed progress or profile lookup.
    const authorizedProfile = requestParentalProfile();
    if (isStopped === true && body.playbackSessionId && authorizedProfile) {
      updateNativePlaybackSession(body.playbackSessionId, authorizedProfile.historyUserId || authorizedProfile.id, true);
      if (positionTicks === 0) return HttpResponse.json({ success: true });
    }

    const session = authorizedProfile ? null : await readSession(request.cookies.get('homeflix_session')?.value, 'web');
    const effectiveProfileId = authorizedProfile?.historyUserId || authorizedProfile?.id || (
      session && !(await isRequestLocalOrTailscale(request)).isLocalOrTailscale
        ? session.activeProfileId || session.id
        : userId || request.cookies.get('homeflix_profile_id')?.value
    ) || 'default';
    const nativeProfileId = authorizedProfile?.historyUserId || authorizedProfile?.id || (await resolveProfileId(effectiveProfileId)) || 'default';

    if (action === 'startOver' || action === 'hideContinueWatching') {
      notifyAppActivity();
      if (isCatalogStreamId(itemId)) {
        streamResumeAction(nativeProfileId, itemId, action);
        return HttpResponse.json({ success: true, updated: true });
      }
      const updated = action === 'startOver'
        ? startOverNativeItem(nativeProfileId, canonicalPlayableId(itemId))
        : hideFromContinueWatching(nativeProfileId, canonicalPlayableId(itemId));
      if (action === 'startOver') saveStreamProgress(effectiveProfileId, itemId, 0);
      return HttpResponse.json({ success: true, updated });
    }

    if (body.playbackSessionId !== undefined) updateNativePlaybackSession(body.playbackSessionId, nativeProfileId, isStopped === true, isPaused === true);
    // Closing before playback starts must release its job without erasing a resume bookmark.
    if (isStopped === true && positionTicks === 0 && body.playbackSessionId) return HttpResponse.json({ success: true });
    if (!isPaused && !isStopped) notifyAppActivity();
    const observation = { sessionId: body.sessionId, playableId: itemId, isPaused, isStopped, isStarted, recommendation: validRecommendationOrigin(body.recommendation) };
    const recordedAtMs = typeof recordedAt === 'number' && Number.isSafeInteger(recordedAt) && recordedAt > 0 ? recordedAt : undefined;

    if (itemId.startsWith('nat-')) {
      const fileRow = resolveNativeFileByItemOrFileId(itemId);
      const fileDurationTicks = fileRow?.duration_ticks || 0;
      const nativeItemId = fileRow?.episode_id || fileRow?.item_id || itemId;
      observation.playableId = nativeItemId;
      const res = recordNativeWatchProgress(
        nativeProfileId,
        nativeItemId,
        positionTicks,
        fileDurationTicks,
        false, // Completion is determined from measured viewing below, rather than a seek near the end.
        undefined,
        isPaused || isStarted || isStopped ? 0 : 10,
        recordedAtMs
      );
      const metadata = stateDatabase().prepare(`SELECT m.id,m.type,m.title,m.tmdb_id,m.genres_json,e.season_number,e.episode_number FROM native_watch_history p LEFT JOIN native_media_episodes e ON e.id=p.item_id
          JOIN native_media_items m ON m.id=COALESCE(p.series_id,p.item_id) WHERE p.profile_id=? AND p.item_id=?`)
          .get(nativeProfileId, nativeItemId) as {id:string;type:MediaItem['type'];title:string;tmdb_id?:number;genres_json:string;season_number?:number;episode_number?:number} | undefined;
      const learnedItem = metadata ? { id: metadata.id, type: metadata.type, title: metadata.title, tmdbId: metadata.tmdb_id,
          genres: JSON.parse(metadata.genres_json || '[]'), seasonNumber: metadata.season_number, episodeNumber: metadata.episode_number, source: 'native' } as MediaItem : null;
      if (!res.skippedStale) {
        if (learnedItem) recordLearningProgress(nativeProfileId, learnedItem, positionTicks / 10000000, fileDurationTicks / 10000000, contextFromHeaders(request.headers), recordedAtMs, observation);
        if (learnedItem && fileDurationTicks > 0 && positionTicks >= fileDurationTicks * 0.9 && stateDatabase().prepare(
          'SELECT 1 FROM recommendation_playback_sessions WHERE profile_id=? AND playable_id=? AND completed=1 LIMIT 1'
        ).get(nativeProfileId, nativeItemId)) {
          stateDatabase().prepare('UPDATE native_watch_history SET played=1,position_ticks=0 WHERE profile_id=? AND item_id=?').run(nativeProfileId, nativeItemId);
        }
        if (nativeItemId !== itemId) saveStreamProgress(effectiveProfileId, nativeItemId, positionTicks);
        saveStreamProgress(effectiveProfileId, itemId, positionTicks);
      }
      return HttpResponse.json({ success: true, ...(res.skippedStale ? { skippedStale: true } : {}) });
    }

    await saveCatalogStreamProgress(nativeProfileId, itemId, positionTicks, recordedAtMs);
    const saved = stateDatabase().prepare('SELECT metadata_json,duration_ticks FROM stream_resume_metadata WHERE profile_id=? AND item_id=?').get(nativeProfileId, itemId) as {metadata_json:string;duration_ticks:number} | undefined;
    if (saved) recordLearningProgress(nativeProfileId, JSON.parse(saved.metadata_json) as MediaItem, positionTicks / 10000000, saved.duration_ticks / 10000000, contextFromHeaders(request.headers), recordedAtMs, observation);
    return HttpResponse.json({ success: true });
  } catch (err) {
    log.error('Error reporting playback progress:', err);
    return HttpResponse.json({ error: 'Failed' }, { status: 500 });
  }
}

export const POST = withParentalControls(handlePOST);
