import type { MediaItem, MediaRowSection } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import type { RecommendationRow } from '@/lib/recommendation-rows';
import { scoreSequenceFit, type SequenceProfile } from './sequence';
import { getTitleVibes, type TitleVibeEntry } from './llm-critic';
import { applyEditorialRowCuration, getProfileBridgeRows } from './llm-ultimate';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function fnvHash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'pick';
}

function franchisePrefix(title: string): string {
  const words = (title || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return '';
  const prefix = `${words[0]} ${words[1]}`;
  return prefix.length >= 6 ? prefix : '';
}

function dominantGenre(items: MediaItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items.slice(0, 12)) {
    for (const g of item.genres || []) {
      const k = g.toLowerCase().trim();
      if (k) counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  let best = '';
  let bestCount = 0;
  for (const [g, c] of counts.entries()) {
    if (c > bestCount) { best = g; bestCount = c; }
  }
  return best;
}

function dominantType(items: MediaItem[]): 'Movie' | 'Series' | 'mixed' {
  if (!items.length) return 'mixed';
  const movies = items.filter(i => i.type === 'Movie').length / items.length;
  return movies > 0.75 ? 'Movie' : movies < 0.25 ? 'Series' : 'mixed';
}

/**
 * Calibrates raw per-profile scores across a feed into realistic Netflix-style
 * integers in [55, 99] using a hybrid of absolute score and within-feed percentile rank.
 */
export function computeCalibratedMatchPercentages(
  items: Array<{ key: string; rawScore: number }>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!items.length) return out;

  const sorted = [...items]
    .map(i => ({ key: i.key, score: Number.isFinite(i.rawScore) ? clamp(i.rawScore, 0, 1) : 0 }))
    .sort((a, b) => a.score - b.score || a.key.localeCompare(b.key));

  const n = sorted.length;
  const rankMap = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const pct = n === 1 ? 0.85 : i / (n - 1);
    rankMap.set(sorted[i].key, pct);
  }

  for (const entry of sorted) {
    const pctRank = rankMap.get(entry.key) ?? 0.5;
    const blended = 0.55 * pctRank + 0.45 * entry.score;
    const match = Math.round(55 + clamp(blended, 0, 1) * 44);
    out.set(entry.key, clamp(match, 55, 99));
  }
  return out;
}

/**
 * Generates genuine metadata-backed Netflix micro-rows: favorite creators/actors,
 * dominant decade+genre pairs, tonight's device/period context, and collaborative hidden gems.
 */
export function buildDynamicMicroRows(
  ranked: MediaItem[],
  signals: RecommendationSignals,
  options: { isKids: boolean; cfItems?: MediaItem[]; nowMs?: number; profileId?: string },
): RecommendationRow[] {
  const rows: RecommendationRow[] = [];
  if (!ranked.length) return rows;
  const now = options.nowMs ?? Date.now();

  // 1. Favorite Creator / Actor rows (up to 2 rows)
  const topPeople = [...signals.peopleWeights.entries()]
    .filter(([name, weight]) => name.trim().length >= 3 && weight >= 3)
    .sort((a, b) => b[1] - a[1]);

  let creatorRows = 0;
  for (const [personLower] of topPeople) {
    if (creatorRows >= 2) break;
    const directorMatches = ranked.filter(item => item.director && item.director.toLowerCase() === personLower);
    const castMatches = ranked.filter(item =>
      (item.cast || []).slice(0, 5).some(c => c?.name && c.name.toLowerCase() === personLower),
    );
    const isDirector = directorMatches.length >= castMatches.length && directorMatches.length >= 4;
    const matches = isDirector ? directorMatches : castMatches;
    if (matches.length < 4) continue;
    const displayName = (isDirector
      ? directorMatches[0].director
      : castMatches[0].cast?.find(c => c?.name?.toLowerCase() === personLower)?.name) || personLower;
    rows.push({
      id: `recommended-narrow-creator-${slugify(personLower)}`,
      title: isDirector ? `More from ${displayName}` : `Starring ${displayName}`,
      purpose: 'genre',
      items: matches,
    });
    creatorRows++;
  }

  // 2. Decade + Favorite Genre micro-rows (up to 2 rows)
  const decadeCounts = new Map<number, number>();
  for (const item of signals.recentItems.slice(0, 60)) {
    if (item.year && item.year >= 1950 && item.year <= 2100) {
      const dec = Math.floor(item.year / 10) * 10;
      decadeCounts.set(dec, (decadeCounts.get(dec) || 0) + 1);
    }
  }
  const topDecades = [...decadeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([d]) => d);
  const topGenres = [...signals.genreWeights.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([g]) => g);

  let decadeRows = 0;
  for (const genreLower of topGenres) {
    for (const decade of topDecades) {
      if (decadeRows >= 2) break;
      const matches = ranked.filter(item =>
        item.year && item.year >= decade && item.year < decade + 10
        && (item.genres || []).some(g => g.toLowerCase().trim() === genreLower),
      );
      if (matches.length < 5) continue;
      const displayGenre = matches[0].genres.find(g => g.toLowerCase().trim() === genreLower)
        || (genreLower.charAt(0).toUpperCase() + genreLower.slice(1));
      rows.push({
        id: `recommended-narrow-${decade}s-${slugify(genreLower)}`,
        title: `${decade}s ${displayGenre} Picks`,
        purpose: 'genre',
        affinityGenres: [displayGenre],
        items: matches,
      });
      decadeRows++;
    }
  }

  // 3. Tonight's context row (1 row)
  const period = signals.context?.period || 'evening';
  const device = signals.context?.device || 'desktop';
  const day = new Date(now).getDay();
  const isWeekend = day === 0 || day === 6;

  if (device === 'mobile' || period === 'night') {
    const quick = ranked.filter(item => item.durationMinutes && item.durationMinutes > 0 && item.durationMinutes <= 95);
    if (quick.length >= 5) {
      rows.push({
        id: 'recommended-narrow-tonight-quick',
        title: 'Quick Picks Under 95 Minutes',
        purpose: 'short',
        items: quick,
      });
    }
  } else if (device === 'tv' && (period === 'evening' || isWeekend) && !options.isKids) {
    const acclaimed = ranked.filter(
      item => item.type === 'Movie'
        && (item.durationMinutes || 0) >= 105
        && (item.communityRating || 0) >= 7.5,
    );
    if (acclaimed.length >= 5) {
      rows.push({
        id: 'recommended-narrow-tonight-acclaimed',
        title: 'Acclaimed Movie Night',
        purpose: 'rated',
        items: acclaimed,
      });
    }
  }

  // 4. Collaborative Hidden Gems row
  if (options.cfItems && options.cfItems.length >= 5) {
    rows.push({
      id: 'recommended-narrow-hidden-gems',
      title: 'Hidden Gems for Your Taste',
      purpose: 'personal',
      items: options.cfItems,
    });
  }

  // 5. LLM Vibe Micro-Rows (up to 2 rows: mood+pacing and top recurring specific vibe tag)
  try {
    const recentKeys = signals.recentItems.slice(0, 40).map(contentKey);
    const rankedKeys = ranked.map(contentKey);
    const vibeMap = getTitleVibes([...new Set([...recentKeys, ...rankedKeys])]);
    if (vibeMap.size > 0) {
      const moodWeights = new Map<string, number>();
      const pacingWeights = new Map<string, number>();
      const tagWeights = new Map<string, number>();
      recentKeys.forEach((k, idx) => {
        const entry = vibeMap.get(k);
        if (!entry) return;
        const w = 1 / (1 + idx * 0.15);
        if (entry.mood) moodWeights.set(entry.mood, (moodWeights.get(entry.mood) || 0) + w);
        if (entry.pacing) pacingWeights.set(entry.pacing, (pacingWeights.get(entry.pacing) || 0) + w);
        for (const tag of entry.vibes) {
          tagWeights.set(tag, (tagWeights.get(tag) || 0) + w);
        }
      });

      const titleCase = (s: string) => s.split(/[\s-]+/).filter(Boolean).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(s.includes('-') ? '-' : ' ');
      const eligible = (item: MediaItem): TitleVibeEntry | undefined => {
        const v = vibeMap.get(contentKey(item));
        if (!v) return undefined;
        if (options.isKids && v.kidsWarning) return undefined;
        return v;
      };

      const topMood = [...moodWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const topPacing = [...pacingWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (topMood) {
        const comboMatches = topPacing
          ? ranked.filter(item => { const v = eligible(item); return v && v.mood === topMood && v.pacing === topPacing; })
          : [];
        const moodMatches = comboMatches.length >= 5
          ? comboMatches
          : ranked.filter(item => { const v = eligible(item); return v && v.mood === topMood; });
        if (moodMatches.length >= 5) {
          const usedPacing = comboMatches.length >= 5 && topPacing;
          const rowTitle = usedPacing
            ? `${titleCase(topPacing)} & ${titleCase(topMood)} Picks`
            : `${titleCase(topMood)} Watches`;
          rows.push({
            id: `recommended-narrow-vibe-mood-${slugify(usedPacing ? `${topPacing}-${topMood}` : topMood)}`,
            title: rowTitle,
            purpose: 'personal',
            items: moodMatches,
          });
        }
      }

      const topTags = [...tagWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      for (const [tag] of topTags) {
        const tagMatches = ranked.filter(item => {
          const v = eligible(item);
          return v && v.vibes.includes(tag);
        });
        if (tagMatches.length >= 5) {
          rows.push({
            id: `recommended-narrow-vibe-tag-${slugify(tag)}`,
            title: `${titleCase(tag)} Picks`,
            purpose: 'personal',
            items: tagMatches,
          });
          break;
        }
      }

      if (device === 'mobile' || period === 'night') {
        const lightMatches = ranked.filter(item => {
          const v = eligible(item);
          return v && v.cognitiveLoad === 'light';
        });
        if (lightMatches.length >= 5) {
          rows.push({
            id: 'recommended-narrow-brain-light',
            title: 'Effortless Late-Night Watches',
            purpose: 'personal',
            items: lightMatches,
          });
        }
      } else if (device === 'tv' && (period === 'evening' || isWeekend) && !options.isKids) {
        const deepMatches = ranked.filter(item => {
          const v = eligible(item);
          return v && v.cognitiveLoad === 'heavy';
        });
        if (deepMatches.length >= 5) {
          rows.push({
            id: 'recommended-narrow-brain-deep',
            title: 'Deep-Dive Epics',
            purpose: 'personal',
            items: deepMatches,
          });
        }
      }
    }
  } catch {
    // Vibe tables may be unavailable in pure unit tests without SQLite setup.
  }

  if (options.profileId) {
    const rankedByKey = new Map(ranked.map(i => [contentKey(i), i]));
    const bridgeRows = getProfileBridgeRows(options.profileId, rankedByKey, {
      isKids: options.isKids,
      blocked: signals.blocked,
      watchedKeys: new Set(signals.recentItems.map(contentKey)),
      nowMs: now,
    });
    rows.push(...bridgeRows);
    return applyEditorialRowCuration(options.profileId, rows, now);
  }

  return rows;
}

/**
 * Netflix 2D homepage row ranking: keeps anchor rows pinned, scores remaining rows
 * by weighted top-8 item predicted relevance + sequence boost, and applies a diversity
 * penalty to avoid stacking identical genres or media types consecutively.
 */
export function rerankLearnedRows2D(
  rows: MediaRowSection[],
  learnedScores: Map<string, Map<string, number>>,
  keyFn: (item: MediaItem) => string,
  options?: { isKids?: boolean; sequenceBoosts?: Map<string, number> },
): MediaRowSection[] {
  if (rows.length <= 2) return rows;

  const pinned: MediaRowSection[] = [];
  const remaining: Array<{
    row: MediaRowSection;
    index: number;
    score: number;
    genre: string;
    type: 'Movie' | 'Series' | 'mixed';
  }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.id === 'recommended-for-you') {
      pinned.unshift(row);
      continue;
    }
    if (options?.isKids && row.id === 'recommended-watch-again') {
      pinned.push(row);
      continue;
    }
    const rowScores = learnedScores.get(row.id);
    const head = row.items.slice(0, 8);
    let weightedSum = 0;
    let norm = 0;
    let seqSum = 0;
    let seqCount = 0;
    for (let j = 0; j < head.length; j++) {
      const k = keyFn(head[j]);
      const dcgW = 1 / Math.log2(j + 2);
      const s = rowScores?.get(k) ?? (1 - j / Math.max(1, head.length)) * 0.4;
      weightedSum += s * dcgW;
      norm += dcgW;
      const sb = options?.sequenceBoosts?.get(k);
      if (sb !== undefined) { seqSum += sb; seqCount++; }
    }
    const baseScore = norm > 0 ? weightedSum / norm : 0;
    const seqAvg = seqCount > 0 ? seqSum / seqCount : 0;
    remaining.push({
      row,
      index: i,
      score: baseScore + 0.15 * seqAvg,
      genre: dominantGenre(row.items),
      type: dominantType(row.items),
    });
  }

  const ordered: MediaRowSection[] = [...pinned];
  let prevGenre = ordered.length ? dominantGenre(ordered[ordered.length - 1].items) : '';
  let prevType: 'Movie' | 'Series' | 'mixed' = ordered.length ? dominantType(ordered[ordered.length - 1].items) : 'mixed';

  while (remaining.length > 0) {
    let bestPos = 0;
    let bestEff = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      let penalty = 0;
      if (prevGenre && cand.genre && cand.genre === prevGenre) penalty += 0.08;
      if (prevType !== 'mixed' && cand.type === prevType) penalty += 0.08;
      const eff = cand.score - penalty;
      if (eff > bestEff || (eff === bestEff && cand.index < remaining[bestPos].index)) {
        bestEff = eff;
        bestPos = i;
      }
    }
    const picked = remaining.splice(bestPos, 1)[0];
    ordered.push(picked.row);
    prevGenre = picked.genre;
    prevType = picked.type;
  }

  return ordered;
}

/**
 * Selects a personalized, diversified hero carousel (default 5 slides) combining
 * learned match score, sequential mood fit, taste/quality, playability, and fatigue rotation.
 */
export function selectPersonalizedHero(
  candidates: MediaItem[],
  options: {
    profileId: string;
    signals: RecommendationSignals;
    sequenceProfile?: SequenceProfile;
    learnedScores?: Map<string, number>;
    nowMs?: number;
    limit?: number;
  },
): MediaItem[] {
  const limit = Math.max(1, options.limit ?? 5);
  const now = options.nowMs ?? Date.now();
  const bucket = Math.floor(now / (6 * 3600 * 1000));

  const unique = new Map<string, MediaItem>();
  for (const item of candidates) {
    if (!item.backdropUrl || !item.overview) continue;
    const key = contentKey(item);
    if (!unique.has(key)) unique.set(key, item);
  }
  if (!unique.size) return [];

  let maxGenreW = 0;
  for (const w of options.signals.genreWeights.values()) if (w > maxGenreW) maxGenreW = w;
  let maxPeopleW = 0;
  for (const w of options.signals.peopleWeights.values()) if (w > maxPeopleW) maxPeopleW = w;

  const pool = [...unique.entries()].map(([key, item], index) => {
    const learned = options.learnedScores?.get(key);
    const matchNorm = learned !== undefined
      ? clamp(learned, 0, 1)
      : item.matchPercentage !== undefined
        ? clamp((item.matchPercentage - 50) / 50, 0, 1)
        : 0.5;

    const seqFit = options.sequenceProfile ? scoreSequenceFit(item, options.sequenceProfile).score : 0;

    // Taste + community rating
    const gScore = maxGenreW > 0 && item.genres?.length
      ? clamp(
          Math.max(0, ...item.genres.map(g => options.signals.genreWeights.get(g.toLowerCase().trim()) || 0)) / maxGenreW,
          0,
          1,
        )
      : 0;
    let pScore = 0;
    if (maxPeopleW > 0) {
      const dW = item.director ? Math.max(0, options.signals.peopleWeights.get(item.director.toLowerCase()) || 0) : 0;
      const cW = Math.max(0, ...(item.cast || []).slice(0, 5).map(c => options.signals.peopleWeights.get(c.name.toLowerCase()) || 0));
      pScore = clamp((dW + cW) / (maxPeopleW * 1.5), 0, 1);
    }
    const ratingNorm = item.communityRating ? clamp((item.communityRating - 5) / 5, 0, 1) : 0.4;
    const tasteQuality = clamp(0.45 * gScore + 0.20 * pScore + 0.35 * ratingNorm, 0, 1);

    const playableBonus = item.source === 'native' || item.playbackAvailability?.state === 'playable' ? 0.18 : 0;
    const ignored = options.signals.ignored.get(key) || 0;
    const fatigue = ignored > 0 ? 1 / (1 + 0.35 * ignored) : 1;
    const rotation = fnvHash(`${options.profileId}:${bucket}:${key}`) * 0.06;

    const baseScore = (0.40 * matchNorm + 0.20 * seqFit + 0.20 * tasteQuality + playableBonus + rotation) * fatigue;
    const primaryGenre = (item.genres?.[0] || '').toLowerCase().trim();
    const prefix = franchisePrefix(item.title);
    return { key, item, index, baseScore, primaryGenre, prefix };
  });

  const selected: typeof pool = [];
  const remaining = [...pool];
  while (selected.length < limit && remaining.length > 0) {
    let bestPos = 0;
    if (selected.length === 0) {
      for (let i = 1; i < remaining.length; i++) {
        if (remaining[i].baseScore > remaining[bestPos].baseScore || (remaining[i].baseScore === remaining[bestPos].baseScore && remaining[i].index < remaining[bestPos].index)) {
          bestPos = i;
        }
      }
    } else {
      let bestEff = -Infinity;
      const usedGenres = new Set(selected.map(s => s.primaryGenre).filter(Boolean));
      const usedPrefixes = new Set(selected.map(s => s.prefix).filter(Boolean));
      const movieCount = selected.filter(s => s.item.type === 'Movie').length;
      const seriesCount = selected.filter(s => s.item.type === 'Series').length;
      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        let penalty = 0;
        if (cand.primaryGenre && usedGenres.has(cand.primaryGenre)) penalty += 0.12;
        if (cand.prefix && usedPrefixes.has(cand.prefix)) penalty += 0.25;
        if (cand.item.type === 'Movie' && movieCount >= 3 && seriesCount === 0) penalty += 0.08;
        if (cand.item.type === 'Series' && seriesCount >= 3 && movieCount === 0) penalty += 0.08;
        const eff = cand.baseScore - penalty;
        if (eff > bestEff || (eff === bestEff && cand.index < remaining[bestPos].index)) {
          bestEff = eff;
          bestPos = i;
        }
      }
    }
    selected.push(remaining.splice(bestPos, 1)[0]);
  }

  return selected.map(s => s.item);
}
