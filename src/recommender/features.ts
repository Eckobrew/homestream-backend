import type { MediaItem } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { evidenceFor, type TitleEvidence } from '@/lib/recommendation-enrichment';
import type { Feature24Vector } from './types';

export interface FeatureExtractionContext {
  signals: RecommendationSignals;
  fusionScore: number;
  maxFusionScore: number;
  sourceCount: number;
  metadataSupport: number;
  semanticMax: number;
  semanticMean: number;
  rowPosition: number;
  maxGenreWeight: number;
  nowMs?: number;
  evidence?: TitleEvidence[];
  isKids?: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function extractFeatures24(item: MediaItem, ctx: FeatureExtractionContext): Feature24Vector {
  const now = ctx.nowMs ?? Date.now();
  const date = new Date(now);
  const hour = date.getHours();
  const day = date.getDay();
  const currentYear = date.getFullYear();

  const fusion = ctx.maxFusionScore > 0 ? clamp(ctx.fusionScore / ctx.maxFusionScore, 0, 1) : 0;

  let genreSum = 0;
  let genreHits = 0;
  for (const g of item.genres || []) {
    const w = ctx.signals.genreWeights.get(g.toLowerCase().trim()) || 0;
    if (w > 0) {
      genreSum += w;
      genreHits++;
    }
  }
  const genre = genreHits > 0 && ctx.maxGenreWeight > 0
    ? clamp(genreSum / (ctx.maxGenreWeight * Math.max(1, Math.min(3, genreHits))), 0, 1)
    : 0;

  const metadata = clamp(ctx.metadataSupport / 1.5, 0, 1);
  const semanticMax = clamp(ctx.semanticMax, 0, 1);
  const semanticMean = clamp(ctx.semanticMean, 0, 1);

  const rating = Number(item.communityRating || 0);
  const community = rating > 0 ? clamp((rating - 5) / 5, 0, 1) : 0.4;

  // Popularity heuristic: evidence votes or fusion/rating proxy
  const evList = ctx.evidence ?? evidenceFor(contentKey(item));
  let maxVotes = 0;
  let criticSum = 0;
  let criticCount = 0;
  let audienceScore = community;
  let maxAwards = 0;
  for (const ev of evList) {
    if (ev.votes && ev.votes > maxVotes) maxVotes = ev.votes;
    if (ev.rating && ev.rating > 0 && ev.rating <= 10) {
      audienceScore = Math.max(audienceScore, clamp((ev.rating - 5) / 5, 0, 1));
    }
    if (ev.awards && ev.awards > maxAwards) maxAwards = ev.awards;
    for (const c of ev.critics || []) {
      if (c.score > 0 && c.score <= 100) {
        criticSum += clamp((c.score - 50) / 50, 0, 1);
        criticCount++;
      }
    }
  }
  const popularity = maxVotes > 0 ? clamp(Math.log10(maxVotes + 1) / 5, 0, 1) : fusion * 0.6;
  const criticScore = criticCount > 0 ? clamp(criticSum / criticCount, 0, 1) : 0;
  const hasAwards = maxAwards > 0 ? clamp(Math.log1p(maxAwards) / 2.5, 0, 1) : 0;

  const year = item.year || 0;
  const age = year > 1900 ? Math.max(0, currentYear - year) : 10;
  const recency = clamp(1 - age / 20, 0, 1);
  const classicAge = year > 1900 && age >= 15 ? clamp((age - 15) / 30, 0, 1) : 0;

  const local = item.source === 'native' ? 1 : 0;
  const isMovie = item.type === 'Movie' ? 1 : 0;

  const mins = item.durationMinutes || 0;
  const runtimeShort = mins > 0
    ? ((item.type === 'Movie' && mins <= 100) || (item.type === 'Series' && mins <= 35) ? 1 : 0)
    : 0;
  const runtimeLong = mins > 0
    ? ((item.type === 'Movie' && mins >= 130) || (item.type === 'Series' && mins >= 50) ? 1 : 0)
    : 0;

  const timeEvening = hour >= 19 || hour < 2 ? 1 : 0;
  const timeDaytime = hour >= 7 && hour < 17 ? 1 : 0;
  const isWeekend = day === 0 || day === 6 ? 1 : 0;

  // Position bias feature (decays with horizontal slot index)
  const rowPosition = clamp(1 / Math.log2(Math.max(2, ctx.rowPosition + 1)), 0, 1);
  const sourceCount = clamp(ctx.sourceCount / 4, 0, 1);

  // Language / regional match against recent viewing seeds
  const itemLang = (item.originalLanguage || '').toLowerCase();
  const preferredLangs = new Set(
    ctx.signals.recentItems.map(r => (r.originalLanguage || '').toLowerCase()).filter(Boolean),
  );
  if (preferredLangs.size === 0) preferredLangs.add('en');
  const languageMatch = itemLang
    ? (preferredLangs.has(itemLang) ? 1 : 0)
    : 0.5;

  // Cast / director affinity against recent watched seeds
  const recentCast = new Set<string>();
  const recentDirectors = new Set<string>();
  for (const r of ctx.signals.recentItems.slice(0, 40)) {
    for (const c of r.cast || []) if (c?.name) recentCast.add(c.name.toLowerCase());
    if (r.director) recentDirectors.add(r.director.toLowerCase());
  }
  let peopleHits = 0;
  for (const c of item.cast || []) if (c?.name && recentCast.has(c.name.toLowerCase())) peopleHits++;
  if (item.director && recentDirectors.has(item.director.toLowerCase())) peopleHits += 1.5;
  const castCreator = clamp(peopleHits / 3, 0, 1);

  // Rewatch / familiarity affinity (kids & comfort rewatches)
  const key = contentKey(item);
  const seenBefore = ctx.signals.recentItems.some(r => contentKey(r) === key);
  const rewatchAffinity = seenBefore ? (ctx.isKids ? 1 : 0.35) : 0;

  return {
    fusion,
    genre,
    metadata,
    semanticMax,
    semanticMean,
    community,
    popularity,
    recency,
    classicAge,
    local,
    isMovie,
    runtimeShort,
    runtimeLong,
    timeEvening,
    timeDaytime,
    isWeekend,
    rowPosition,
    sourceCount,
    criticScore,
    audienceScore,
    hasAwards,
    languageMatch,
    castCreator,
    rewatchAffinity,
  };
}
