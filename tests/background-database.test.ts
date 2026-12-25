import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backgroundDatabaseTask } from '../src/lib/background-database';
import { closeStateDatabases, initializeDatabase, stateDatabase, stateTransaction } from '../src/state/database';
import { ensureYouTubeTables } from '../src/lib/youtube';

test('failed commits and nested work release the writer without committing partial state', () => {
  const parent = join(process.cwd(), '../test-results');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'state-transaction-'));
  const db = initializeDatabase(join(directory, 'state.sqlite'));
  const api = initializeDatabase(join(directory, 'state.sqlite'));
  try {
    db.exec('CREATE TABLE progress(id INTEGER PRIMARY KEY, position INTEGER); INSERT INTO progress VALUES(1,0)');
    stateTransaction(db, () => {
      db.exec('UPDATE progress SET position=10');
      assert.throws(() => stateTransaction(db, () => {
        db.exec('UPDATE progress SET position=100; INSERT INTO missing_table VALUES(1)');
      }), /missing_table/);
      assert.equal(db.prepare('SELECT position FROM progress').get()!.position, 10);
    });
    assert.equal(db.isTransaction, false);
    api.exec('UPDATE progress SET position=20');
    db.exec('CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)');
    assert.throws(() => stateTransaction(db, () => db.exec('INSERT INTO child VALUES(123)')), /FOREIGN KEY/);
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM child').get()!.n, 0);
    api.exec('UPDATE progress SET position=30');
  } finally { api.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('worker boundaries release swallowed transactions before awaiting and after async failures', async () => {
  const parent = join(process.cwd(), '../test-results');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'worker-boundary-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  const worker = stateDatabase();
  const api = initializeDatabase(join(directory, 'homestream.sqlite'));
  worker.exec('CREATE TABLE progress(position INTEGER); INSERT INTO progress VALUES(0)');
  try {
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    await assert.rejects(backgroundDatabaseTask('swallowed failure', () => {
      try { worker.exec('BEGIN IMMEDIATE; UPDATE progress SET position=99; INSERT INTO missing_table VALUES(1)'); } catch {}
      return waiting;
    }), /swallowed failure/);
    assert.equal(worker.isTransaction, false);
    api.exec('UPDATE progress SET position=10');
    resume();
    await assert.rejects(backgroundDatabaseTask('async swallowed failure', async () => {
      await Promise.resolve();
      try { worker.exec('BEGIN IMMEDIATE; UPDATE progress SET position=99; INSERT INTO missing_table VALUES(1)'); } catch {}
    }), /async swallowed failure/);
    api.exec('UPDATE progress SET position=20');
    assert.equal(api.prepare('SELECT position FROM progress').get()!.position, 20);
    let batchFinished = false;
    const batch = backgroundDatabaseTask('writer fairness', () => stateTransaction(worker, () => worker.exec('UPDATE progress SET position=30')))
      .then(() => { batchFinished = true; });
    await new Promise<void>((resolve, reject) => setTimeout(() => {
      try {
        assert.equal(batchFinished, false, 'the worker must yield before starting another batch');
        api.exec('UPDATE progress SET position=40');
        resolve();
      } catch (error) { reject(error); }
    }, 1));
    await batch;
    assert.equal(api.prepare('SELECT position FROM progress').get()!.position, 40);
  } finally {
    api.close(); closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a swallowed legacy migration error cannot retain the database write lock', () => {
  const parent = join(process.cwd(), '../test-results');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'migration-lock-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  const worker = stateDatabase();
  const api = initializeDatabase(join(directory, 'homestream.sqlite'));
  try {
    // An incomplete legacy schema fails after BEGIN and CREATE, before COMMIT.
    worker.exec('CREATE TABLE youtube_subscriptions(id TEXT PRIMARY KEY); CREATE TABLE progress(position INTEGER); INSERT INTO progress VALUES(0)');
    ensureYouTubeTables();
    assert.equal(worker.isTransaction, false);
    assert.equal(worker.prepare("SELECT 1 FROM sqlite_master WHERE name='youtube_subscriptions_new'").get(), undefined);
    api.exec('UPDATE progress SET position=10');
  } finally {
    api.close(); closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
