import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { recapCaptionCues, recapCandidateFromCaptions, detectRecap, recapSourceSignature, recapCandidateFromAudio } from '../src/lib/recap-detection';
import { closeStateDatabases, stateDatabase } from '../src/state/database';

const vtt = `WEBVTT

00:01.001 --> 00:03.086
<i> Previously on </i>Will Trent<i>.</i>

00:03.170 --> 00:09.000
Earlier dialogue.

00:10.000 --> 00:18.000
Earlier dialogue continues.

00:19.000 --> 00:30.000
Another earlier scene.

00:31.000 --> 00:41.166
The final recap line.

01:10.612 --> 01:15.000
The episode's next scene.
`;

test('caption markers require confirmed boundaries rather than dialogue gaps', () => {
  assert.equal(recapCandidateFromCaptions(vtt, 2584), undefined);
  assert.deepEqual(recapCandidateFromCaptions(vtt, 2584, { blackRuns: [{ start: 43, end: 45.5 }] }), {
    segment: { type: 'recap', startSeconds: 1.001, endSeconds: 43 }, confidence: 0.89, method: 'subtitle-black',
  });
  assert.equal(recapCandidateFromCaptions(vtt, 2584, { blackRuns: [{ start: 43, end: 43.9 }] }), undefined);
  assert.equal(recapCandidateFromCaptions(vtt, 2584, { chapters: [10, 50, 40] })?.segment.endSeconds, 40);
  assert.equal(recapCaptionCues(vtt)[0].text, 'Previously on Will Trent.');
  assert.equal(recapCandidateFromCaptions(vtt.replace('Previously on', 'Précédemment dans'), 2584, { chapters: [43] })?.method, 'subtitle-chapter');
  assert.equal(recapCaptionCues('\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nPreviously on Will Trent.\r\n')[0].start, 1);
  assert.equal(recapCandidateFromCaptions(vtt.replace('Previously on', 'A conversation about'), 2584, { chapters: [43] }), undefined);
});

test('recaps after intros preserve cold opens and may end at a fade crossing the next intro', () => {
  const late = 'WEBVTT\n\n01:21.000 --> 01:23.000\nPreviously on Will Trent.\n\n02:48.000 --> 02:50.000\nLast recap line.\n';
  const intros = [{ type: 'intro' as const, startSeconds: 0, endSeconds: 79 }];
  assert.equal(recapCandidateFromCaptions(late, 2584, { intros, blackRuns: [{ start: 171, end: 173 }] })?.segment.startSeconds, 81);
  assert.equal(recapCandidateFromCaptions(late, 2584, { intros, blackRuns: [{ start: 171, end: 173 }] })?.segment.endSeconds, 171);
  const nextIntro = [{ type: 'intro' as const, startSeconds: 44.4, endSeconds: 90 }];
  assert.equal(recapCandidateFromCaptions(vtt, 2584, { intros: nextIntro }), undefined, 'intro start alone is not a boundary');
  assert.equal(recapCandidateFromCaptions(vtt, 2584, { intros: nextIntro, blackRuns: [{ start: 43, end: 45.5 }] })?.segment.endSeconds, 43);
  assert.equal(recapCandidateFromCaptions(late, 200, { chapters: [100] }), undefined, 'marker outside opening quarter');
});

test('short audio stings require black confirmation and preserve earlier footage', () => {
  assert.equal(recapCandidateFromAudio({ start: 0, end: 2 }, 1000, { blackRuns: [{ start: 40, end: 42 }] }), undefined);
  assert.equal(recapCandidateFromAudio({ start: 0, end: 4 }, 1000, {}), undefined);
  assert.equal(recapCandidateFromAudio({ start: 0, end: 4 }, 1000, { blackRuns: [{ start: 40, end: 42 }], intros: [{ type: 'intro', startSeconds: 0, endSeconds: 30 }] }), undefined);
  assert.deepEqual(recapCandidateFromAudio({ start: 20, end: 24 }, 1000, { blackRuns: [{ start: 60, end: 62 }] })?.segment,
    { type: 'recap', startSeconds: 20, endSeconds: 60 });
});

test('recap evidence is cached by sidecar identity and cancellation leaves no complete entry', async () => {
  const parent = path.join(process.cwd(), '../test-results');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'recap-detection-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  try {
    const video = path.join(directory, 'Will Trent.mkv'), sidecar = path.join(directory, 'Will Trent.en.vtt');
    fs.writeFileSync(video, 'fixture'); fs.writeFileSync(sidecar, vtt);
    const file = { id: 'episode', file_path: video, source_revision: 1, duration_ticks: 2584e7, streams_json: '[]', chapters_json: JSON.stringify([{ type: 'intro', startSeconds: 43, endSeconds: 80 }]) };
    let runs = 0;
    const run = async <T>(work: (signal: AbortSignal) => Promise<T>) => { runs++; return work(new AbortController().signal); };
    const candidate = await detectRecap(file, 'video-revision-1', run);
    assert.equal(candidate?.segment.endSeconds, 43);
    assert.equal(runs, 1);
    assert.deepEqual(await detectRecap(file, 'video-revision-1', run), candidate);
    assert.equal(runs, 1, 'cached metadata must not launch another extraction');
    const signature = recapSourceSignature(file);
    fs.writeFileSync(sidecar, vtt.replace('Previously on', 'A conversation about'));
    assert.notEqual(recapSourceSignature(file), signature);
    assert.equal(await detectRecap(file, 'video-revision-1', run), undefined);
    assert.equal(runs, 2);
    await assert.rejects(detectRecap({ ...file, id: 'cancelled' }, 'identity', async () => { throw new Error('Media analysis cancelled'); }), /cancelled/);
    assert.equal(stateDatabase().prepare("SELECT 1 FROM native_recap_evidence WHERE file_id='cancelled'").get(), undefined);
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the season pipeline retains recap candidates even when unrelated audio analysis fails', async () => {
  const parent = path.join(process.cwd(), '../test-results');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'recap-pipeline-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  const { ensureNativeMediaTables, parseSkipPreviewItems, getNativeSkipSegments } = await import('../src/lib/native-media');
  const { saveMediaEngineSettings } = await import('../src/lib/media-settings');
  const { startIntroDetectionJob, waitForIntroDetection, shutdownIntroDetection } = await import('../src/lib/intro-fingerprints');
  try {
    saveMediaEngineSettings({ hwAccel: 'none', enableTrickplay: false, libraries: [{ id: 'tv', name: 'Fixture TV', type: 'tv',
      paths: [directory], enabled: true, scanIntervalMinutes: 60, preferNfo: false, autoDownloadArtwork: false }] });
    ensureNativeMediaTables();
    const video = path.join(directory, 'Will Trent.mkv');
    fs.writeFileSync(video, 'deliberately not decodable audio');
    fs.writeFileSync(path.join(directory, 'Will Trent.en.vtt'), vtt);
    const stat = fs.statSync(video), db = stateDatabase(), now = new Date().toISOString();
    db.prepare('INSERT INTO native_media_items(id,type,title,library_id,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run('series', 'Series', 'Will Trent', 'tv', now, now);
    db.prepare('INSERT INTO native_media_episodes(id,series_id,season_number,episode_number,name) VALUES(?,?,?,?,?)')
      .run('ep', 'series', 4, 2, 'Love Takes Time');
    db.prepare(`INSERT INTO native_media_files(id,item_id,episode_id,file_path,file_size,file_mtime_ms,source_revision,library_id,duration_ticks,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run('file', 'series', 'ep', video, stat.size, stat.mtimeMs, 1, 'tv', 2584e7, now);
    db.prepare('UPDATE native_media_files SET chapters_json=? WHERE id=?').run(JSON.stringify([{ type: 'intro', startSeconds: 43, endSeconds: 80 }]), 'file');
    assert.equal(startIntroDetectionJob('series', { force: true }).started, true);
    const status = await waitForIntroDetection();
    assert.equal(status.running, false);
    assert.equal(status.recapCandidates, 1);
    assert.match(status.error || '', /Audio analysis failed/);
    const row = db.prepare("SELECT skip_preview_json FROM native_media_files WHERE id='file'").get()!;
    const recap = parseSkipPreviewItems(String(row.skip_preview_json)).find(item => item.segment.type === 'recap');
    assert.equal(recap?.segment.endSeconds, 43);
    assert.equal(recap?.confidence, 0.89);
    assert.equal(getNativeSkipSegments('file').some(segment => segment.type === 'recap'), false,
      'confirmed recap remains a review candidate until approved');
    const { approveIntroPreview } = await import('../src/lib/intro-detection');
    assert.equal(approveIntroPreview('file', 1.001, 43, 'recap'), true);
    assert.ok(getNativeSkipSegments('file').some(segment => segment.type === 'recap' && segment.endSeconds === 43));
  } finally {
    await shutdownIntroDetection(); closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('combined boundaries reject ongoing dialogue and accept supported short transitions', () => {
  const text = 'WEBVTT\n\n00:01.000 --> 00:03.000\nPreviously on Will Trent.\n\n00:30.000 --> 00:36.000\nOngoing recap dialogue.\n\n00:37.000 --> 00:41.000\nFinal recap line.\n\n01:10.000 --> 01:12.000\nNew scene.';
  assert.equal(recapCandidateFromCaptions(text, 2500, { blackRuns: [{ start: 34, end: 37 }] }), undefined);
  assert.equal(recapCandidateFromCaptions(text, 2500, { blackRuns: [{ start: 20, end: 23 }] }), undefined);
  assert.equal(recapCandidateFromCaptions(text, 2500, { blackRuns: [{ start: 43, end: 44.5 }] })?.segment.endSeconds, 43);
  assert.equal(recapCandidateFromCaptions(text.replace('01:10.000', '00:43.500'), 2500, { blackRuns: [{ start: 43, end: 44.5 }] }), undefined);
});
