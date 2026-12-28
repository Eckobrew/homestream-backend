import { getStreamResumeItems } from '@/lib/stream-progress';
import * as recommendationsService from '@/services/recommendations/handler';
import * as autoRequestsService from '@/services/auto-requests/handler';
import * as recommenderService from '@/services/recommender/handler';
import * as integrationsService from '@/services/integrations/handler';
import * as musicService from '@/services/music/handler';
import * as booksService from '@/services/books/handler';
import * as youtubeService from '@/services/youtube/handler';
import * as requestedService from '@/services/requested/handler';
import { validateApiRequest } from '@/api-schema';
import { log } from '@/log';
import { peerIdentity } from '@/request-context';
import { activeProfile, pinProfileRequest, guardKidsRequest, parentalResponse, ParentalDenied } from '@/lib/parental-controls';
import { withParentalProfile, requestParentalProfile } from '@/lib/parental-runtime';
import { parentalResource } from '@/lib/parental-resource';
import { denyPasswordlessAdultLogin, isKids, KIDS_LIMITS, kidsPolicyRevision, parentPinConfigured, requireParentPin } from '@/lib/parental-store';
import { selectDeviceProfile, isValidDeviceToken, isLocallyPairedDeviceToken, registerDevice } from '@/lib/devices';
import { manageProfile, ProfileError, STOCK_AVATARS } from '@/lib/profile-management';
import { randomUUID, timingSafeEqual } from 'crypto';
import { stateDatabase } from '@/state/database';
import { HttpRequest, HttpResponse } from '@/http';
import { MediaItem } from '@/types';
import { GET as home } from '@/services/home/handler';
import { GET as library } from '@/services/library/[type]/handler';
import { GET as details } from '@/services/media/[id]/handler';
import { GET as playback } from '@/services/playback/handler';
import { POST as progress } from '@/services/playback/progress/handler';
import { GET as subtitles } from '@/services/subtitles/handler';
import { GET as requestOptions, POST as requestMedia } from '@/services/request/handler';
import { getHomeflixProfiles, resolveProfileId } from '@/lib/profiles';
import { authenticateAccount, listAccounts, profilesForAccount } from '@/lib/accounts';
import { GET as search } from '@/services/search/handler';
import { GET as downloads, POST as downloadsPost } from '@/services/downloads/handler';
import { GET as categories } from '@/services/categories/[type]/handler';
import { GET as recommendations } from '@/services/media/[id]/recommendations/handler';
import { GET as torrentStream } from '@/services/stream/torrent/handler';
import { GET as nativeStream } from '@/services/native/stream/handler';
import * as nativeLibrary from '@/services/native/library/handler';
import * as accounts from '@/services/accounts/handler';
import { getServerConfig } from '@/lib/config';
import { getNativeEpisodeQueue, getNativeItemById, getNativeMovieCollection, getNativeResumeItems, recordNativeWatchProgress } from '@/lib/native-media';
import * as syncplayService from '@/services/syncplay/handler';
import * as nativeLibraryService from '@/services/native/library/handler';
import * as watchlistService from '@/services/watchlist/handler';
import * as profilePrefsService from '@/services/profile-prefs/handler';
import * as collectionsService from '@/services/collections/handler';
import * as accountsService from '@/services/accounts/handler';
import { createSession, readSession } from '@/lib/session';
import { allowLogin } from '@/lib/login-limit';
import { handleImage } from '@/lib/image-proxy';
import { isLocalOrTailscaleIp } from '@/lib/network';
import { TmdbClient } from '@/lib/tmdb';
import { GET as trailer } from '@/services/trailer/handler';
import * as sessionsService from '@/services/sessions/handler';

export const runtime = 'nodejs';

type Context = { params: Promise<{ path: string[] }> };

async function authorize(request: HttpRequest): Promise<HttpResponse | undefined> {
  const deviceHeader = request.headers.get('authorization') || '';
  const providedDevice = /^Bearer /i.test(deviceHeader) ? deviceHeader.slice(7) : '';
  if (isValidDeviceToken(providedDevice)) return;
  const expected = process.env.HOMESTREAM_MOBILE_TOKEN || '';
  if (expected.length < 32) {
    return HttpResponse.json({ error: 'Mobile API disabled. Set HOMESTREAM_MOBILE_TOKEN to at least 32 characters.' }, { status: 503 });
  }
  const authorization = request.headers.get('authorization') || '';
  const provided = /^Bearer /i.test(authorization) ? authorization.slice(7) : '';
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if ((a.length !== b.length || !timingSafeEqual(a, b)) && !await readSession(provided, 'mobile')) {
    return HttpResponse.json({ error: 'Invalid pairing token' }, { status: 401 });
  }
}

function directLocal(_request: HttpRequest): boolean {
  const peer = peerIdentity();
  return Boolean(peer && (peer.direct || peer.localPairing) && isLocalOrTailscaleIp(peer.clientIp));
}

function getDiscoveryServerId(): string {
  const db = stateDatabase();
  const row = db.prepare('SELECT value FROM metadata WHERE name=?').get('discovery_server_id') as { value: string } | undefined;
  if (row?.value && row.value.trim().length >= 8) return row.value.trim();
  const id = randomUUID();
  db.prepare('INSERT OR IGNORE INTO metadata(name,value) VALUES (?,?)').run('discovery_server_id', id);
  const stored = db.prepare('SELECT value FROM metadata WHERE name=?').get('discovery_server_id') as { value: string } | undefined;
  return stored?.value?.trim() || id;
}

async function dispatch(request: HttpRequest, context: Context) {
  const params = await context.params;
  const route = params.path.join('/');
  const get = request.method === 'GET';
  if (get && route === 'discovery') {
    return HttpResponse.json({
      apiVersion: 1,
      appName: getServerConfig().appName || 'HomeStream',
      serverId: getDiscoveryServerId(),
      cast: true,
      pairing: 'local',
      localPairing: directLocal(request),
    });
  }
  if ((get || request.method === 'HEAD') && route === 'parental-resource') return parentalResource(request);
  if ((get || request.method === 'HEAD') && route === 'image') return handleImage(request);
  if ((get || request.method === 'HEAD') && route === 'youtube/thumbnail') return youtubeService.GET(request);
  if ((get || request.method === 'HEAD') && route === 'music/artwork') return musicService.GET(request);
  if ((get || request.method === 'HEAD') && route === 'books/cover') return booksService.GET(request);

  if (get && route === 'auth/users') {
    const accs = listAccounts().map(a => ({
      id: a.id,
      name: a.displayName || a.username,
      avatarColor: 'from-red-600 to-red-800',
      avatarBg: 'bg-red-600',
      initials: (a.displayName || a.username).slice(0, 2).toUpperCase(),
    }));
    return HttpResponse.json({ users: accs });
  }

  if (!get && route === 'auth/login') {
    if (!await allowLogin(request)) return HttpResponse.json({ error: 'Too many login attempts. Try again in a minute.' }, { status: 429 });
    if ((process.env.HOMESTREAM_MOBILE_TOKEN || '').length < 32) return HttpResponse.json({ error: 'Mobile API disabled' }, { status: 503 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body.username !== 'string' || !body.username.trim() || typeof body.password !== 'string') {
      return HttpResponse.json({ error: 'Username and password required' }, { status: 400 });
    }
    const account = await authenticateAccount(body.username.trim(), body.password);
    if (!account) {
      return HttpResponse.json({ error: 'Invalid username or password' }, { status: 401 });
    }
    if (await denyPasswordlessAdultLogin(account.id, body.password, account.username)) {
      return HttpResponse.json({ error: 'Adult accounts need a password different from their username when Kids profiles are enabled.' }, { status: 403 });
    }
    const accountProfiles = profilesForAccount(await getHomeflixProfiles(), account.id);
    const defaultProfile = accountProfiles[0];
    const user = { id: defaultProfile?.id || account.id, accountId: account.id, name: account.displayName };
    const token = await createSession({ ...user, admin: account.isAdmin }, 'mobile');
    if (defaultProfile?.id) selectDeviceProfile(token, defaultProfile.id);
    return HttpResponse.json({ user, token });
  }

  if (!get && route === 'auth/pair') {
    if (!directLocal(request)) {
      return HttpResponse.json({ error: 'Automatic pairing requires a direct connection on your home network. Sign in with your account remotely.' }, { status: 403 });
    }
    if (!await allowLogin(request)) return HttpResponse.json({ error: 'Too many pairing attempts. Try again shortly.' }, { status: 429 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== 'string' || !body.deviceId || body.deviceId.length > 200) {
      return HttpResponse.json({ error: 'Device identity required' }, { status: 400 });
    }
    const externalUrl = process.env.HOMESTREAM_EXTERNAL_URL || '';
    if (!externalUrl) return HttpResponse.json({ error: 'Set HOMESTREAM_EXTERNAL_URL on the server so local pairing also works away from home.' }, { status: 503 });
    const device = registerDevice(body.deviceId, typeof body.deviceName === 'string' ? body.deviceName.slice(0, 200) : 'Android', 'android', true, true);
    console.info('[mobile] Local device paired');
    return HttpResponse.json({ token: device.token, externalUrl, serverName: 'HomeStream' });
  }

  const denied = await authorize(request);
  if (denied) return denied;
  const invalid = await validateApiRequest(request);
  if (invalid) return invalid;
  const profile = await activeProfile(request);
  if (profile) request = await pinProfileRequest(request, profile);
  return withParentalProfile(profile, async () => {
    if (profile) await guardKidsRequest(request, profile);
    const response = await dispatchContent(request, context);
    const output = await parentalResponse(request, response, profile);
    if (profile) {
      output.headers.set('X-HomeStream-Profile', profile.id);
      output.headers.set('X-HomeStream-Policy', kidsPolicyRevision(profile));
      output.headers.set('X-HomeStream-Kids', isKids(profile) ? profile.kidsRating! : '');
    }
    return output;
  }, request.headers.get('authorization')?.slice(7));
}

async function dispatchContent(request: HttpRequest, context: Context) {
  const params = await context.params;
  const route = params.path.join('/');
  const get = request.method === 'GET';
  const session = await readSession(request.headers.get('authorization')?.replace(/^Bearer /i, ''), 'mobile');
  const pinnedProfile = requestParentalProfile();
  if (session) {
    const effectiveUserId = pinnedProfile?.id || session.id;
    const url = request.nextUrl.clone();
    url.searchParams.set('userId', effectiveUserId);
    const headers = new Headers(request.headers);
    headers.delete('cookie');
    let body: string | undefined;
    if (!get && request.method !== 'HEAD' && request.body) {
      const payload = await request.json().catch(() => null);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return HttpResponse.json({ error: 'JSON object required' }, { status: 400 });
      body = JSON.stringify({ ...payload, userId: effectiveUserId });
    }
    request = new HttpRequest(url, { method: request.method, headers, body, signal: request.signal });
  }

  if (route === 'integrations') {
    if (!session?.admin) return HttpResponse.json({ error: 'Administrator sign-in required' }, { status: 403 });
    return get ? integrationsService.GET(request) : integrationsService.POST(request);
  }
  if (get && route === 'requested') return requestedService.GET(request);
  if (route === 'books' || route.startsWith('books/')) {
    if (get || request.method === 'HEAD') return booksService.GET(request);
    if (request.method === 'POST') return booksService.POST(request);
    if (request.method === 'DELETE') return booksService.DELETE(request);
  }
  if (route === 'music' || route.startsWith('music/')) {
    if (get || request.method === 'HEAD') return musicService.GET(request);
    if (request.method === 'POST') return musicService.POST(request);
    if (request.method === 'DELETE') return musicService.DELETE(request);
  }
  if (route === 'youtube' || route.startsWith('youtube/')) {
    if (get || request.method === 'HEAD') return youtubeService.GET(request);
    if (request.method === 'POST') return youtubeService.POST(request);
    if (request.method === 'PUT') return youtubeService.PUT(request);
    if (request.method === 'DELETE') return youtubeService.DELETE(request);
  }
  if (get && route === 'trailer') return trailer(request);

  const diagnosticRequest=get&&route==='recommendations'&&request.nextUrl.searchParams.get('metrics')==='true';
  const adminService = route === 'native/library' ? nativeLibrary : route === 'accounts' ? accounts : null;
  if (adminService || diagnosticRequest || (get && (route === 'capabilities' || route === 'session/status'))) {
    const profile = await activeProfile(request);
    const localPaired = isLocallyPairedDeviceToken(request.headers.get('authorization')?.replace(/^Bearer /i, '') || '');
    const isAdmin = session ? session.admin === true : Boolean(localPaired && profile && !isKids(profile) && profile.isAdministrator !== false);
    if(diagnosticRequest){if(!isAdmin)return HttpResponse.json({error:'Administrator access required'},{status:403});return recommendationsService.GET(request);}
    if (adminService) {
      if (!isAdmin) return HttpResponse.json({ error: 'Administrator access required' }, { status: 403 });
      if (get) return adminService.GET(request);
      if (request.method === 'POST') return adminService.POST(request);
      return HttpResponse.json({ error: 'Method not allowed' }, { status: 405 });
    }
    if (route === 'capabilities') {
      return HttpResponse.json({ youtubeEnabled: getServerConfig().youtubeEnabled !== false, apiVersion: 1, appName: getServerConfig().appName || 'HomeStream', cast: true, canManageIntegrations: isAdmin });
    }
    return HttpResponse.json({ profile, revision: profile ? kidsPolicyRevision(profile) : '', canManageIntegrations: isAdmin });
  }

  if (get && route === 'continue-watching') {
    const profileId = (await resolveProfileId(pinnedProfile?.id || session?.id || request.nextUrl.searchParams.get('userId') || 'default')) || 'default';
    return HttpResponse.json({ items: [...getNativeResumeItems(profileId, 15), ...await getStreamResumeItems(profileId, 25, false)] });
  }

  if ((route === 'profiles' || route.startsWith('profiles/')) &&
      !session && !isLocallyPairedDeviceToken(request.headers.get('authorization')?.replace(/^Bearer /i, '') || '')) {
    return HttpResponse.json({ error: 'Profiles are available only on signed-in sessions or locally paired household devices' }, { status: 403 });
  }

  if (get && route === 'profiles') {
    const all = await getHomeflixProfiles();
    const profiles = session?.accountId ? profilesForAccount(all, session.accountId) : all;
    const canManage = session ? Boolean(session.accountId || session.admin) : true;
    return HttpResponse.json({
      profiles,
      canManage,
      avatars: STOCK_AVATARS,
      parentPinConfigured: parentPinConfigured(),
      activeProfileId: (await activeProfile(request))?.id || profiles[0]?.id || '',
    });
  }

  if (get && route === 'profiles/status') {
    const profile = await activeProfile(request);
    return HttpResponse.json({ profile, revision: profile ? kidsPolicyRevision(profile) : '', parentPinConfigured: parentPinConfigured() });
  }

  if (!get && route === 'profiles/select') {
    const body = await request.json().catch(() => null);
    const allProfiles = await getHomeflixProfiles();
    const target = allProfiles.find(p => p.id === body?.profileId);
    if (!target) return HttpResponse.json({ error: 'Profile not found' }, { status: 404 });
    if (session && !session.admin && session.accountId) {
      const allowed = profilesForAccount(allProfiles, session.accountId);
      if (!allowed.some(p => p.id === target.id)) {
        return HttpResponse.json({ error: 'Profile belongs to another account' }, { status: 403 });
      }
    }
    const current = await activeProfile(request);
    if (isKids(current) && (!isKids(target) || KIDS_LIMITS[target.kidsRating] > KIDS_LIMITS[current.kidsRating])) {
      try {
        await requireParentPin(body?.parentPin);
      } catch (error) {
        return HttpResponse.json({ error: error instanceof Error ? error.message : 'Parent PIN required', pinRequired: true }, { status: 403 });
      }
    }
    selectDeviceProfile(request.headers.get('authorization')!.slice(7), target.id);
    return HttpResponse.json({ profile: target, revision: kidsPolicyRevision(target) });
  }

  if (route === 'profiles/users') {
    try {
      await requireParentPin(get ? undefined : (await request.json().catch(() => null))?.parentPin);
    } catch (error) {
      return HttpResponse.json({ error: error instanceof Error ? error.message : 'Parent PIN required' }, { status: 403 });
    }
    return HttpResponse.json({ mediaEngine: 'native', users: [] });
  }

  if (!get && route === 'profiles') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return HttpResponse.json({ error: 'Profile details required' }, { status: 400 });
    if (!await allowLogin(request)) return HttpResponse.json({ error: 'Too many profile changes. Try again shortly.' }, { status: 429 });
    try {
      return HttpResponse.json({ success: true, ...await manageProfile(body, session && !session.admin ? session.id : undefined, session?.name, session?.accountId) });
    } catch (error) {
      if (error instanceof ProfileError) return HttpResponse.json({ error: error.message }, { status: error.status });
      log.error('Could not save profile');
      return HttpResponse.json({ error: 'Could not save profile.' }, { status: 500 });
    }
  }

  if (!get && route === 'watched') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.itemId !== 'string' || !body.itemId || typeof body.played !== 'boolean') {
      return HttpResponse.json({ error: 'itemId and played required' }, { status: 400 });
    }
    const uid = (await resolveProfileId(pinnedProfile?.id || session?.id || body.userId || 'default')) || 'default';
    recordNativeWatchProgress(uid, body.itemId, 0, 0, body.played);
    return HttpResponse.json({ success: true });
  }

  if (get && route === 'episodes') {
    const itemId = request.nextUrl.searchParams.get('itemId');
    if (!itemId) return HttpResponse.json({ error: 'itemId required' }, { status: 400 });
    if (itemId.startsWith('nat-')) {
      const profileId = pinnedProfile?.id || session?.id || request.nextUrl.searchParams.get('userId') || 'default';
      return HttpResponse.json({ items: getNativeEpisodeQueue(itemId, (await resolveProfileId(profileId)) || 'default') });
    }

    const tmdb = new TmdbClient();
    let tmdbId = 0;
    const match = /^tmdb-(?:tv-|ep-)?(\d+)/.exec(itemId) || (/^\d+$/.test(itemId) ? [null, itemId] : null);
    if (match) tmdbId = Number(match[1]);

    if (tmdbId > 0 && tmdb.isConfigured()) {
      const show = await tmdb.getTvDetails(tmdbId);
      if (show && show.seasons) {
        const allEpisodes: MediaItem[] = show.seasons.flatMap(s => (s.episodes || []).map(ep => ({
          id: ep.id,
          title: ep.name,
          type: 'Episode' as const,
          posterUrl: ep.thumbnailUrl,
          backdropUrl: show.backdropUrl,
          overview: ep.overview,
          durationMinutes: ep.durationMinutes,
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          seriesId: show.id,
          seriesName: show.title,
          tmdbId,
          source: show.source,
          status: show.status,
          requestStatus: show.requestStatus,
          requestedAt: show.requestedAt,
          genres: show.genres,
        })));
        return HttpResponse.json({ items: allEpisodes });
      }
    }

    return HttpResponse.json({ items: [] });
  }

  if (get && route === 'search') return search(request);
  if (get && route === 'downloads') return downloads(request);
  if (route === 'downloads/manager') return get ? downloads(request) : downloadsPost(request);
  if (get && /^categories\/(movies|tv|series|requests)$/.test(route)) {
    return categories(request, { params: Promise.resolve({ type: params.path[1] }) });
  }

  if (get && params.path.length === 3 && params.path[0] === 'media' && params.path[2] === 'collection') {
    const id = params.path[1];
    const uid = (await resolveProfileId(pinnedProfile?.id || session?.id || request.nextUrl.searchParams.get('userId') || 'default')) || 'default';
    let tmdbId =
      request.nextUrl.searchParams.get('tmdbId')?.trim() ||
      /^tmdb-(?:movie-)?(\d+)$/.exec(id)?.[1] ||
      (/^\d+$/.test(id) ? id : '');
    if (!tmdbId && id.startsWith('nat-')) {
      const collection = getNativeMovieCollection(id, uid);
      if (collection) return HttpResponse.json({ collection });
      const natItem = getNativeItemById(id, uid);
      tmdbId = natItem?.tmdbId ? String(natItem.tmdbId) : '';
    }
    const tmdbClient = new TmdbClient();
    if (tmdbId && tmdbClient.isConfigured()) {
      return HttpResponse.json({ collection: await tmdbClient.getMovieCollection(Number(tmdbId)) });
    }
    return HttpResponse.json({ collection: null });
  }

  if (get && params.path.length === 3 && params.path[0] === 'media' && params.path[2] === 'recommendations') {
    return recommendations(request, { params: Promise.resolve({ id: params.path[1] }) });
  }
  if ((get || request.method === 'HEAD') && route === 'stream/torrent') return torrentStream(request);
  if ((get || request.method === 'HEAD') && route === 'native/stream') return nativeStream(request);
  if (get && route === 'home') return home(request);
  if (get && /^library\/(movies|tv|youtube)$/.test(route)) {
    return library(request, { params: Promise.resolve({ type: params.path[1] }) });
  }
  if (get && params.path.length === 2 && params.path[0] === 'media') {
    return details(request, { params: Promise.resolve({ id: params.path[1] }) });
  }
  if (get && route === 'playback') {
    const ticks = request.nextUrl.searchParams.get('startTimeTicks');
    if (ticks !== null && (!Number.isSafeInteger(Number(ticks)) || Number(ticks) < 0)) {
      return HttpResponse.json({ error: 'Invalid startTimeTicks' }, { status: 400 });
    }
    return playback(request);
  }
  if (get && route === 'subtitles') return subtitles(request);
  if (!get && route === 'progress') {
    let body;
    try { body = await request.clone().json(); } catch {
      return HttpResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!body || typeof body !== 'object') return HttpResponse.json({ error: 'JSON object required' }, { status: 400 });
    if (typeof body.itemId !== 'string' || !body.itemId) return HttpResponse.json({ error: 'Valid itemId required' }, { status: 400 });
    const isViewerAction = body.action === 'startOver' || body.action === 'hideContinueWatching';
    if (!isViewerAction && (!Number.isSafeInteger(body.positionTicks) || body.positionTicks < 0)) {
      return HttpResponse.json({ error: 'Valid itemId and nonnegative positionTicks required' }, { status: 400 });
    }
    return progress(request);
  }
  if (get && route === 'request') return requestOptions(request);
  if (!get && route === 'request') return requestMedia(request);
  if (route === 'native/library') {
    if (!directLocal(request) && !session?.admin) return HttpResponse.json({ error: 'Administrator access required' }, { status: 403 });
    return get ? nativeLibraryService.GET(request) : nativeLibraryService.POST(request);
  }
  if (route === 'accounts') {
    const statusCheck = get && request.nextUrl.searchParams.get('status') === '1';
    if (!statusCheck && !directLocal(request) && !session?.admin) return HttpResponse.json({ error: 'Administrator access required' }, { status: 403 });
    return get ? accountsService.GET(request) : accountsService.POST(request);
  }
  if (route === 'syncplay') return get ? syncplayService.GET(request) : syncplayService.POST(request);
  if (route === 'recommendations') return get ? recommendationsService.GET(request) : recommendationsService.POST(request);
  if (route === 'auto-requests') return get ? autoRequestsService.GET(request) : autoRequestsService.POST(request);
  if (route === 'recommender') return get ? recommenderService.GET(request) : recommenderService.POST(request);
  if (route === 'watchlist') {
    if (request.method === 'DELETE') return watchlistService.DELETE(request);
    return get ? watchlistService.GET(request) : watchlistService.POST(request);
  }
  if (route === 'profile-prefs') {
    if (request.method === 'DELETE') return profilePrefsService.DELETE(request);
    return get ? profilePrefsService.GET(request) : profilePrefsService.POST(request);
  }
  if (route === 'collections') {
    if (request.method === 'DELETE') return collectionsService.DELETE(request);
    return get ? collectionsService.GET(request) : collectionsService.POST(request);
  }
  if (route === 'sessions' || route === 'sessions/commands') {
    return get ? sessionsService.GET(request) : HttpResponse.json({ error: 'Method not allowed' }, { status: 405 });
  }
  if (route === 'sessions/heartbeat' || route === 'sessions/command') {
    return !get ? sessionsService.POST(request) : HttpResponse.json({ error: 'Method not allowed' }, { status: 405 });
  }
  return HttpResponse.json({ error: 'Unknown mobile endpoint' }, { status: 404 });
}

async function handle(request: HttpRequest, context: Context) {
  let response: Response;
  try {
    response = await dispatch(request, context);
  } catch (error) {
    if (error instanceof ParentalDenied) response = HttpResponse.json({ error: error.message }, { status: 403 });
    else {
      log.error('Mobile API request failed:', error);
      response = HttpResponse.json({ error: 'Mobile API request failed' }, { status: 500 });
    }
  }
  if ((await context.params).path.join('/') !== 'image') response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
export const HEAD = GET;
export function OPTIONS() {
  return new HttpResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
      'Access-Control-Allow-Headers': 'Range,Content-Type',
      'Access-Control-Max-Age': '600',
    },
  });
}
