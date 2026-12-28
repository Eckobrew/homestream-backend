import { HttpRequest, HttpResponse } from '@/http';
import { addToWatchlist, getWatchlist, removeFromWatchlist } from '@/lib/profile-features';
import { withParentalControls } from '@/lib/parental-controls';
import { requestParentalProfile } from '@/lib/parental-runtime';

function activeProfileId(request: HttpRequest, bodyUserId?: unknown): string {
  const pinned = requestParentalProfile();
  if (pinned?.id) return pinned.historyUserId || pinned.id;
  if (typeof bodyUserId === 'string' && bodyUserId.trim()) return bodyUserId.trim();
  return request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value || 'default';
}

async function handleGET(request: HttpRequest) {
  const profileId = activeProfileId(request);
  return HttpResponse.json({ items: getWatchlist(profileId) });
}

async function handlePOST(request: HttpRequest) {
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const profileId = activeProfileId(request, body.userId);
  const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!itemId || !title) {
    return HttpResponse.json({ error: 'itemId and title are required' }, { status: 400 });
  }
  const type = body.type === 'Series' ? 'Series' : 'Movie';
  const posterUrl = typeof body.posterUrl === 'string' ? body.posterUrl : undefined;
  const year = typeof body.year === 'number' && Number.isFinite(body.year) ? body.year : undefined;
  const item = addToWatchlist(profileId, { itemId, title, type, posterUrl, year });
  return HttpResponse.json({ success: true, item, items: getWatchlist(profileId) });
}

async function handleDELETE(request: HttpRequest) {
  const profileId = activeProfileId(request);
  const { searchParams } = new URL(request.url);
  const itemId = searchParams.get('itemId') || '';
  if (!itemId) {
    return HttpResponse.json({ error: 'itemId is required' }, { status: 400 });
  }
  const removed = removeFromWatchlist(profileId, itemId);
  return HttpResponse.json({ success: removed, items: getWatchlist(profileId) });
}

export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
export const DELETE = withParentalControls(handleDELETE);
