import { validateApiRequest, operationFor } from './api-schema';
import { randomUUID } from 'node:crypto';
import { runUpstreamContext, dependencyHealth, upstreamMetrics } from './upstream';
import { conversionMetrics } from './media/conversions';
import { stateDatabase } from './state/database';
import { shutdownConversions } from './media/conversions';
import { shutdownNativeStreams } from './lib/native-transcode';
import { withPlaybackRequestCleanup } from './lib/playback-cleanup';
import { shutdownIntroDetection } from './lib/intro-fingerprints';
import Fastify from 'fastify';
import proxyaddr from 'proxy-addr';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { log } from './log';
import { isLocalOrTailscaleIp } from './lib/network';
import { readSession } from './lib/session';
import { HttpRequest, HttpResponse } from './http';
import { runRequest } from './request-context';
import { resolvePeer } from './identity';
import { authenticate } from './authenticate';
import { routes } from './routes';
import { getServerConfig } from './lib/config';
import { listNativeLibraryItems } from './lib/native-media';
import { withParentalControls } from './lib/parental-controls';
import { handleOpenSubsonicRequest } from './lib/opensubsonic';
import { handleBooksTorznabRequest } from './lib/books-torznab';
import { isAppActivityRoute, notifyAppActivity } from './recommender/llm-wol';
import openapi from '../contract/openapi.json';

type Handler = (request: HttpRequest, context: { params: Promise<Record<string, string | string[]>> }) => Promise<Response> | Response;
export function createApp() {
  // Disable automatic request logs: URLs may contain signed playback credentials.
  const app = Fastify({ logger: false, forceCloseConnections: true, exposeHeadRoutes: false, bodyLimit: 50 * 1024 * 1024, requestTimeout: 60000 });
  const apiMetrics = { requests: 0, errors: 0, totalDurationMs: 0 };
  app.addHook('onRequest', async (request, reply) => { reply.header('x-request-id', randomUUID()); apiMetrics.requests++; (request as unknown as { started: number }).started = Date.now(); });
  app.addHook('onResponse', async (request, reply) => { apiMetrics.totalDurationMs += Date.now() - (request as unknown as { started: number }).started; if (reply.statusCode >= 500) apiMetrics.errors++; });
  const trustedProxies = (process.env.HOMESTREAM_TRUSTED_PROXIES || '').split(',').map(ip => ip.trim()).filter(Boolean);
  const allowProxyPairing = process.env.HOMESTREAM_ALLOW_PROXY_PAIRING === 'true';
  // Validate proxy configuration before listening.
  resolvePeer('127.0.0.1', new Headers(), trustedProxies);
  const trustProxyFn = trustedProxies.length ? proxyaddr.compile(trustedProxies) : () => false;
  const peerFromTrustedProxy = (socketIp: string) => {
    const clean = socketIp.replace(/^::ffff:/i, '');
    return isIP(clean) !== 0 && trustProxyFn(clean, 0);
  };
  const incomingHeaders = (incoming: import('fastify').FastifyRequest) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    return headers;
  };
  const requireLocalOrAdmin = async (incoming: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const headers = incomingHeaders(incoming);
    const peer = resolvePeer(incoming.raw.socket.remoteAddress || '', headers, trustedProxies, allowProxyPairing);
    if (isLocalOrTailscaleIp(peer.clientIp)) return true;
    const cookieHeader = headers.get('cookie') || '';
    const sessionMatch = /(?:^|;\s*)homeflix_session=([^;]+)/.exec(cookieHeader);
    const session = sessionMatch ? await readSession(decodeURIComponent(sessionMatch[1]), 'web') : null;
    if (session?.admin) return true;
    const authHeader = headers.get('authorization') || '';
    const bearer = /^Bearer /i.test(authHeader) ? authHeader.slice(7) : '';
    const mobileSession = bearer ? await readSession(bearer, 'mobile') : null;
    if (mobileSession?.admin) return true;
    reply.code(403).header('cache-control', 'no-store').send({ error: 'Administrator access required' });
    return false;
  };
  app.addHook('preClose', async () => { await shutdownIntroDetection(); shutdownConversions(); await shutdownNativeStreams(); });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.get('/health/live', async () => ({ status: 'ok', service: 'homestream-backend' }));
  app.get('/health/dependencies', async (request, reply) => {
    if (!(await requireLocalOrAdmin(request, reply))) return;
    return { dependencies: dependencyHealth() };
  });
  app.get('/health/metrics', async (request, reply) => {
    if (!(await requireLocalOrAdmin(request, reply))) return;
    return { api: apiMetrics, upstream: upstreamMetrics(), conversions: conversionMetrics() };
  });
  app.get('/health/ready', async (_request, reply) => {
    try { stateDatabase(); getServerConfig(); return { status: 'ready', apiVersion: 1 }; }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });
  app.get('/openapi.json', async (request, reply) => {
    if (!(await requireLocalOrAdmin(request, reply))) return;
    return openapi;
  });

  const catalogLinks = withParentalControls(async (_request: HttpRequest) => {
    const items = listNativeLibraryItems({ sort: 'recent', limit: 60 });
    return HttpResponse.json({ items });
  });

  function register(path: string, methods: string[], service: Record<string, unknown>, legacyPath = path) {
    for (const method of methods.includes('GET') && !methods.includes('HEAD') ? [...methods, 'HEAD'] : methods) app.route({
      method: method as 'GET', url: path,
      handler: async (incoming, reply) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const peer = resolvePeer(incoming.raw.socket.remoteAddress || '', headers, trustedProxies, allowProxyPairing);
        headers.set('x-request-id',String(reply.getHeader('x-request-id')));
        headers.delete('x-homestream-socket'); headers.delete('x-homestream-proof');
        const controller = new AbortController();
        const onClose = () => { if (!reply.raw.writableFinished) controller.abort(); };
        incoming.raw.once('aborted', () => controller.abort());
        reply.raw.once('close', onClose);
        const host = headers.get('host') || 'localhost';
        const forwardedProto = peerFromTrustedProxy(incoming.raw.socket.remoteAddress || '')
          ? headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
          : undefined;
        const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : incoming.protocol;
        const origin = process.env.HOMESTREAM_EXTERNAL_URL || `${protocol}://${host}`;
        const url = new URL(incoming.raw.url || '/', origin);
        // Canonical v1 endpoints execute the same services and policy as legacy routes.
        if (path.startsWith('/api/v1/')) url.pathname = url.pathname.replace(/^\/api\/v1\//, '/api/');
        const request = new HttpRequest(url, {
          method: incoming.method, headers, signal: controller.signal,
          body: ['GET', 'HEAD'].includes(incoming.method) ? undefined : incoming.body ? new Uint8Array(incoming.body as Buffer).buffer : undefined,
        });
        try {
          const response = await runUpstreamContext(() => runRequest(request, peer, async () => {
            const authorized = await authenticate(request);
            if (authorized instanceof HttpResponse) return authorized;
            const nativeProtected = authorized.nextUrl.pathname.startsWith('/api/mobile/v1/') && !operationFor(authorized.nextUrl.pathname,authorized.method)?.public;
            const invalid = nativeProtected ? undefined : await validateApiRequest(authorized);
            if (invalid) return invalid;
            const params = { ...incoming.params as Record<string, string | string[]> };
            if (typeof params['*'] === 'string') params.path = params['*'].split('/');
            const handler = service[incoming.method === 'HEAD' && !service.HEAD ? 'GET' : incoming.method] as Handler;
            // Use effective request context after authorization rewrites.
            return withPlaybackRequestCleanup(
              async () => runRequest(authorized, peer, () => handler(authorized, { params: Promise.resolve(params) })),
              authorized.signal,
            );
          }));
          if (response.status < 400 && isAppActivityRoute(incoming.method, url.pathname, url.searchParams)) {
            notifyAppActivity();
          }
          reply.code(response.status);
          for (const [name, value] of response.headers) if (name !== 'set-cookie') reply.header(name, value);
          const cookies = response.headers.getSetCookie();
          if (cookies.length) reply.header('set-cookie', cookies);
          if (!response.headers.has('cache-control')) reply.header('cache-control', 'no-store');
          reply.header('x-content-type-options', 'nosniff');
          if (incoming.method === 'HEAD') { await response.body?.cancel(); return reply.send(); }
          return reply.send(response.body ? Readable.fromWeb(response.body as import('node:stream/web').ReadableStream) : null);
        } catch (error) {
          // Do not log upstream error objects: they can include tokens or URLs.
          log.error('API request failed', { method: incoming.method, route: legacyPath, type: error instanceof Error ? error.name : 'unknown', message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined, requestId: reply.getHeader('x-request-id') });
          return reply.code(500).header('cache-control', 'no-store').send({ error: 'API request failed' });
        }
      },
    });
  }
  for (const route of routes) {
    register(route.path, route.methods, route.service);
    if (!route.path.startsWith('/api/mobile/')) register(route.path.replace('/api/', '/api/v1/'), route.methods, route.service, route.path);
  }
  register('/api/catalog-links', ['GET'], { GET: catalogLinks });
  register('/api/v1/catalog-links', ['GET'], { GET: catalogLinks });

  const toRawHttpRequest = (incoming: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const controller = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) controller.abort(); };
    incoming.raw.once('aborted', () => controller.abort());
    reply.raw.once('close', onClose);
    const host = headers.get('host') || 'localhost';
    const forwardedProto = peerFromTrustedProxy(incoming.raw.socket.remoteAddress || '')
      ? headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
      : undefined;
    const protocol = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : incoming.protocol;
    const origin = process.env.HOMESTREAM_EXTERNAL_URL || `${protocol}://${host}`;
    const url = new URL(incoming.raw.url || '/', origin);
    headers.delete('x-homestream-socket');
    headers.delete('x-homestream-proof');
    return new HttpRequest(url, {
      method: incoming.method,
      headers,
      signal: controller.signal,
      body: ['GET', 'HEAD', 'OPTIONS'].includes(incoming.method) ? undefined : incoming.body ? new Uint8Array(incoming.body as Buffer).buffer : undefined,
    });
  };

  for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS'] as const) {
    app.route({
      method,
      url: '/rest/:method',
      handler: async (incoming, reply) => {
        const req = toRawHttpRequest(incoming, reply);
        const peer = resolvePeer(incoming.raw.socket.remoteAddress || '', req.headers, trustedProxies, allowProxyPairing);
        const methodParam = (incoming.params as { method?: string }).method || '';
        const response = await runUpstreamContext(() => runRequest(req, peer, () => handleOpenSubsonicRequest(methodParam, req)));
        reply.code(response.status);
        for (const [name, value] of response.headers) reply.header(name, value);
        if (incoming.method === 'HEAD') { await response.body?.cancel(); return reply.send(); }
        return reply.send(response.body ? Readable.fromWeb(response.body as import('node:stream/web').ReadableStream) : null);
      },
    });
  }

  for (const method of ['GET', 'HEAD'] as const) {
    app.route({
      method,
      url: '/api/books-torznab',
      handler: async (incoming, reply) => {
        const req = toRawHttpRequest(incoming, reply);
        const response = await runUpstreamContext(() => handleBooksTorznabRequest(req));
        reply.code(response.status);
        for (const [name, value] of response.headers) reply.header(name, value);
        if (incoming.method === 'HEAD') { await response.body?.cancel(); return reply.send(); }
        return reply.send(response.body ? Readable.fromWeb(response.body as import('node:stream/web').ReadableStream) : null);
      },
    });
  }

  return app;
}
