import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { closeStateDatabases, writeState } from '@/state/database';
import { createAccount } from '@/lib/accounts';
import { createSession } from '@/lib/session';
import { activeProfile } from '@/lib/parental-controls';
import { HttpRequest } from '@/http';

const directory = mkdtempSync(join(tmpdir(), 'homestream-auth-audit-'));
const previous = { ...process.env };
process.env.DATA_DIR = directory;
process.env.HOMESTREAM_SESSION_SECRET = 'auth-audit-test-secret-at-least-32-characters';
const account = createAccount({ username: 'audit-user', password: 'test-password' });
const other = createAccount({ username: 'audit-other', password: 'other-password' });
writeState('profiles', [
  { id: 'audit-first', name: 'First', accountId: account.id },
  { id: 'audit-second', name: 'Second', accountId: account.id },
  { id: 'audit-foreign', name: 'Foreign', accountId: other.id },
]);
const app = createApp();
test.after(async () => {
  await app.close(); closeStateDatabases(); process.env = previous;
  rmSync(directory, { recursive: true, force: true });
});

test('signed profiles resist query/cookie tampering and allow only owned profile selections', async () => {
  const token = await createSession({ id: 'audit-first', name: 'User', accountId: account.id, activeProfileId: 'audit-first' }, 'web');
  const headers = { cookie: `homeflix_session=${token}; homeflix_profile_id=audit-foreign` };
  assert.equal((await activeProfile(new HttpRequest('http://localhost/api/home?userId=audit-foreign', { headers })))?.id, 'audit-first');
  const denied = await app.inject({ method: 'POST', url: '/api/v1/profiles', remoteAddress: '203.0.113.71', headers, payload: { action: 'select', profileId: 'audit-foreign' } });
  assert.equal(denied.statusCode, 403);
  const selected = await app.inject({ method: 'POST', url: '/api/v1/profiles', remoteAddress: '203.0.113.71', headers, payload: { action: 'select', profileId: 'audit-second' } });
  assert.equal(selected.statusCode, 200);
  const sessionCookie = selected.cookies.find(cookie => cookie.name === 'homeflix_session');
  assert.ok(sessionCookie);
  const updated = await activeProfile(new HttpRequest('http://localhost/api/home?userId=audit-foreign', { headers: { cookie: `homeflix_session=${sessionCookie.value}` } }));
  assert.equal(updated?.id, 'audit-second');
});

test('zero-profile accounts never inherit another accounts profiles', async () => {
  const empty = createAccount({ username: 'audit-empty', password: 'test-password' });
  const token = await createSession({ id: empty.id, name: 'Empty', accountId: empty.id }, 'web');
  const response = await app.inject({ url: '/api/v1/profiles', remoteAddress: '203.0.113.72', headers: { cookie: `homeflix_session=${token}` } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().profiles, []);
  const selected = await activeProfile(new HttpRequest('http://localhost/api/home?userId=audit-first', { headers: { cookie: `homeflix_session=${token}` } }));
  assert.equal(selected?.id, empty.id);
});

test('a device can switch profiles immediately without exposing the previous profiles remote commands', async () => {
  const heartbeat = async (profileId: string) => {
    const token = await createSession({ id: profileId, activeProfileId: profileId, name: 'Viewer', accountId: account.id }, 'web');
    return app.inject({ method: 'POST', url: '/api/v1/sessions/heartbeat', remoteAddress: '192.168.1.77',
      headers: { cookie: `homeflix_session=${token}` }, payload: {
        deviceId: 'profile-switch-device', deviceType: 'web', mediaType: 'video', title: 'Test',
      } });
  };
  assert.equal((await heartbeat('audit-first')).statusCode, 200);
  const switched = await heartbeat('audit-second');
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json().session.profileId, 'audit-second');
});

test('Subsonic permits normal browsing beyond 30 requests and limits failed credentials', async () => {
  for (let i = 0; i < 35; i++) {
    const response = await app.inject({ url: '/rest/ping.view?u=audit-user&p=test-password&f=json', remoteAddress: '203.0.113.73' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json()['subsonic-response'].status, 'ok');
  }
  for (let i = 0; i < 30; i++) {
    const response = await app.inject({ url: '/rest/ping.view?u=audit-user&p=wrong&f=json', remoteAddress: '203.0.113.74' });
    assert.equal(response.json()['subsonic-response'].status, 'failed');
  }
  const blocked = await app.inject({ url: '/rest/ping.view?u=audit-user&p=wrong&f=json', remoteAddress: '203.0.113.74' });
  assert.equal(blocked.statusCode, 429);
});
