import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentKey, experimentVariant, historyCutoff, learningDatabase, learningRevision, personaliseSearch, recommendationExperimentReport, recommendationSignals, recommendationState, recordLearningProgress, recordRecommendationEvent, resetRecommendations, setTitleRating, viewingContext } from '@/lib/recommendation-signals';
import { rankRowTitles, selectRecommendationRows } from '@/lib/recommendation-rows';
import { personalisedArtwork } from '@/lib/recommendation-artwork';
import { TmdbClient } from '@/lib/tmdb';
import type { MediaItem } from '@/types';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'homestream-signals-')), previous = process.env.DATA_DIR;
process.env.DATA_DIR = directory;
after(() => { if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });
const item = (id: number, genre = 'Crime'): MediaItem => ({ id: `tmdb-movie-${id}`, tmdbId: id, title: `Title ${id}`, type: 'Movie', genres: [genre], source: 'tmdb', status: 'not_requested', overview: '', posterUrl: '', backdropUrl: '' });
const context = viewingContext();
test('feedback is isolated, canonicalises episode/series ids, supports love and hides dislikes', () => {
  const title = item(1);
  setTitleRating('alice', title, -1); setTitleRating('bob', title, 2);
  assert.ok(recommendationSignals('alice').blocked.has(contentKey(title)));
  assert.ok(!recommendationSignals('bob').blocked.has(contentKey(title)));
  assert.equal(recommendationState('bob').ratings[0].rating, 2);
  assert.equal(contentKey({ ...title, id: 'tmdb-ep-1-2-3', type: 'Episode' }), contentKey({ ...title, id: 'tmdb-tv-1', type: 'Series' }));
  const rows = selectRecommendationRows([{ id: 'recommended-for-you', title: '', purpose: 'personal', items: [title, item(2)] }], ['Crime'], 'alice', { signals: recommendationSignals('alice') });
  assert.ok(rows.flatMap(row => row.items).every(entry => entry.tmdbId !== 1));
});
test('anonymous similar-viewer recommendations require two shared positives', () => {
  setTitleRating('viewer', item(10), 1); setTitleRating('neighbour', item(10), 1); setTitleRating('neighbour', item(11), 1); setTitleRating('neighbour', item(12), 2);
  assert.equal(recommendationSignals('viewer').peerItems.length, 0);
  setTitleRating('viewer', item(11), 1);
  assert.deepEqual(recommendationSignals('viewer').peerItems.map(entry => entry.tmdbId), [12]);
  setTitleRating('viewer', item(12), -1);
  assert.equal(recommendationSignals('viewer').peerItems.length, 0);
});
test('watch learning counts actual progress, rejects stale reports and does not count seeking or brief plays as completion', () => {
  const title = item(20), start = Date.now() - 120000;
  recordLearningProgress('watcher', title, 0, 300, context, start);
  for (let seconds = 10; seconds <= 120; seconds += 10) recordLearningProgress('watcher', title, seconds, 300, context, start + seconds * 1000);
  const before = recommendationState('watcher').metrics;
  assert.equal(before.find(entry => entry.event === 'watch')?.seconds, 120);
  recordLearningProgress('watcher', title, 290, 300, context, start + 121000);
  recordLearningProgress('watcher', title, 200, 300, context, start + 1000);
  const after = recommendationState('watcher').metrics;
  assert.equal(after.find(entry => entry.event === 'watch')?.seconds, 120);
  assert.ok(!after.some(entry => entry.event === 'complete'));
});
test('context tastes learn sustained viewing, failures cool down recommendations and skips only downrank', () => {
  const title = item(30), morning = viewingContext({ period: 'morning', device: 'mobile' });
  for (let i = 0; i < 5; i++) recordRecommendationEvent('context-profile', title, 'watch', morning, '', '', 60);
  assert.ok((recommendationSignals('context-profile', morning).genreWeights.get('crime') || 0) > (recommendationSignals('context-profile', context).genreWeights.get('crime') || 0));
  for (let i = 0; i < 4; i++) recordRecommendationEvent('context-profile', item(31), 'impression', context);
  assert.ok(recommendationSignals('context-profile').ignored.has(contentKey(item(31))));
  assert.ok(!recommendationSignals('context-profile').blocked.has(contentKey(item(31))));
  recordRecommendationEvent('context-profile', title, 'failure', context);
  assert.ok(recommendationSignals('context-profile').failed.has(contentKey(title)));
});
test('reset clears only one profile, invalidates its feed and establishes a cutoff for historical taste signals', () => {
  const revision = learningRevision('bob');
  resetRecommendations('alice');
  assert.equal(recommendationState('alice').ratings.length, 0);
  assert.equal(recommendationState('bob').ratings.length, 1);
  assert.equal(learningRevision('bob'), revision);
  assert.ok(historyCutoff('alice') > 0);
});
test('search preserves exact text relevance and personalises comparable results', () => {
  const signals = recommendationSignals('bob');
  const exact = { ...item(100, 'Comedy'), title: 'Crime' }, related = { ...item(101), title: 'Crime Story' };
  assert.equal(personaliseSearch([related, exact], 'Crime', signals)[0].id, exact.id);
  assert.equal(personaliseSearch([{ ...item(102, 'Comedy'), title: 'Story One' }, { ...item(103), title: 'Story Two' }], 'Story', signals)[0].tmdbId, 103);
});
test('experiments assign stable variants and report outcomes without claiming success from sparse data', () => {
  assert.equal(experimentVariant('bob'), experimentVariant('bob'));
  const report = recommendationExperimentReport();
  assert.equal(report.length, 2); assert.ok(report.every(entry => !entry.enoughData));
  assert.ok(report.some(entry => entry.watchSeconds > 0));
});
test('artwork only uses trusted image paths and language-appropriate alternatives', async () => {
  class ArtworkCatalog extends TmdbClient {
    override isConfigured() { return true; }
    override async getArtworkVariants() { return { posters: [{ file_path: '/english.jpg', iso_639_1: 'en', vote_average: 7 }, { file_path: '/french.jpg', iso_639_1: 'fr', vote_average: 9 }, { file_path: '//evil.test/image.jpg' }], backdrops: [{ file_path: '/landscape.jpg', iso_639_1: null }] }; }
  }
  const artwork = await personalisedArtwork('bob', item(50), context, new ArtworkCatalog());
  assert.equal(artwork?.posterArtwork, '/english.jpg'); assert.equal(artwork?.backdropArtwork, '/landscape.jpg');
  assert.ok(artwork?.posterUrl?.startsWith('/api/mobile/v1/image?url='));
  const scores = rankRowTitles({ id: 'personal', title: '', purpose: 'personal', items: [item(51, 'Comedy'), item(52)] }, [], 'bob', Date.now(), recommendationSignals('bob'));
  assert.equal(scores[0].tmdbId, 52);
});

test('episodes and concurrent devices have independent sessions and idempotent starts/completions', async () => {
  const { recordSessionEvent, learningDatabase } = await import('@/lib/recommendation-signals');
  const episode = { ...item(800), type: 'Episode' as const, id:'tmdb-ep-800-1-1', seasonNumber:1,episodeNumber:1 };
  const origin = {id:'origin-session-test',rowId:'recommended-crime'};
  const first = {sessionId:'episode-one-device-a',playableId:episode.id,recommendation:origin};
  const second = {sessionId:'episode-two-device-a',playableId:'tmdb-ep-800-1-2',recommendation:origin};
  const otherDevice = {sessionId:'episode-one-device-b',playableId:episode.id,recommendation:origin};
  const start = Date.now()-200000;
  recordSessionEvent('session-profile',episode,'play',context,first);
  recordSessionEvent('session-profile',episode,'play',context,first);
  for (const observation of [first,second,otherDevice]) recordLearningProgress('session-profile',episode,0,100,context,start,observation);
  for(let seconds=10;seconds<=100;seconds+=10) {
    recordLearningProgress('session-profile',episode,seconds,100,context,start+seconds*1000,first);
    recordLearningProgress('session-profile',episode,seconds,100,context,start+seconds*1000,second);
    recordLearningProgress('session-profile',episode,seconds,100,context,start+seconds*1000,otherDevice);
  }
  recordLearningProgress('session-profile',episode,100,100,context,start+110000,{...first,isStopped:true});
  recordLearningProgress('session-profile',episode,150,100,context,start+120000,first);
  const sessions = learningDatabase().prepare('SELECT * FROM recommendation_playback_sessions WHERE profile_id=?').all('session-profile') as Array<{watch_seconds:number;completed:number}>;
  assert.equal(sessions.length,3); assert.ok(sessions.every(session=>session.watch_seconds===100 && session.completed===1));
  const metrics = recommendationState('session-profile').metrics;
  assert.equal(metrics.find(row=>row.event==='play')?.count,3);
  assert.equal(metrics.find(row=>row.event==='complete')?.count,3);
  const attributed = learningDatabase().prepare('SELECT plays,watch_seconds,completed FROM recommendation_attributions WHERE profile_id=?').get('session-profile');
  assert.equal(attributed?.plays,3); assert.equal(attributed?.watch_seconds,300); assert.equal(attributed?.completed,3);
});

test('observed release and playback availability expires and distinguishes episodes without touching indexers', async () => {
  const { rememberPlaybackAvailability, cachedPlaybackAvailability, playbackTarget } = await import('@/lib/playback-availability');
  const episode = {...item(801),type:'Episode' as const,id:'tmdb-ep-801-2-3',seasonNumber:2,episodeNumber:3};
  const now=Date.now();
  rememberPlaybackAvailability(playbackTarget(episode),'release_found','Suitable release',now);
  assert.equal(cachedPlaybackAvailability(episode,now).state,'release_found');
  assert.equal(cachedPlaybackAvailability({...episode,episodeNumber:4},now).state,'unknown');
  rememberPlaybackAvailability(playbackTarget(episode),'temporary_failure','Timeout',now);
  assert.equal(cachedPlaybackAvailability(episode,now+3*60000).state,'unknown');
  rememberPlaybackAvailability(playbackTarget(episode),'playable','Started',now);
  assert.equal(cachedPlaybackAvailability(episode,now+3600000).state,'playable');
});

test('household popularity caps repeat plays per viewer/day and experiment intervals express uncertainty', async () => {
  const { popularHouseholdKeys, wilsonInterval } = await import('@/lib/recommendation-signals');
  for(let i=0;i<20;i++)recordRecommendationEvent('popularity-a',item(900),'play',context);
  recordRecommendationEvent('popularity-a',item(901),'play',context);
  recordRecommendationEvent('popularity-b',item(901),'play',context);
  const keys=popularHouseholdKeys();
  assert.ok(keys.indexOf('Movie:901')<keys.indexOf('Movie:900'));
  assert.equal(wilsonInterval(0,0),null);
  const interval=wilsonInterval(8,10)!; assert.ok(interval[0]<0.8 && interval[1]>0.8); assert.ok(interval[0]>=0 && interval[1]<=1);
});

test('browsing does not refresh old viewing interests or extend an expired playback failure', async () => {
  const { learningDatabase } = await import('@/lib/recommendation-signals');
  const title=item(990);
  recordRecommendationEvent('recency-profile',title,'watch',context,'','',60);
  recordRecommendationEvent('recency-profile',title,'failure',context);
  learningDatabase().prepare('UPDATE recommendation_activity SET viewed_at=?,failure_at=? WHERE profile_id=?')
    .run(Date.now()-30*86400000,Date.now()-7*3600000,'recency-profile');
  const before=recommendationSignals('recency-profile');
  recordRecommendationEvent('recency-profile',title,'impression',context);
  const after=recommendationSignals('recency-profile');
  assert.ok(Math.abs((before.genreWeights.get('crime')||0)-(after.genreWeights.get('crime')||0))<0.001);
  assert.ok(!after.failed.has(contentKey(title)));
});


test('all matched imported titles influence taste beyond 200 while preserving profile isolation, recency and reset', () => {
  const db = learningDatabase(), now = Date.now(), profile = 'full-netflix-history';
  db.exec(`CREATE TABLE IF NOT EXISTS netflix_watch_history (
    profile_id TEXT NOT NULL, raw_title TEXT NOT NULL, raw_date TEXT NOT NULL,
    watched_at INTEGER NOT NULL, metadata_json TEXT, imported_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,raw_title,raw_date))`);
  const insert = db.prepare('INSERT INTO netflix_watch_history VALUES(?,?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    for (let index = 0; index < 250; index++) {
      const title = item(80000 + index, index === 0 ? 'History' : 'Crime');
      insert.run(profile,title.title,String(index),now - (250 - index) * 86400000,JSON.stringify(title),now);
    }
    insert.run('other-netflix-history','Other title','other',now,JSON.stringify(item(90000,'Romance')),now);
    insert.run(profile,'Unresolved title','unresolved',now,null,now);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const signals = recommendationSignals(profile);
  assert.equal(signals.recentItems.length,250);
  assert.ok(signals.recentItems.some(title => title.tmdbId === 80000), 'the oldest title must not be truncated');
  assert.ok((signals.genreWeights.get('history') || 0) > 0, 'older distinctive interests must influence ranking');
  assert.ok((signals.genreWeights.get('history') || 0) < (signals.genreWeights.get('crime') || 0));
  assert.ok(!signals.genreWeights.has('romance'));
  assert.equal(recommendationSignals('other-netflix-history').recentItems.length,1);
  resetRecommendations(profile);
  assert.equal(recommendationSignals(profile).recentItems.length,0);
  assert.equal(recommendationSignals('other-netflix-history').recentItems.length,1);
  assert.equal((db.prepare('SELECT COUNT(*) AS entries FROM netflix_watch_history WHERE profile_id=?').get(profile) as {entries:number}).entries,251);
});
