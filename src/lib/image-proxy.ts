import { cachedArtwork } from './artwork-cache';
import { getHomeflixProfiles } from './profiles';
import { isKids } from './parental-store';
import { activeProfile, guardKidsRequest } from './parental-controls';
import { HttpRequest } from '@/http';

const fallback = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

function wrapResponse(res: Response, method: string): Response {
  if (method === 'HEAD') {
    return new Response(null, { status: res.status, headers: res.headers });
  }
  return res;
}

/** Public image-only proxy for TMDB artwork and cast receiver images. */
export async function handleImage(request: HttpRequest): Promise<Response> {
  if ((await getHomeflixProfiles()).some(isKids)) {
    try {
      const profile = await activeProfile(request);
      if (!profile) throw new Error('Profile required');
      if (isKids(profile)) {
        if (request.nextUrl.searchParams.has('url') || !request.nextUrl.searchParams.has('itemId')) throw new Error('Use scoped artwork');
        await guardKidsRequest(request, profile);
      }
    } catch {
      return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
  }
  const params = request.nextUrl.searchParams;
  try {
    const raw = params.get('url');
    if (raw) {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port && ['image.tmdb.org', 'images.unsplash.com'].includes(url.hostname)) {
        const result = await cachedArtwork(url.toString());
        if (result) return wrapResponse(result, request.method);
      }
    }
  } catch { /* Missing artwork has a valid, bounded image fallback. */ }
  return wrapResponse(
    new Response(fallback, {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    }),
    request.method
  );
}
