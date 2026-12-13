import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'home-sessions-'));
import test from 'node:test';
import assert from 'node:assert/strict';
import { homeFeedPage, FeedCursorError } from '@/lib/home-feed';
import type { HomeResponse } from '@/public-api';
const feed: HomeResponse = { isDemoMode: false, sections: Array.from({length: 15}, (_, index) => ({id: `row-${index}`, title: `Row ${index}`, items: []})), requestSections: [{id:'recommended-for-you',title:'For you',items:[]},{id:'requests-popular',title:'Popular',items:[]}] };

test('feed cursors freeze row order, bound payloads and reject different profiles/revisions', async () => {
  const first = await homeFeedPage('profile-a-revision-1', 6, async () => feed, { sections: [], isDemoMode: false });
  assert.equal(first.sections.length, 6); assert.ok(first.nextCursor);
  assert.equal(first.requestSections?.length, 1);
  const second = await homeFeedPage('profile-a-revision-1', 6, async () => { throw new Error('must reuse snapshot'); }, { sections: [], isDemoMode: false }, first.nextCursor);
  assert.deepEqual(second.sections.map(row => row.id), feed.sections.slice(6,12).map(row => row.id));
  const last = await homeFeedPage('profile-a-revision-1', 6, async () => feed, {sections:[],isDemoMode:false}, second.nextCursor);
  assert.equal(last.sections.length, 3); assert.equal(last.nextCursor, undefined);
  await assert.rejects(homeFeedPage('profile-b',6,async()=>feed,{sections:[],isDemoMode:false},first.nextCursor), FeedCursorError);
  await assert.rejects(homeFeedPage('profile-a-revision-2',6,async()=>feed,{sections:[],isDemoMode:false},first.nextCursor), FeedCursorError);
});
test('a cold feed returns useful fallback rows while discovery runs, then continues at the first ranked row', async () => {
  const fallback: HomeResponse = {isDemoMode:false,sections:[{id:'recent-library',title:'Your library',items:[]}]};
  const start = Date.now();
  const first = await homeFeedPage('cold-profile', 6, () => new Promise(resolve => setTimeout(() => resolve(feed), 400)), fallback);
  assert.equal(first.recommendationsPending, true); assert.equal(first.sections[0].id,'recent-library');
  assert.ok(Date.now()-start < 350);
  const next = await homeFeedPage('cold-profile',6,async()=>feed,fallback,first.nextCursor);
  assert.equal(next.recommendationsPending,false); assert.equal(next.sections[0].id,'row-0');
});

 test('completed sessions survive process memory loss', async () => {
  const first = await homeFeedPage('persistent-profile',6,async()=>feed,{sections:[],isDemoMode:false});
  await new Promise(resolve=>setTimeout(resolve,10));
  const code = `import {homeFeedPage} from './src/lib/home-feed.ts'; const result = await homeFeedPage('persistent-profile',6,async()=>{throw new Error('must restore')},{sections:[],isDemoMode:false},${JSON.stringify(first.nextCursor)}); console.log(JSON.stringify(result));`;
  const next = JSON.parse(execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',code],{encoding:'utf8'}));
  assert.equal(next.sections[0].id,'row-6');
 });
