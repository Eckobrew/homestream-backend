import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { closeStateDatabases, initializeDatabase } from '../src/state/database';
import { observationDatabase, pruneUnobservedExposures } from '../src/recommender/observations';

function fixture(count: number) {
  const parent = join(process.cwd(), '../test-results');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'retention-lock-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  const worker = observationDatabase();
  const api = initializeDatabase(join(directory, 'homestream.sqlite'));
  worker.exec(`BEGIN;
    WITH RECURSIVE items(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM items WHERE n+1<${count})
    INSERT INTO recommender_exposures
    SELECT 'profile','rec-'||n,'row','title-'||n,'feed',3,'model','[]',NULL,NULL,1,1,0,NULL,NULL,0,'[]',n FROM items;
    COMMIT;`);
  return { worker, api, close() {
    if (api.isTransaction) api.exec('ROLLBACK');
    api.close(); closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  } };
}

function observe(db: DatabaseSync, profile: string, recommendation: string, key: string) {
  db.prepare(`INSERT INTO recommender_observations
    (profile_id,recommendation_id,content_key,row_id,event_type,watch_seconds,created_at,dedupe_key)
    VALUES(?,?,?,'row','watch',60,1,?)`).run(profile, recommendation, key, `${profile}:${recommendation}:${key}`);
}

test('empty exposure retention stays read-only while the API owns the writer', () => {
  const { worker, api, close } = fixture(20000);
  try {
    worker.exec('PRAGMA busy_timeout=20');
    api.exec("BEGIN IMMEDIATE; INSERT INTO metadata VALUES('progress-probe','1')");
    // SQLite claims the writer even for a DELETE that cannot remove anything.
    assert.throws(() => worker.exec('DELETE FROM recommender_exposures WHERE rowid IN (SELECT rowid FROM recommender_exposures LIMIT 0)'), /locked/);
    assert.equal(pruneUnobservedExposures(worker), 0);
    assert.equal(worker.isTransaction, false);
    api.exec("UPDATE metadata SET value='2' WHERE name='progress-probe'; COMMIT");
    assert.equal(worker.prepare("SELECT value FROM metadata WHERE name='progress-probe'").get()!.value, '2');
  } finally { close(); }
});

test('retention preserves pending observations and the newest 20,000 unobserved exposures', () => {
  const { worker, api, close } = fixture(20300);
  try {
    observe(api, 'profile', 'rec-0', 'title-0');
    observe(api, 'profile', 'rec-1', 'title-1');
    // Other profiles or titles must not protect an unrelated exposure.
    observe(api, 'other-profile', 'rec-2', 'title-2');
    observe(api, 'profile', 'rec-3', 'other-title');
    assert.equal(pruneUnobservedExposures(worker), 298);
    assert.equal(worker.prepare('SELECT COUNT(*) n FROM recommender_exposures').get()!.n, 20002);
    for (const id of ['rec-0', 'rec-1', 'rec-300', 'rec-20299']) {
      assert.ok(worker.prepare('SELECT 1 FROM recommender_exposures WHERE recommendation_id=?').get(id));
    }
    for (const id of ['rec-2', 'rec-3', 'rec-299']) {
      assert.equal(worker.prepare('SELECT 1 FROM recommender_exposures WHERE recommendation_id=?').get(id), undefined);
    }
    assert.equal(pruneUnobservedExposures(worker), 0);
  } finally { close(); }
});

test('an observation arriving between selection and deletion protects its exposure', () => {
  const { worker, api, close } = fixture(20001);
  try {
    let observed = false;
    const concurrent = new Proxy(worker, {
      get(target, key) {
        if (key === 'exec') return (sql: string) => {
          if (!observed && sql === 'BEGIN IMMEDIATE') {
            observe(api, 'profile', 'rec-0', 'title-0');
            observed = true;
          }
          return target.exec(sql);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    assert.equal(pruneUnobservedExposures(concurrent), 0);
    assert.equal(observed, true);
    assert.ok(worker.prepare("SELECT 1 FROM recommender_exposures WHERE recommendation_id='rec-0'").get());
  } finally { close(); }
});
