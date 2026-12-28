import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { createSession } from '@/lib/session';
import { closeStateDatabases, stateDatabase, writeState } from '@/state/database';
import { observeRecommendation, recommendationDiagnostics, workerHeartbeat } from '@/lib/recommendation-observability';
import { refreshRankingReport } from '@/recommender/ranking-evaluation-store';

test('recommendationDiagnostics reports MiniLM shadow runs, offline evaluation, worker heartbeat, provider budgets and timings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-diag-'));
  const reportFile = join(directory, 'semantic-eval.json');
  const prevDir = process.env.DATA_DIR;
  const prevModelDir = process.env.SEMANTIC_MODEL_DIR;
  const prevEval = process.env.SEMANTIC_EVALUATION_REPORT;
  const prevMdb = process.env.MDBLIST_API_KEY;
  process.env.DATA_DIR = directory;
  process.env.SEMANTIC_MODEL_DIR = '/opt/native/minilm';
  process.env.SEMANTIC_EVALUATION_REPORT = reportFile;
  process.env.MDBLIST_API_KEY = '  demo-mdb-key  ';

  try {
    writeState('config', { tmdbApiKey: 'demo-tmdb', traktClientId: 'demo-trakt', traktEnabled: true });
    writeState('profiles', [{ id: 'p-nathan', name: 'Nathan', isAdministrator: true }]);
    await writeFile(reportFile, JSON.stringify({
      model: 'minilm:v1',
      scope: 'content-component comparison',
      holdoutTitles: 40,
      trainingTitles: 255,
      candidateTitles: 500,
      recallAt: 50,
      baselineRecall: 0.2,
      semanticRecall: 0.3,
      rssMb: 202.1,
      totalMs: 33944,
    }));

    const db = stateDatabase();
    db.exec(`CREATE TABLE IF NOT EXISTS recommendation_semantic_shadow (profile TEXT PRIMARY KEY,model TEXT NOT NULL,observed INTEGER NOT NULL,candidates INTEGER NOT NULL,scored INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recommendation_embeddings (id TEXT PRIMARY KEY,expires INTEGER NOT NULL);`);
    db.prepare('INSERT INTO recommendation_semantic_shadow VALUES(?,?,?,?,?)').run('p-nathan', 'minilm:v1', Date.now(), 1200, 16);
    db.prepare('INSERT INTO recommendation_embeddings VALUES(?,?)').run('movie:1', Date.now() + 60000);

    observeRecommendation('home-feed', 'success', 20);
    observeRecommendation('home-feed', 'success', 40);
    workerHeartbeat();

    const diag = await recommendationDiagnostics();
    assert.equal(diag.miniLM.mode, 'shadow');
    assert.equal(diag.miniLM.cachedEmbeddings, 1);
    assert.equal(diag.miniLM.latest.length, 1);
    assert.equal(diag.miniLM.latest[0].profile, 'Nathan');
    assert.equal(diag.miniLM.latest[0].scored, 16);
    assert.equal(diag.miniLM.latest[0].candidates, 1200);
    assert.equal(diag.miniLM.evaluation?.recallAt, 50);
    assert.equal(diag.miniLM.evaluation?.semanticRecall, 0.3);
    assert.equal(diag.worker.status, 'healthy');
    assert.ok((diag.worker.rssBytes || 0) > 0);
    assert.equal(diag.providers.find(p => p.provider === 'mdblist')?.enabled, true);
    const homeMetric = (diag.metrics as Array<{ kind: string; outcome: string; samples: number; averageMs: number; maximumMs: number }>)
      .find(m => m.kind === 'home-feed' && m.outcome === 'success');
    assert.equal(homeMetric?.samples, 2);
    assert.equal(homeMetric?.averageMs, 30);
    assert.equal(homeMetric?.maximumMs, 40);
  } finally {
    closeStateDatabases();
    if (prevDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prevDir;
    if (prevModelDir === undefined) delete process.env.SEMANTIC_MODEL_DIR; else process.env.SEMANTIC_MODEL_DIR = prevModelDir;
    if (prevEval === undefined) delete process.env.SEMANTIC_EVALUATION_REPORT; else process.env.SEMANTIC_EVALUATION_REPORT = prevEval;
    if (prevMdb === undefined) delete process.env.MDBLIST_API_KEY; else process.env.MDBLIST_API_KEY = prevMdb;
    await rm(directory, { recursive: true, force: true });
  }
});

test('recommendations metrics endpoint requires admin access and blocks kids profiles across web and mobile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'homestream-diag-auth-'));
  const prevDir = process.env.DATA_DIR;
  const prevSecret = process.env.HOMESTREAM_SESSION_SECRET;
  const prevMobileToken = process.env.HOMESTREAM_MOBILE_TOKEN;
  process.env.DATA_DIR = directory;
  process.env.HOMESTREAM_SESSION_SECRET = 'test-diagnostics-session-secret-32-chars';
  process.env.HOMESTREAM_MOBILE_TOKEN = 'test-diagnostics-mobile-token-32-chars';
  writeState('config', { tmdbApiKey: '' });
  writeState('profiles', [
    { id: 'admin-p', name: 'Admin', isAdministrator: true, isKids: false },
    { id: 'user-p', name: 'Member', isAdministrator: false, isKids: false },
    { id: 'kids-p', name: 'Kid', isAdministrator: false, isKids: true, kidsRating: 'PG' },
  ]);
  const app = createApp();
  try {
    const adminWeb = await createSession({ id: 'admin-p', name: 'Admin', admin: true }, 'web');
    const userWeb = await createSession({ id: 'user-p', name: 'Member', admin: false }, 'web');
    const kidsWeb = await createSession({ id: 'admin-p', name: 'Admin', admin: true, activeProfileId: 'kids-p' }, 'web');
    const adminMobile = await createSession({ id: 'admin-p', name: 'Admin', admin: true }, 'mobile');
    const userMobile = await createSession({ id: 'user-p', name: 'Member', admin: false }, 'mobile');

    const adminRes = await app.inject({ method: 'GET', url: '/api/v1/recommendations?metrics=true&userId=admin-p', headers: { cookie: `homeflix_session=${adminWeb}` } });
    assert.equal(adminRes.statusCode, 200);
    assert.ok(adminRes.json().diagnostics);
    assert.ok(Array.isArray(adminRes.json().diagnostics.providers));

    const userRes = await app.inject({ method: 'GET', url: '/api/v1/recommendations?metrics=true&userId=user-p', headers: { cookie: `homeflix_session=${userWeb}` } });
    assert.equal(userRes.statusCode, 403);

    // Query parameter spoofing cannot switch an admin session into a kids profile.
    const spoofedKidsRes = await app.inject({ method: 'GET', url: '/api/v1/recommendations?metrics=true&userId=kids-p', headers: { cookie: `homeflix_session=${adminWeb}` } });
    assert.equal(spoofedKidsRes.statusCode, 200);

    // A session actively switched to a kids profile must be denied metrics access.
    const kidsRes = await app.inject({ method: 'GET', url: '/api/v1/recommendations?metrics=true', headers: { cookie: `homeflix_session=${kidsWeb}` } });
    assert.equal(kidsRes.statusCode, 403);

    const mobileAdminRes = await app.inject({ method: 'GET', url: '/api/mobile/v1/recommendations?metrics=true&userId=admin-p', headers: { authorization: `Bearer ${adminMobile}` } });
    assert.equal(mobileAdminRes.statusCode, 200);
    assert.ok(mobileAdminRes.json().diagnostics);

    const mobileUserRes = await app.inject({ method: 'GET', url: '/api/mobile/v1/recommendations?metrics=true&userId=user-p', headers: { authorization: `Bearer ${userMobile}` } });
    assert.equal(mobileUserRes.statusCode, 403);

    refreshRankingReport(Date.now(), true);
    const rankingReport = await app.inject({ method: 'GET', url: '/api/v1/recommender?export=ranking-report&userId=admin-p', headers: { cookie: `homeflix_session=${adminWeb}` } });
    assert.equal(rankingReport.statusCode, 200);
    assert.equal(rankingReport.json().scope, 'end-to-end-ranking');
    assert.equal(rankingReport.json().passed, false);
    assert.match(String(rankingReport.headers['content-disposition']), /ranking-report.json/);
    const mobileRanking = await app.inject({ method: 'GET', url: '/api/mobile/v1/recommender?export=ranking-report&userId=admin-p', headers: { authorization: `Bearer ${adminMobile}` } });
    assert.equal(mobileRanking.statusCode, 200);
    for (const [userId, session] of [['user-p', userWeb], ['kids-p', kidsWeb]]) {
      const forbidden = await app.inject({ method: 'GET', url: `/api/v1/recommender?export=ranking-report&userId=${userId}`, headers: { cookie: `homeflix_session=${session}` } });
      assert.equal(forbidden.statusCode, 403);
    }
  } finally {
    await app.close();
    closeStateDatabases();
    if (prevDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prevDir;
    if (prevSecret === undefined) delete process.env.HOMESTREAM_SESSION_SECRET; else process.env.HOMESTREAM_SESSION_SECRET = prevSecret;
    if (prevMobileToken === undefined) delete process.env.HOMESTREAM_MOBILE_TOKEN; else process.env.HOMESTREAM_MOBILE_TOKEN = prevMobileToken;
    await rm(directory, { recursive: true, force: true });
  }
});
