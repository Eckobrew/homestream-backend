import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNarrowRows, rankRowTitles, selectRecommendationRows, type RecommendationRow } from '@/lib/recommendation-rows';
import type { MediaItem } from '@/types';
const item = (id: number, genres = ['Drama'], type: MediaItem['type'] = 'Movie'): MediaItem => ({
  id: `tmdb-${id}`, tmdbId: id, title: `Title ${id}`, type, genres, communityRating: 7,
  source: 'tmdb', status: 'not_requested', overview: '', posterUrl: '', backdropUrl: '', year: 2020,
});
const row = (id: string, genre: string, offset: number): RecommendationRow => ({
  id, title: genre, purpose: 'genre', affinityGenres: [genre], items: Array.from({ length: 40 }, (_, index) => item(offset + index, [genre])),
});
test('rated and recent rows honour their purpose ahead of general taste, and similar rows preserve source order', () => {
  const preferred = { ...item(1, ['Crime']), communityRating: 8, source: 'native' as const, releaseDate: '2024-01-01' };
  const best = { ...item(2), communityRating: 9, releaseDate: '2025-02-01' };
  assert.equal(rankRowTitles({ id: 'rated', title: '', purpose: 'rated', items: [preferred, best] }, ['Crime'], 'profile')[0].id, best.id);
  assert.equal(rankRowTitles({ id: 'recent', title: '', purpose: 'recent', items: [preferred, best] }, ['Crime'], 'profile')[0].id, best.id);
  assert.equal(rankRowTitles({ id: 'similar', title: '', purpose: 'similar', items: [best, preferred] }, ['Crime'], 'profile')[0].id, best.id);
});
test('the same candidate rows get different selection/order for different tastes, with stable revisits', () => {
  const rows = [row('crime', 'Crime', 100), row('comedy', 'Comedy', 200), row('drama', 'Drama', 300)];
  const crime = selectRecommendationRows(rows, ['Crime'], 'crime-profile', { maxRows: 2, now: 1800000000000 });
  const comedy = selectRecommendationRows(rows, ['Comedy'], 'comedy-profile', { maxRows: 2, now: 1800000000000 });
  assert.equal(crime[0].id, 'crime'); assert.equal(comedy[0].id, 'comedy');
  assert.deepEqual(selectRecommendationRows([...rows].reverse(), ['Crime'], 'crime-profile', { maxRows: 2, now: 1800000000000 }), crime);
});
test('row selection avoids consecutive similar genres and suppresses renamed duplicates', () => {
  const first = row('crime-a', 'Crime', 100), second = row('crime-b', 'Crime', 300), comedy = row('comedy', 'Comedy', 500);
  const selected = selectRecommendationRows([first, { ...first, id: 'duplicate' }, second, comedy], ['Crime'], 'profile');
  assert.equal(selected[0].id, 'crime-a'); assert.equal(selected[1].id, 'comedy');
  assert.ok(!selected.some(entry => entry.id === 'duplicate'));
});
test('narrow categories require the advertised metadata, including actual country and keyword tags', () => {
  const comedy = item(1, ['Comedy']), romance = item(2, ['Romance', 'Comedy']);
  const crime = { ...item(3, ['Crime'], 'Series'), originCountries: ['GB'] };
  const broadTv = item(4, ['Sci-Fi & Fantasy', 'Action & Adventure'], 'Series');
  const psychological = { ...item(5, ['Thriller']), keywords: ['psychological thriller'] };
  const rows = buildNarrowRows([comedy, romance, crime, broadTv, psychological]);
  assert.deepEqual(rows.find(entry => entry.id.endsWith('romantic-comedies'))?.items.map(entry => entry.id), [romance.id]);
  assert.deepEqual(rows.find(entry => entry.id.endsWith('british-crime'))?.items.map(entry => entry.id), [crime.id]);
  assert.deepEqual(rows.find(entry => entry.id.endsWith('psychological'))?.items.map(entry => entry.id), [psychological.id]);
  assert.ok(!rows.find(entry => entry.id.endsWith('scifi-adventures'))?.items.length);
});

test('large diverse catalogues can fill forty rows capped at seventy-five titles', () => {
  const proposals = Array.from({length:45},(_,index)=>({id:`volume-${index}`,title:`Collection ${index}`,purpose:'personal' as const,
    items:Array.from({length:90},(_,at)=>item(index*1000+at,['Drama']))}));
  const selected=selectRecommendationRows(proposals,['Drama'],'volume-profile');
  assert.equal(selected.length,40);
  assert.ok(selected.every(row=>row.items.length===75));
  assert.equal(new Set(selected.flatMap(row=>row.items.map(item=>item.id))).size,3000);
});
