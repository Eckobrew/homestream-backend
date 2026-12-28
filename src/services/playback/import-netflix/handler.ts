import { log } from '@/log';
import { HttpRequest, HttpResponse } from '@/http';
import { withParentalControls } from '@/lib/parental-controls';
import { requestParentalProfile } from '@/lib/parental-runtime';
import { resolveProfileId } from '@/lib/profiles';
import { readSession } from '@/lib/session';
import { isRequestLocalOrTailscale } from '@/lib/network';
import { importNetflixCatalogHistory } from '@/lib/netflix-import';

async function handlePOST(request: HttpRequest) {
  try {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    const rawText = await request.text();
    if (!rawText) {
      return HttpResponse.json({ error: 'Request body is required' }, { status: 400 });
    }

    let csvText = '';
    let userId: string | undefined;
    let dryRun = false;
    let continueWatchingLimit: number | undefined;

    if (contentType.includes('text/csv') || contentType.includes('text/plain')) {
      csvText = rawText;
    } else {
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return HttpResponse.json({ error: 'Invalid JSON' }, { status: 400 });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return HttpResponse.json({ error: 'JSON object required' }, { status: 400 });
      }
      const payload = body as Record<string, unknown>;
      if (typeof payload.csv !== 'string' || !payload.csv.trim()) {
        return HttpResponse.json({ error: 'Non-empty "csv" string is required' }, { status: 400 });
      }
      csvText = payload.csv;
      if (typeof payload.userId === 'string') userId = payload.userId;
      if (typeof payload.dryRun === 'boolean') dryRun = payload.dryRun;
      if (typeof payload.continueWatchingLimit === 'number' && Number.isInteger(payload.continueWatchingLimit) && payload.continueWatchingLimit >= 0) {
        continueWatchingLimit = payload.continueWatchingLimit;
      }
    }

    const authorizedProfile = requestParentalProfile();
    const session = authorizedProfile ? null : await readSession(request.cookies.get('homeflix_session')?.value, 'web');
    const effectiveProfileId = authorizedProfile?.historyUserId || authorizedProfile?.id || (
      session && !(await isRequestLocalOrTailscale(request)).isLocalOrTailscale
        ? session.activeProfileId || session.id
        : userId || request.cookies.get('homeflix_profile_id')?.value
    ) || 'default';
    const nativeProfileId = authorizedProfile?.historyUserId || authorizedProfile?.id || (await resolveProfileId(effectiveProfileId)) || 'default';

    const result = await importNetflixCatalogHistory(nativeProfileId, csvText, { dryRun, continueWatchingLimit });
    return HttpResponse.json({ success: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to import Netflix watch history';
    if (message.startsWith('Invalid Netflix CSV')) {
      return HttpResponse.json({ error: message }, { status: 400 });
    }
    log.error('Error importing Netflix watch history:', err);
    return HttpResponse.json({ error: 'Failed to import Netflix watch history' }, { status: 500 });
  }
}

export const POST = withParentalControls(handlePOST);
