import { isLocalOrTailscaleIp } from './network';

/** Public origin is explicit: never trust a client-supplied forwarded host. */
export function publicOrigin(request: Request): string {
  const configured = process.env.HOMESTREAM_EXTERNAL_URL;
  if (configured) {
    try { return new URL(configured).origin; } catch { /* use request URL */ }
  }
  return new URL(request.url).origin;
}

export function validRequestOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  const configured = publicOrigin(request);
  const secureUpgrade = configured.replace(/^http:/, 'https:');
  if (!origin || origin === new URL(request.url).origin || origin === configured || origin === secureUpgrade) {
    return true;
  }
  const reqHost = request.headers.get('host');
  if (!reqHost) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.host.toLowerCase() !== reqHost.toLowerCase()) return false;
    const hostOnly = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return hostOnly === 'localhost' || isLocalOrTailscaleIp(hostOnly);
  } catch {
    return false;
  }
}

export function secureSessionCookie(request: Request): boolean {
  const origin = request.headers.get('origin');
  return (origin && validRequestOrigin(request) ? origin : publicOrigin(request)).startsWith('https:');
}
