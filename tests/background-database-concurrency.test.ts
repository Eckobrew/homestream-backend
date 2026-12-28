import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { initializeDatabase } from '../src/state/database';

test('a separate background writer leaves progress writes available throughout a slow batch workload', async () => {
  // Match the supported deployment: both processes share a local SQLite file.
  // The source checkout/test-results can be an NFS mount on dev-builder.
  const directory = mkdtempSync(join(tmpdir(), 'writer-concurrency-'));
  const api = initializeDatabase(join(directory, 'homestream.sqlite'));
  api.exec('PRAGMA busy_timeout=500; CREATE TABLE bulk(id INTEGER PRIMARY KEY,payload BLOB); CREATE TABLE progress(n INTEGER); INSERT INTO progress VALUES(0)');
  const module = pathToFileURL(resolve('src/state/database.ts')).href;
  const source = `
    import {stateDatabase,stateWriteBatches,closeStateDatabases} from ${JSON.stringify(module)};
    const db=stateDatabase(), pause=new Int32Array(new SharedArrayBuffer(4));
    const insert=db.prepare('INSERT INTO bulk VALUES(?,zeroblob(16384))');
    process.send({ready:true});
    await new Promise(resolve=>process.once('message',resolve));
    stateWriteBatches(db,Array.from({length:512},(_,i)=>i),id=>{insert.run(id);Atomics.wait(pause,0,0,3);});
    closeStateDatabases();process.disconnect();
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    cwd: process.cwd(), env: { ...process.env, DATA_DIR: directory, HOMESTREAM_RECOMMENDATION_BACKGROUND: '1' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '', updates = 0, blocked = 0, maximumMs = 0;
  child.stderr?.on('data', data => { stderr = (stderr + data.toString()).slice(-3000); });
  const exited = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  let interval: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>(resolve => child.once('message', () => resolve())),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Background fixture failed to start')), 10000); }),
    ]);
    clearTimeout(timeout);
    interval = setInterval(() => {
      const start = performance.now();
      try { api.exec('UPDATE progress SET n=n+1'); updates++; }
      catch { blocked++; }
      maximumMs = Math.max(maximumMs, performance.now() - start);
    }, 10);
    child.send({start:true});
    const code = await Promise.race([exited, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Background workload did not finish')), 15000); })]);
    assert.equal(code, 0, stderr);
    assert.equal(blocked, 0, 'progress must not time out waiting for a writer');
    assert.ok(updates >= 30, `${updates} progress updates completed`);
    assert.ok(maximumMs < 1000, `${maximumMs}ms worst progress write`);
    assert.equal(api.prepare('SELECT COUNT(*) n FROM bulk').get()!.n, 512);
    console.info('Concurrent writer validation', { updates, blocked, maximumMs: Math.round(maximumMs) });
  } finally {
    clearInterval(interval); clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    api.close(); rmSync(directory, { recursive: true, force: true });
  }
});
