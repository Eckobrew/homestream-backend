import { contentKey, type RecommendationSignals } from './recommendation-signals';
import type { MediaItem, MediaRowSection } from '@/types';

export type RowPurpose = 'personal' | 'similar' | 'genre' | 'rated' | 'recent' | 'short' | 'library' | 'classic' | 'trending' | 'watchlist';
export interface RecommendationRow extends MediaRowSection {
  purpose: RowPurpose;
  affinityGenres?: string[];
  seedPriority?: number;
  evidence?: Map<string, number>;
}
export const recommendationKey = (item: MediaItem): string => item.tmdbId ? `${item.type}:${item.tmdbId}` : item.id;
const normalise = (genre: string) => genre.trim().toLowerCase();
const genreAliases: Record<string, string> = { 'sci-fi': 'science fiction', scifi: 'science fiction' };
const genreKey = (genre: string) => genreAliases[normalise(genre)] || normalise(genre);

function hash(value: string): number {
  let result = 2166136261;
  for (const char of value) result = Math.imul(result ^ char.charCodeAt(0), 16777619);
  return (result >>> 0) / 4294967295;
}
function affinity(item: MediaItem, genres: string[]): number {
  const matches = new Set(item.genres.map(genreKey));
  return genres.reduce((score, genre, index) => score + (matches.has(genreKey(genre)) ? 1 / (1 + index * 0.4) : 0), 0);
}

/** Purpose-specific ordering: similarity preserves provider order; ratings and dates have priority in their own rows. */
export function rankRowTitles(row: RecommendationRow, genres: string[], profile: string, now = Date.now(), signals?: RecommendationSignals, support?: Map<string,number>): MediaItem[] {
  const day = Math.floor(now / 86400000);
  const seen = new Set<string>();
  return row.items.filter(item => {
    const key = recommendationKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((item, index) => {
    const taste = affinity(item, genres);
    const quality = item.communityRating || 6;
    const learned = (signals?.boosts.get(contentKey(item)) || 0) - (signals?.ignored.get(contentKey(item)) || 0);
    const peopleScore = Math.min(8, [...(item.cast || []).map(person => person.name), ...(item.director ? [item.director] : [])]
      .reduce((sum, name) => sum + Math.max(0, signals?.peopleWeights.get(name.toLowerCase()) || 0), 0));
    const learnedGenreScore = Math.min(10, item.genres.reduce((sum, genre) => sum + Math.max(0, signals?.genreWeights.get(genre.toLowerCase()) || 0), 0));
    const genrePenalty = item.genres.reduce((sum, genre) => sum + Math.min(0, signals?.genreWeights.get(genre.toLowerCase()) || 0), 0);
    const jitter = hash(`${profile}:${day}:${row.id}:${recommendationKey(item)}`) * 0.1;
    let score = Math.min(4, row.evidence?.get(contentKey(item)) || 0) * 5 + taste * 8 + quality + (item.source === 'native' ? 2 : 0) + (item.originalLanguage === signals?.context.language.split('-')[0] ? 1 : 0) + learned + peopleScore + learnedGenreScore + Math.max(-8, genrePenalty) + jitter + Math.max(0,Math.min(2,support?.get(contentKey(item))||0));
    if (row.purpose === 'rated') score = quality * 100 + taste + jitter;
    if (row.purpose === 'recent') {
      const release = item.releaseDate ? Date.parse(item.releaseDate) : NaN;
      const date = Number.isFinite(release) ? release : Date.UTC(item.year || 1900, 0, 1);
      score = date / 86400000 * 100 + taste + jitter;
    }
    if (row.purpose === 'similar' || row.purpose === 'watchlist' || row.purpose === 'trending') {
      score = -index * 2 + taste * 0.5 + jitter;
    }
    return { item, score };
  }).sort((a, b) => b.score - a.score || recommendationKey(a.item).localeCompare(recommendationKey(b.item)))
    .map(entry => entry.item);
}

function jaccard(a: MediaItem[], b: MediaItem[]): number {
  const left = new Set(a.map(recommendationKey));
  const right = new Set(b.map(recommendationKey));
  const intersection = [...left].filter(key => right.has(key)).length;
  return intersection / Math.max(1, new Set([...left, ...right]).size);
}
function overlap(a: MediaItem[], b: MediaItem[]): number {
  return Math.max(jaccard(a.slice(0, 20), b.slice(0, 20)), jaccard(a, b));
}
function dominantType(items: MediaItem[]): string {
  const movies = items.filter(i => i.type === 'Movie').length / Math.max(1, items.length);
  return movies > 0.8 ? 'Movie' : movies < 0.2 ? 'Series' : 'mixed';
}

/** Greedily rank whole rows, recalculating diversity/coverage after every selection. */
export function selectRecommendationRows(
  candidates: RecommendationRow[], genres: string[], profile: string,
  options: { maxRows?: number; now?: number; signals?: RecommendationSignals; support?: Map<string,number> } = {},
): MediaRowSection[] {
  const now = options.now ?? Date.now();
  const pending = candidates.map(row => ({ ...row, items: rankRowTitles(row, genres, profile, now, options.signals, options.support) }));
  const selected: RecommendationRow[] = [];
  const appearances = new Map<string, number>();
  while (pending.length && selected.length < (options.maxRows ?? 40)) {
    const choices = pending.map(row => {
      const items = row.items.filter(item => !options.signals?.blocked.has(contentKey(item)) && !options.signals?.failed.has(contentKey(item)))
        .filter(item => (appearances.get(recommendationKey(item)) || 0) < 2).slice(0, 75);
      const core = ['recommended-for-you', 'recommended-movies', 'recommended-tv-shows','recommended-watch-again'].includes(row.id);
      const minimum = core ? 1 : row.purpose === 'genre' ? 5 : 3;
      if (items.length < minimum) return null;
      // A differently named row with effectively the same leading titles adds little discovery value.
      if (!core && selected.some(previous => overlap(previous.items, items) > 0.8)) return null;
      const head = items.slice(0, 12);
      const taste = head.reduce((sum, item) => sum + affinity(item, genres), 0) / head.length;
      const quality = head.reduce((sum, item) => sum + (item.communityRating || 6), 0) / head.length;
      const genreTaste = (row.affinityGenres || []).reduce((sum, genre) => {
        const index = genres.findIndex(preferred => genreKey(preferred) === genreKey(genre));
        return sum + (index < 0 ? 0 : 12 / (1 + index * 0.4));
      }, 0);
      const novelty = items.filter(item => !appearances.has(recommendationKey(item))).length / items.length;
      const maxOverlap = Math.max(0, ...selected.map(previous => overlap(previous.items, items)));
      const last = selected.at(-1);
      const samePurpose = last?.purpose === row.purpose ? 12 : 0;
      const type = dominantType(items);
      const sameType = type !== 'mixed' && last && dominantType(last.items) === type ? 7 : 0;
      const previousGenres = new Set((last?.affinityGenres || []).map(genreKey));
      const sameGenre = row.affinityGenres?.some(genre => previousGenres.has(genreKey(genre))) ? 30 : 0;
      const seedBoost = row.purpose === 'similar' || row.purpose === 'watchlist' ? 10 / (1 + (row.seedPriority || 0)) : 0;
      let score = taste * 10 + genreTaste + quality + novelty * (options.signals?.variant === 'explore' ? 14 : 8) + Math.min(items.length, 75) / 10
        + seedBoost - maxOverlap * 18 - samePurpose - sameType - sameGenre;
      // The main personalised row is the single stable anchor; all other rows compete on relevance.
      if (row.id === 'recommended-for-you' && !selected.length) score += 1000;
      return { row, items, score };
    }).filter(choice => choice !== null).sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
    const exploration = selected.length === 5 ? choices.find(choice => choice.row.id === 'recommended-explore') : undefined;
    // Kids rewatches are a utility row; select it before generic rows consume its repeat allowance.
    const watchAgain=selected.length===1?choices.find(choice=>choice.row.id==='recommended-watch-again'):undefined;
    const best = watchAgain || exploration || choices[0];
    if (!best) break;
    pending.splice(pending.indexOf(best.row), 1);
    selected.push({ ...best.row, items: best.items });
    best.items.forEach(item => appearances.set(recommendationKey(item), (appearances.get(recommendationKey(item)) || 0) + 1));
  }
  return selected.map(({ id, title, items }) => ({ id, title, items }));
}

/** These labels require actual genre intersections, rather than inferred moods or unsupported country tags. */
export function buildNarrowRows(items: MediaItem[]): RecommendationRow[] {
  const definitions = [
    { id: 'romantic-comedies', title: 'Romantic Comedies', genres: ['Romance', 'Comedy'], type: 'Movie' },
    { id: 'crime-dramas', title: 'Crime Dramas', genres: ['Crime', 'Drama'] },
    { id: 'crime-mystery-series', title: 'Crime & Mystery Series', genres: ['Crime', 'Mystery'], type: 'Series' },
    { id: 'scifi-adventures', title: 'Sci-Fi Adventures', genres: ['Science Fiction', 'Adventure'], type: 'Movie' },
    { id: 'family-animation', title: 'Animated Family Movies', genres: ['Animation', 'Family'], type: 'Movie' },
    { id: 'action-thrillers', title: 'Action Thrillers', genres: ['Action', 'Thriller'], type: 'Movie' },
    { id: 'comedy-dramas', title: 'Comedy Dramas', genres: ['Comedy', 'Drama'] },
    { id: 'horror-mysteries', title: 'Horror & Mystery', genres: ['Horror', 'Mystery'], type: 'Movie' },
  ];
  const rows: RecommendationRow[] = definitions.map(def => ({
    id: `recommended-narrow-${def.id}`, title: def.title, purpose: 'genre', affinityGenres: def.genres,
    items: items.filter(item => (!def.type || item.type === def.type)
      && def.genres.every(genre => item.genres.some(actual => genreKey(actual) === genreKey(genre)))),
  }));
  rows.push({ id: 'recommended-narrow-british-crime', title: 'British Crime Series', purpose: 'genre', affinityGenres: ['Crime'],
    items: items.filter(item => item.type === 'Series' && item.originCountries?.includes('GB') && item.genres.some(genre => genreKey(genre) === 'crime')) });
  rows.push({ id: 'recommended-narrow-psychological', title: 'Psychological Thrillers', purpose: 'genre', affinityGenres: ['Thriller'],
    items: items.filter(item => item.keywords?.some(keyword => /^(psychological thriller|psychological suspense)$/.test(keyword.toLowerCase()))) });
  return rows;
}

/** Kids-appropriate curated narrow rows backed by actual genre metadata. */
export function buildKidsNarrowRows(items: MediaItem[]): RecommendationRow[] {
  const has = (item: MediaItem, ...targets: string[]) => targets.some(t => item.genres.some(g => genreKey(g) === genreKey(t)));
  return [
    { id: 'recommended-kids-animated-movies', title: 'Animated Family Movies', purpose: 'genre', affinityGenres: ['Animation', 'Family'],
      items: items.filter(item => item.type === 'Movie' && has(item, 'Animation') && has(item, 'Family')) },
    { id: 'recommended-kids-animated-adventures', title: 'Animated Adventures', purpose: 'genre', affinityGenres: ['Animation', 'Adventure'],
      items: items.filter(item => has(item, 'Animation') && has(item, 'Adventure', 'Action & Adventure')) },
    { id: 'recommended-kids-family-series', title: 'Kids & Family Shows', purpose: 'genre', affinityGenres: ['Kids', 'Family'],
      items: items.filter(item => item.type === 'Series' && has(item, 'Kids', 'Family', 'Animation')) },
    { id: 'recommended-kids-funny-cartoons', title: 'Funny Cartoons & Comedies', purpose: 'genre', affinityGenres: ['Animation', 'Comedy'],
      items: items.filter(item => has(item, 'Animation') && has(item, 'Comedy')) },
    { id: 'recommended-kids-magical-worlds', title: 'Magical & Fantasy Worlds', purpose: 'genre', affinityGenres: ['Fantasy', 'Family'],
      items: items.filter(item => has(item, 'Fantasy', 'Sci-Fi & Fantasy') && has(item, 'Family', 'Animation', 'Kids')) },
    { id: 'recommended-kids-family-comedies', title: 'Family Comedies', purpose: 'genre', affinityGenres: ['Family', 'Comedy'],
      items: items.filter(item => item.type === 'Movie' && has(item, 'Family') && has(item, 'Comedy')) },
  ];
}
