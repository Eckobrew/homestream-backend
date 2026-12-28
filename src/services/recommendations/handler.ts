import {recommendationDiagnostics} from '@/lib/recommendation-observability';
import {readSession} from '@/lib/session';
import {isLocallyPairedDeviceToken} from '@/lib/devices';
import {activeProfile} from '@/lib/parental-controls';
import {isKids} from '@/lib/parental-store';
import { sourceReport } from '@/lib/recommendation-source-learning';
import { TraktSuggestions } from '@/lib/trakt';
import { TmdbClient } from '@/lib/tmdb';
import type { MediaItem } from '@/types';
import { isRequestLocalOrTailscale } from '@/lib/network';
import { HttpRequest, HttpResponse } from '@/http';
import { withParentalControls } from '@/lib/parental-controls';
import { resolveProfileId } from '@/lib/profiles';
import { getNativeItemById } from '@/lib/native-media';
import { personalisedArtwork } from '@/lib/recommendation-artwork';
import { recommendationExperimentReport, learningDatabase, contextFromHeaders, finishTasteSetup, recordAttributedEvent, recordSessionEvent, validRecommendationOrigin, recommendationState, resetRecommendations, setTitleRating, validLearningItem, type LearningEvent } from '@/lib/recommendation-signals';
import { stateTransaction, readState } from '@/state/database';
import { computeWatchTogetherBlend } from '@/recommender/llm-ultimate';
import { requestParentalProfile } from '@/lib/parental-runtime';
import { catalogCertification, ratingAllowed } from '@/lib/parental-ratings';

const json = (data: unknown, status = 200) => HttpResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
async function profile(request: HttpRequest) {
  return (await resolveProfileId(request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value)) || 'default';
}
async function enrichItem(item: MediaItem): Promise<MediaItem> {
  const tmdb = new TmdbClient();
  if (!item.tmdbId || !tmdb.isConfigured()) return item;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const metadata = await Promise.race([
      tmdb.getRecommendationMetadata(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv').catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2200); }),
    ]);
    return metadata ? { ...item, genres: metadata.genres, cast: metadata.cast, director: metadata.director,
      originalLanguage: metadata.originalLanguage, originCountries: metadata.originCountries, keywords: metadata.keywords } : item;
  } finally { if (timer) clearTimeout(timer); }
}
async function handleGET(request: HttpRequest) {
  if (request.nextUrl.searchParams.get('metrics') === 'true') {
    const token=request.headers.get('authorization')?.replace(/^Bearer /i,'')||'';
    const session=await readSession(token||request.cookies.get('homeflix_session')?.value,token?'mobile':'web');
    const paired=token&&isLocallyPairedDeviceToken(token)?await activeProfile(request):null;
    const admin=session?session.admin:paired?!isKids(paired)&&paired.isAdministrator!==false:(await isRequestLocalOrTailscale(request)).isLocalOrTailscale;
    if(!admin||requestParentalProfile()?.isKids)return json({error:'Administrator access required'},403);
    return json({ diagnostics:await recommendationDiagnostics(),experiments: recommendationExperimentReport(), sources: sourceReport(), providers: { tmdb: new TmdbClient().isConfigured(), trakt: new TraktSuggestions().isConfigured() }, sourceAnalysis: 'Observational attribution; sources can overlap. Weights require 30 profile exposures and adjust by at most 20%.' });
  }
  if (request.nextUrl.searchParams.has('togetherWith')) {
    const otherRaw = request.nextUrl.searchParams.get('togetherWith') || '';
    const activePid = await profile(request);
    const allProfiles = readState<Array<{ id: string; historyUserId?: string; name?: string }>>('profiles', []);
    const matched = allProfiles.find(p => p.id === otherRaw || p.historyUserId === otherRaw);
    if (!matched) return json({ error: 'Unknown profile' }, 400);
    const otherPid = matched.historyUserId || matched.id;
    if (otherPid === activePid) return json({ error: 'Choose a different profile' }, 400);
    return json({ success: true, ...computeWatchTogetherBlend(activePid, otherPid, { limit: 20 }) });
  }
  return json(recommendationState(await profile(request)));
}
async function handlePOST(request: HttpRequest) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'JSON object required' }, 400);
  const id = await profile(request), context = contextFromHeaders(request.headers);
  if (body.action === 'reset') { resetRecommendations(id); return json({ success: true }); }
  if (body.action === 'setupDone') { finishTasteSetup(id); return json({ success: true }); }
  const resolveItem = (raw: unknown) => {
    const item = validLearningItem(raw);
    return item?.id.startsWith('nat-') ? getNativeItemById(item.id, id) || item : item;
  };
  if (body.action === 'setup') {
    if (!Array.isArray(body.items) || body.items.length > 12 || body.items.some((raw: unknown) => !resolveItem(raw))) return json({ error: 'Up to twelve valid titles required' }, 400);
    const enriched = await Promise.all(body.items.map((raw: unknown) => enrichItem(resolveItem(raw)!)));
    for (const item of enriched) setTitleRating(id, item, 1, true);
    finishTasteSetup(id);
    return json({ success: true });
  }
  if (body.action === 'rating') {
    const item = resolveItem(body.item);
    if (!item || ![-1, 0, 1, 2].includes(body.rating)) return json({ error: 'Valid item and rating (-1, 0, 1, 2) required' }, 400);
    setTitleRating(id, body.rating > 0 ? await enrichItem(item) : item, body.rating, body.onboarding === true);
    return json({ success: true, key: item.id, rating: body.rating });
  }
  if (body.action === 'events') {
    if (!Array.isArray(body.events) || body.events.length > 32) return json({ error: 'Up to 32 events required' }, 400);
    for (const entry of body.events) {
      if (!entry || typeof entry !== 'object' || (entry.sessionId !== undefined && (typeof entry.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.sessionId))) || (entry.playableId !== undefined && (typeof entry.playableId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.playableId))) || !['impression', 'click', 'detail', 'attempt', 'play', 'failure'].includes(entry.event) || !validLearningItem(entry.item)) return json({ error: 'Invalid recommendation event' }, 400);
    }
    const db = learningDatabase();
    stateTransaction(db, () => {
      for (const entry of body.events) {
        const item = resolveItem(entry.item)!;
        const origin = validRecommendationOrigin(entry.recommendation);
        if (entry.sessionId && (entry.event === 'play' || entry.event === 'failure')) {
          recordSessionEvent(id, item, entry.event, context, { sessionId: entry.sessionId, playableId: entry.playableId || item.id, recommendation: origin });
        } else recordAttributedEvent(id, item, entry.event as LearningEvent, context, origin || (typeof entry.rowId === 'string' ? { id: `legacy-${item.id}`, rowId: entry.rowId, artwork: typeof entry.artwork === 'string' ? entry.artwork : '' } : undefined));
      }
    });
    return json({ success: true });
  }
  if (body.action === 'presentation') {
    if (!Array.isArray(body.items) || body.items.length > 6) return json({ error: 'Up to six items required' }, 400);
    const items = body.items.map(resolveItem);
    if (items.some((item: unknown) => !item)) return json({ error: 'Invalid title' }, 400);
    const active = requestParentalProfile();
    const results = await Promise.all(items.map(async (item: NonNullable<ReturnType<typeof resolveItem>>) => {
      if (active?.isKids) {
        const rating = item.rating || (item.tmdbId ? await catalogCertification(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv') : null);
        if (!ratingAllowed(rating, active.kidsRating!)) return null;
      }
      return personalisedArtwork(id, item, context).catch(() => null);
    }));
    return json({ items: results.filter(Boolean) });
  }
  return json({ error: 'Unknown recommendation action' }, 400);
}
export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
