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
  maxPeopleWeight?: number;
  preferredLangs?: Set<string>;
  recentCast?: Set<string>;
  recentDirectors?: Set<string>;
  recentKeys?: Set<string>;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function extractFeatures24(item: MediaItem, ctx: FeatureExtractionContext): Feature24Vector {
  const now = ctx.nowMs ?? Date.now();
  const date = new Date(now);
  const hour = date.getHours();
  const day = date.getDay();
  const currentYear = date.getFullYear();

  const fusion = ctx.maxFusionScore > 0 ? clamp(ctx.fusionScore / ctx.maxFusionScore, 0, 1) : 0;

  let posSum = 0;
  let posMax = 0;
  let posHits = 0;
  let negSum = 0;
  for (const g of item.genres || []) {
    const w = ctx.signals.genreWeights.get(g.toLowerCase().trim()) || 0;
    if (w > 0) {
      posSum += w;
      if (w > posMax) posMax = w;
      posHits++;
    } else if (w < 0) {
      negSum += w;
    }
  }
  const posScore = posHits > 0 && ctx.maxGenreWeight > 0
    ? (0.55 * posMax + 0.45 * (posSum / Math.min(3, posHits))) / ctx.maxGenreWeight
    : 0;
  const negPenalty = negSum < 0 && ctx.maxGenreWeight > 0
    ? Math.min(0.8, Math.abs(negSum) / (ctx.maxGenreWeight * 2))
    : 0;
  const genre = clamp(posScore - negPenalty, 0, 1);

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
  const recency = year > 1900 ? clamp(Math.exp(-age / 10), 0, 1) : 0.25;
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

  // Language / regional match against recent viewing seeds and profile language preference
  const itemLang = (item.originalLanguage || '').toLowerCase();
  const preferredLangs = ctx.preferredLangs ?? (() => {
    const set = new Set(
      ctx.signals.recentItems.map(r => (r.originalLanguage || '').toLowerCase()).filter(Boolean),
    );
    const contextLang = ctx.signals.context?.language?.split('-')[0]?.toLowerCase();
    if (contextLang) set.add(contextLang);
    if (set.size === 0) set.add('en');
    return set;
  })();
  const languageMatch = itemLang
    ? (preferredLangs.has(itemLang) ? 1 : 0)
    : 0.5;

  // Cast / director affinity using recency/rating-weighted peopleWeights when available
  const maxPeopleWeight = ctx.maxPeopleWeight ?? (() => {
    let m = 0;
    for (const v of ctx.signals.peopleWeights.values()) if (v > m) m = v;
    return m;
  })();
  let castCreator = 0;
  if (maxPeopleWeight > 0) {
    let weightedSum = 0;
    for (const c of (item.cast || []).slice(0, 5)) {
      if (c?.name) weightedSum += Math.max(0, ctx.signals.peopleWeights.get(c.name.toLowerCase()) || 0);
    }
    if (item.director) {
      weightedSum += 1.5 * Math.max(0, ctx.signals.peopleWeights.get(item.director.toLowerCase()) || 0);
    }
    castCreator = clamp(weightedSum / Math.max(maxPeopleWeight * 1.5, 1.5), 0, 1);
  } else {
    const recentCast = ctx.recentCast ?? (() => {
      const s = new Set<string>();
      for (const r of ctx.signals.recentItems.slice(0, 40)) {
        for (const c of r.cast || []) if (c?.name) s.add(c.name.toLowerCase());
      }
      return s;
    })();
    const recentDirectors = ctx.recentDirectors ?? (() => {
      const s = new Set<string>();
      for (const r of ctx.signals.recentItems.slice(0, 40)) {
        if (r.director) s.add(r.director.toLowerCase());
      }
      return s;
    })();
    let peopleHits = 0;
    for (const c of item.cast || []) if (c?.name && recentCast.has(c.name.toLowerCase())) peopleHits++;
    if (item.director && recentDirectors.has(item.director.toLowerCase())) peopleHits += 1.5;
    castCreator = clamp(peopleHits / 3, 0, 1);
  }

  // Rewatch / familiarity affinity (kids & comfort rewatches)
  const key = contentKey(item);
  const seenBefore = ctx.recentKeys ? ctx.recentKeys.has(key) : ctx.signals.recentItems.some(r => contentKey(r) === key);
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
