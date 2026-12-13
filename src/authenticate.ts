import crypto from 'node:crypto';
import { HttpRequest, HttpResponse } from './http';
import { validRequestOrigin } from './lib/request-origin';
import { isRequestLocalOrTailscale } from './lib/network';
import { readSession } from './lib/session';

const INTERNAL_TORRENT_SOURCE_TOKEN = crypto.randomBytes(32).toString('hex');

export function internalTorrentSourceHeaders(): string {
  return `Authorization: Bearer ${INTERNAL_TORRENT_SOURCE_TOKEN}\r\n`;
}

export function isInternalTorrentSourceRequest(request: HttpRequest): boolean {
  if (request.nextUrl.pathname !== '/api/stream/torrent' || request.nextUrl.searchParams.get('source') !== '1') {
    return false;
  }
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice(7);
  if (token.length !== INTERNAL_TORRENT_SOURCE_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(INTERNAL_TORRENT_SOURCE_TOKEN));
}

export async function authenticate(request: HttpRequest): Promise<HttpRequest | HttpResponse> {
  const path = request.nextUrl.pathname;
  if (path === '/api/auth' || path.startsWith('/api/mobile/v1/')) return request;
  if (isInternalTorrentSourceRequest(request)) return request;
  const webhook = process.env.HOMESTREAM_WEBHOOK_TOKEN || '';
  if (path === '/api/webhook/arr' && webhook.length >= 32 && request.headers.get('authorization') === `Bearer ${webhook}`) return request;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !validRequestOrigin(request)) return HttpResponse.json({ error: 'Invalid origin' }, { status: 403 });
  const local = (await isRequestLocalOrTailscale(request)).isLocalOrTailscale;
  const session = await readSession(request.cookies.get('homeflix_session')?.value, 'web');
  const setupToken = process.env.HOMESTREAM_SETUP_TOKEN || '';
  const setup = setupToken.length >= 32 && request.headers.get('authorization') === `Bearer ${setupToken}`;
  if (!local && !session && !setup) return HttpResponse.json({ error: 'Authentication required' }, { status: 401 });
  if ((path === '/api/config' || path === '/api/integrations' || path === '/api/downloads/manager' || path === '/api/native/library' || path === '/api/accounts' || (path === '/api/profiles' && request.method !== 'GET')) && !local && !session?.admin && !setup) return HttpResponse.json({ error: 'Administrator access required' }, { status: 403 });
  if (!local && session) {
    const existingProfileCookie = request.cookies.get('homeflix_profile_id')?.value;
    const effectiveProfileId = existingProfileCookie || request.nextUrl.searchParams.get('userId') || session.id;
    const headers = new Headers(request.headers);
    const cookies = request.cookies.getAll().filter(cookie => cookie.name !== 'homeflix_profile_id');
    headers.set('cookie', [...cookies.map(c => `${c.name}=${encodeURIComponent(c.value)}`), `homeflix_profile_id=${encodeURIComponent(effectiveProfileId)}`].join('; '));
    const url = request.nextUrl.clone();
    if (!url.searchParams.get('userId')) url.searchParams.set('userId', effectiveProfileId);
    // Preserve the body when rebuilding a Fetch request.
    return new HttpRequest(url, { method: request.method, headers, signal: request.signal, body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer() });
  }
  return request;
}
