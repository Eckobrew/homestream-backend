import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractChromaprint, matchFingerprints } from '../src/lib/chromaprint';
import { cachedFingerprint, fingerprintIdentity, startIntroDetectionJob, waitForIntroDetection, shutdownIntroDetection } from '../src/lib/intro-fingerprints';
import { ensureNativeMediaTables, getNativeSkipSegments } from '../src/lib/native-media';
import { saveMediaEngineSettings } from '../src/lib/media-settings';
import { closeStateDatabases, stateDatabase } from '../src/state/database';

const available = spawnSync('fpcalc', ['-version']).status === 0 && spawnSync('ffmpeg', ['-version']).status === 0;
function audio(path: string, lead: number, seed: number) {
  const rate = 11025, seconds = lead + 38, data = Buffer.alloc(seconds * rate * 2);
  for (let i = 0; i < seconds * rate; i++) {
    const t = i / rate, shared = t >= lead && t < lead + 22;
    const time = shared ? t - lead : t;
    const note = Math.floor(time * 4);
    const freq = shared ? 170 + ((note * 37 + note * note * 11) % 390) : 90 + ((note * (seed + 17)) % 900);
    const sample = Math.sin(2 * Math.PI * freq * time) * 0.4 + Math.sin(2 * Math.PI * freq * 1.5 * time) * 0.15;
    data.writeInt16LE(Math.round(sample * 30000), i * 2);
  }
  const raw = path + '.pcm'; writeFileSync(raw, data);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', raw, path]);
}

test('real Chromaprint extraction finds the same music behind different cold opens', { skip: !available, timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chromaprint-audio-'));
  try {
    const a = join(directory, 'a.wav'), b = join(directory, 'b.wav');
    audio(a, 4, 7); audio(b, 13, 29);
    const left = await extractChromaprint(a, 0, 55), right = await extractChromaprint(b, 0, 55);
    const matches = matchFingerprints(left, right);
    assert.ok(matches.length, 'shared music was not detected');
    assert.ok(Math.abs(matches[0].startB - matches[0].startA - 9) < 0.5);
    assert.ok(matches[0].lengthSec >= 15);
    assert.ok(matches[0].confidence > 0.9);
    assert.ok(matches[0].startA >= 3 && matches[0].startA <= 6, `start ${matches[0].startA}`);
    assert.ok(matches[0].startA + matches[0].lengthSec <= 26.5, 'intro extends into the following scene');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('fingerprint cache persists, rejects corruption and invalidates changed media', { skip: !available, timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chromaprint-cache-'));
  process.env.DATA_DIR = directory;
  const path = join(directory, 'fixture.wav'); audio(path, 4, 12);
  const stat = statSync(path);
  const file = {id:'fixture',episode_id:'episode',file_path:path,file_size:stat.size,file_mtime_ms:Math.floor(stat.mtimeMs),source_revision:1,season_number:1,episode_number:1,duration_ticks:420000000};
  const signal = new AbortController().signal;
  try {
    const first = await cachedFingerprint(file, 0, 42, signal);
    const identity = fingerprintIdentity(file);
    closeStateDatabases();
    assert.deepEqual(await cachedFingerprint(file, 0, 42, signal), first);
    stateDatabase().exec("UPDATE native_audio_fingerprints SET fingerprint_json='broken'");
    assert.deepEqual(await cachedFingerprint(file, 0, 42, signal), first);
    const changed = new Date(stat.mtimeMs + 3000); utimesSync(path, changed, changed);
    assert.notEqual(fingerprintIdentity(file), identity);
    await cachedFingerprint(file, 0, 42, signal);
    assert.equal(stateDatabase().prepare('SELECT identity FROM native_audio_fingerprints').get()?.identity, fingerprintIdentity(file));
  } finally { closeStateDatabases(); rmSync(directory, { recursive: true, force: true }); }
});

test('cancelled extraction never starts a decoder', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(extractChromaprint('/does-not-exist', 0, 30, controller.signal));
});

test('a season scan publishes consensus segments, preserves edits, and reuses analysis after restart', { skip: !available, timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chromaprint-season-'));
  process.env.DATA_DIR = directory;
  ensureNativeMediaTables();
  saveMediaEngineSettings({ libraries: [{id:'fixture',name:'Shows',type:'tv',enabled:true,paths:[directory],scanIntervalMinutes:60,preferNfo:false,autoDownloadArtwork:false}] });
  const db = stateDatabase();
  db.prepare("INSERT INTO native_media_items(id,type,title,library_id,created_at,updated_at) VALUES('show','Series','Fixture','fixture','now','now')").run();
  try {
    for (let i = 1; i <= 3; i++) {
      const path = join(directory, `episode-${i}.wav`), lead = i * 7;
      audio(path, lead, i * 13);
      const stat = statSync(path);
      db.prepare('INSERT INTO native_media_episodes(id,series_id,season_number,episode_number,name) VALUES(?,?,1,?,?)').run(`ep-${i}`,'show',i,`Episode ${i}`);
      db.prepare('INSERT INTO native_media_files(id,item_id,episode_id,file_path,file_size,file_mtime_ms,duration_ticks,updated_at,library_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(`file-${i}`,'show',`ep-${i}`,path,stat.size,Math.floor(stat.mtimeMs),(lead+38)*10000000,'now','fixture');
    }
    db.prepare("UPDATE native_media_files SET manual_skip_json='[]' WHERE id='file-3'").run();
    assert.equal(startIntroDetectionJob('show', {seasonNumber:1}).started, true);
    const completed = await waitForIntroDetection();
    assert.equal(completed.error, undefined);
    assert.equal(completed.detected,3);
    assert.equal(completed.fingerprintsExtracted,3);
    assert.ok(getNativeSkipSegments('file-1').some(segment => segment.type === 'intro'));
    assert.deepEqual(getNativeSkipSegments('file-3'), []);
    closeStateDatabases();
    startIntroDetectionJob('show', {seasonNumber:1});
    const repeated = await waitForIntroDetection();
    assert.equal(repeated.error, undefined);
    assert.equal(repeated.fingerprintsExtracted,0);
    assert.equal(repeated.fingerprintsCached,0); // Completed unchanged season needs no extraction or matching.
    startIntroDetectionJob('show', {seasonNumber:1,force:true});
    const forced = await waitForIntroDetection();
    assert.equal(forced.error, undefined);
    assert.equal(forced.fingerprintsExtracted,0);
    assert.equal(forced.fingerprintsCached,3);
  } finally { await shutdownIntroDetection(); closeStateDatabases(); rmSync(directory, {recursive:true,force:true}); }
});
