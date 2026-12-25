import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeDatabase } from '../src/state/database';

test('a background reader does not block playback progress writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'playback-database-'));
  const file = join(directory, 'state.sqlite');
  const api = initializeDatabase(file);
  const worker = initializeDatabase(file);
  try {
    api.exec('CREATE TABLE progress(position INTEGER); INSERT INTO progress VALUES(0)');
    worker.exec('BEGIN');
    assert.equal(worker.prepare('SELECT position FROM progress').get()!.position, 0);
    api.exec('UPDATE progress SET position=10');
    assert.equal(api.prepare('SELECT position FROM progress').get()!.position, 10);
    assert.equal(worker.prepare('SELECT position FROM progress').get()!.position, 0);
    worker.exec('COMMIT');
    assert.equal(worker.prepare('SELECT position FROM progress').get()!.position, 10);
  } finally {
    worker.close(); api.close();
    await rm(directory, { recursive: true, force: true });
  }
});
