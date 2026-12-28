import type { MediaItem } from '@/types';

export type SuggestionSource = 'tmdb_recommendations' | 'tmdb_similarity' | 'tmdb_discovery' | 'metadata' | 'trakt' | 'household' | 'library' | 'local_two_tower' | 'collaborative_ease';
export interface CandidateList { source: SuggestionSource; items: MediaItem[]; }
export const candidateKey = (item: MediaItem) => item.tmdbId ? `${item.type === 'Movie' ? 'Movie' : 'Series'}:${item.tmdbId}` : item.id;
const stopWords = new Set('a an the of to and in on at for with by from is are was were his her their its as that this who when into after but has have he she they it be been will must'.split(' '));
function tokens(text: string): Set<string> {
  if (/^(?:no (?:description|overview)(?: available)?[.!]?|n\/a)$/i.test(text.trim())) return new Set();
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(word => !stopWords.has(word)));
}
/** A bounded content signal; missing plot/credits never implies a match. */
export function metadataSimilarity(item: MediaItem, seeds: MediaItem[]): number {
  const plot = tokens(item.overview || '');
  const keywords = new Set((item.keywords || []).map(value => value.toLowerCase()));
  const people = new Set([...(item.cast || []).slice(0, 5).map(person => person.name.toLowerCase()), ...(item.director ? [item.director.toLowerCase()] : [])]);
  let best = 0;
  for (const seed of seeds) {
    if (candidateKey(seed) === candidateKey(item)) continue;
    const seedPlot = tokens(seed.overview || '');
    const sharedPlot = [...plot].filter(word => seedPlot.has(word)).length / Math.max(12, Math.sqrt(plot.size * seedPlot.size));
    const sharedKeywords = (seed.keywords || []).filter(word => keywords.has(word.toLowerCase())).length;
    const sharedPeople = [...(seed.cast || []).slice(0, 5).map(person => person.name), ...(seed.director ? [seed.director] : [])].filter(name => people.has(name.toLowerCase())).length;
    best = Math.max(best, Math.min(1, sharedPlot * 1.5 + sharedKeywords * 0.15 + sharedPeople * 0.12));
  }
  return best;
}
export function mergeMediaItem(base: MediaItem, incoming: MediaItem): MediaItem {
  // Prefer playable library records without losing artwork or metadata already fetched.
  const incomingWins = incoming.source === 'native' && base.source !== 'native';
  const preferred = incomingWins ? incoming : base;
  const fallback = incomingWins ? base : incoming;
  return {
    ...fallback,
    ...preferred,
    posterUrl: preferred.posterUrl || fallback.posterUrl || '',
    backdropUrl: preferred.backdropUrl || fallback.backdropUrl || '',
    overview: (preferred.overview || '').length >= (fallback.overview || '').length
      ? (preferred.overview || '')
      : (fallback.overview || ''),
    durationMinutes: preferred.durationMinutes ?? fallback.durationMinutes,
    communityRating: preferred.communityRating ?? fallback.communityRating,
    genres: preferred.genres?.length ? preferred.genres : (fallback.genres || []),
    vibes: preferred.vibes?.length ? preferred.vibes : fallback.vibes,
    mood: preferred.mood || fallback.mood,
    pacing: preferred.pacing || fallback.pacing,
    aiReason: preferred.aiReason || fallback.aiReason,
    cognitiveLoad: preferred.cognitiveLoad || fallback.cognitiveLoad,
    endingType: preferred.endingType || fallback.endingType,
    aiHook: preferred.aiHook || fallback.aiHook,
  };
}
/** Reciprocal rank fusion: duplicate seeds/pages cannot manufacture extra source votes. */
export function fuseCandidates(lists: CandidateList[], weights: Partial<Record<SuggestionSource, number>> = {}, seeds: MediaItem[] = []) {
  const candidates = new Map<string, { item: MediaItem; ranks: Map<SuggestionSource, number> }>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (const [index, item] of list.items.slice(0, 2000).entries()) {
      const key = candidateKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      let entry = candidates.get(key);
      if (!entry) { entry = { item, ranks: new Map() }; candidates.set(key, entry); }
      else entry.item = mergeMediaItem(entry.item, item);
      entry.ranks.set(list.source, Math.min(entry.ranks.get(list.source) ?? Infinity, index));
    }
  }
  const scores = new Map<string, number>(), sources = new Map<string, SuggestionSource[]>();
  for (const [key, entry] of candidates) {
    let tmdbScore = 0, independentScore = 0;
    for (const [source, rank] of entry.ranks) {
      const vote = (weights[source] ?? 1) * 61 / (61 + rank);
      if (source.startsWith('tmdb_') || source === 'metadata') tmdbScore += vote; else independentScore += vote;
    }
    // Several TMDB endpoints share a catalogue; their agreement is correlated evidence.
    const score = Math.min(1.8, tmdbScore) + independentScore;
    scores.set(key, Math.min(4, score) + metadataSimilarity(entry.item, seeds));
    sources.set(key, [...entry.ranks.keys()]);
  }
  return { items: [...candidates.values()].map(entry => entry.item).sort((a, b) => scores.get(candidateKey(b))! - scores.get(candidateKey(a))! || candidateKey(a).localeCompare(candidateKey(b))), scores, sources };
}
