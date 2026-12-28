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

function constantTimeBearerMatch(header: string | null, expected: string): boolean {
  if (!expected || expected.length < 32 || !header || !header.startsWith('Bearer ')) return false;
  const token = header.slice(7);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function authenticate(request: HttpRequest): Promise<HttpRequest | HttpResponse> {
  const path = request.nextUrl.pathname;
  if (path === '/api/auth' || path.startsWith('/api/mobile/v1/')) return request;
  if (isInternalTorrentSourceRequest(request)) return request;
  const webhook = process.env.HOMESTREAM_WEBHOOK_TOKEN || '';
  if (path === '/api/webhook/arr' && constantTimeBearerMatch(request.headers.get('authorization'), webhook)) return request;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !validRequestOrigin(request)) return HttpResponse.json({ error: 'Invalid origin' }, { status: 403 });
  const local = (await isRequestLocalOrTailscale(request)).isLocalOrTailscale;
  const session = await readSession(request.cookies.get('homeflix_session')?.value, 'web');
  const setupToken = process.env.HOMESTREAM_SETUP_TOKEN || '';
  const setup = constantTimeBearerMatch(request.headers.get('authorization'), setupToken);
  if (!local && !session && !setup) return HttpResponse.json({ error: 'Authentication required' }, { status: 401 });
  let isProfileSelectOnly = false;
  if (path === '/api/profiles' && request.method === 'POST' && session && !session.admin && !local && !setup) {
    const body = await request.clone().json().catch(() => null);
    isProfileSelectOnly = Boolean(body && typeof body === 'object' && !Array.isArray(body) && (body.action === undefined || body.action === 'select'));
  }
  if ((path === '/api/config' || path === '/api/integrations' || path === '/api/downloads/manager' || path === '/api/native/library' || path === '/api/accounts' || (path === '/api/profiles' && request.method !== 'GET' && !isProfileSelectOnly)) && !local && !session?.admin && !setup) return HttpResponse.json({ error: 'Administrator access required' }, { status: 403 });
  if (!local && session) {
    const effectiveProfileId = session.activeProfileId || session.id;
    const headers = new Headers(request.headers);
    const cookies = request.cookies.getAll().filter(cookie => cookie.name !== 'homeflix_profile_id');
    headers.set('cookie', [...cookies.map(c => `${c.name}=${encodeURIComponent(c.value)}`), `homeflix_profile_id=${encodeURIComponent(effectiveProfileId)}`].join('; '));
    const url = request.nextUrl.clone();
    url.searchParams.set('userId', effectiveProfileId);
    // Preserve the body when rebuilding a Fetch request.
    const rawBody = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
    return new HttpRequest(url, { method: request.method, headers, signal: request.signal, body: rawBody && rawBody.byteLength > 0 ? rawBody : undefined });
  }
  return request;
}
