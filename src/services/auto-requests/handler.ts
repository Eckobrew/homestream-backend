import { HttpRequest, HttpResponse } from '@/http';
import { withParentalControls, activeProfile } from '@/lib/parental-controls';
import { requestParentalProfile } from '@/lib/parental-runtime';
import { readSession } from '@/lib/session';
import { isLocallyPairedDeviceToken } from '@/lib/devices';
import { isKids } from '@/lib/parental-store';
import { isRequestLocalOrTailscale } from '@/lib/network';
import {
  autoRequestStatus,
  evictAutoManagedItem,
  runAutoRequestCycle,
  saveAutoRequestSettings,
  setAutoManagedPinned,
} from '@/lib/auto-requests';

const json = (data: unknown, status = 200) => HttpResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

async function requireAdmin(request: HttpRequest): Promise<HttpResponse | null> {
  const token = request.headers.get('authorization')?.replace(/^Bearer /i, '') || '';
  const session = await readSession(token || request.cookies.get('homeflix_session')?.value, token ? 'mobile' : 'web');
  const paired = token && isLocallyPairedDeviceToken(token) ? await activeProfile(request) : null;
  const admin = session
    ? session.admin
    : paired
      ? !isKids(paired) && paired.isAdministrator !== false
      : (await isRequestLocalOrTailscale(request)).isLocalOrTailscale;
  if (!admin || requestParentalProfile()?.isKids) {
    return json({ error: 'Administrator access required' }, 403);
  }
  return null;
}

async function handleGET(request: HttpRequest) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  return json(await autoRequestStatus());
}

async function handlePOST(request: HttpRequest) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'JSON object required' }, 400);
  }
  const action = String((body as Record<string, unknown>).action || '');
  if (action === 'save') {
    const rawSettings = (body as Record<string, unknown>).settings;
    if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
      return json({ error: 'settings object required' }, 400);
    }
    const settings = saveAutoRequestSettings(rawSettings as Record<string, unknown>);
    return json({ success: true, settings });
  }
  if (action === 'run') {
    const outcome = await runAutoRequestCycle();
    return json({ success: true, ...outcome, status: await autoRequestStatus() });
  }
  if (action === 'pin' || action === 'unpin') {
    const mediaKey = String((body as Record<string, unknown>).mediaKey || '');
    if (!mediaKey || !/^(movie|tv):\d+(?::s\d+)?$/.test(mediaKey)) {
      return json({ error: 'Valid mediaKey required' }, 400);
    }
    const updated = setAutoManagedPinned(mediaKey, action === 'pin');
    return updated ? json({ success: true }) : json({ error: 'Auto-managed item not found' }, 404);
  }
  if (action === 'evict') {
    const mediaKey = String((body as Record<string, unknown>).mediaKey || '');
    if (!mediaKey || !/^(movie|tv):\d+(?::s\d+)?$/.test(mediaKey)) {
      return json({ error: 'Valid mediaKey required' }, 400);
    }
    const evicted = await evictAutoManagedItem(mediaKey, 'Manual admin eviction');
    return evicted ? json({ success: true }) : json({ error: 'Item not found or pinned' }, 404);
  }
  return json({ error: 'Unknown auto-requests action' }, 400);
}

export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
