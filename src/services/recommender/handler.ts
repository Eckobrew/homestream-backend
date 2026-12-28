import { HttpRequest, HttpResponse } from '@/http';
import { readState } from '@/state/database';
import { withParentalControls, activeProfile } from '@/lib/parental-controls';
import { requestParentalProfile } from '@/lib/parental-runtime';
import { readSession } from '@/lib/session';
import { isLocallyPairedDeviceToken } from '@/lib/devices';
import { isKids } from '@/lib/parental-store';
import { isRequestLocalOrTailscale } from '@/lib/network';
import { standaloneRecommender, type ModelStage } from '@/recommender/engine';
import { rankingReportStatus } from '@/recommender/ranking-evaluation-store';
import { wakeRemoteLlmIfNeeded } from '@/recommender/llm-wol';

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

  const exportFmt = request.nextUrl.searchParams.get('export');
  if (exportFmt === 'ranking-report') {
    const { report } = rankingReportStatus();
    if (!report) return json({ error: 'Ranking evaluation is collecting snapshots; no report published yet' }, 409);
    return HttpResponse.json(report, { headers: { 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="homestream-ranking-report.json"' } });
  }
  if (exportFmt === 'jsonl') {
    const limit = Number(request.nextUrl.searchParams.get('limit') || 5000);
    const body = standaloneRecommender.exportDatasetJsonl(limit);
    return new HttpResponse(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': 'attachment; filename="homestream-recommender-events.jsonl"',
        'Cache-Control': 'no-store',
      },
    });
  }

  return json(standaloneRecommender.status());
}

async function handlePOST(request: HttpRequest) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  const body = await request.json().catch(() => ({})) as {
    action?: string;
    profileId?: string;
    stage?: ModelStage;
    blendWeight?: number;
    checkpointId?: string;
    note?: string;
    limit?: number;
  };

  const action = body.action || '';

  if (action === 'warm-start') {
    const profiles = readState<Array<{ id: string; historyUserId?: string; name: string }>>('profiles', []);
    const targets = body.profileId
      ? [body.profileId]
      : (profiles.length ? profiles.map(p => p.historyUserId || p.id) : ['default']);
    if (targets.some(pid => !profiles.some(p => p.id === pid || p.historyUserId === pid))) return json({ error: 'Unknown profile' }, 400);
    const jobs = targets.map(pid => ({ profileId: pid, jobId: standaloneRecommender.queueWarmStart(pid) }));
    return json({ success: true, queued: true, jobs }, 202);
  }

  if (action === 'checkpoint') {
    const profiles = readState<Array<{ id: string; historyUserId?: string; name: string }>>('profiles', []);
    const pid = body.profileId || profiles[0]?.historyUserId || profiles[0]?.id || 'default';
    const checkpoint = standaloneRecommender.createCheckpoint(pid, body.note || 'Admin checkpoint');
    return json({ success: true, checkpoint, status: standaloneRecommender.status() });
  }

  if (action === 'rollback') {
    if (!body.checkpointId) return json({ error: 'checkpointId is required' }, 400);
    const res = standaloneRecommender.rollbackToCheckpoint(body.checkpointId);
    if (!res.ok) return json({ error: 'Checkpoint not found' }, 404);
    return json({ success: true, ...res, status: standaloneRecommender.status() });
  }

  if (action === 'set-stage') {
    if(body.stage && body.stage!=='shadow' && process.env.RECOMMENDER_ALLOW_PROMOTION!=='1')return json({error:'Learning-only mode: live promotion is disabled'},409);
    if (!body.stage || !['shadow', 'blended', 'live'].includes(body.stage)) {
      return json({ error: 'stage must be shadow, blended, or live' }, 400);
    }
    const stageConfig = standaloneRecommender.saveStageConfig({
      stage: body.stage,
      ...(body.blendWeight !== undefined ? { blendWeight: body.blendWeight } : {}),
    });
    return json({ success: true, stageConfig, status: standaloneRecommender.status() });
  }

  if (action === 'retrieve-preview') {
    const profiles = readState<Array<{ id: string; historyUserId?: string; name: string }>>('profiles', []);
    const pid = body.profileId || profiles[0]?.historyUserId || profiles[0]?.id || 'default';
    const preview = standaloneRecommender.previewRetrieval(pid, Math.min(30, Math.max(1, Number(body.limit || 12))));
    return json({ success: true, preview });
  }

  if (action === 'wake-llm') {
    const result = await wakeRemoteLlmIfNeeded({ force: true });
    return json({ success: result.alreadyAwake || result.woke, ...result, status: standaloneRecommender.status() });
  }

  return json({ error: 'Unsupported action' }, 400);
}

export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
