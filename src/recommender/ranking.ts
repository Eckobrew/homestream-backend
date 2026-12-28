import type { MediaItem, MediaRowSection } from '@/types';

export interface RerankOptions {
  ignored?: Map<string, number>;
  exposureCounts?: Map<string, number>;
  variant?: 'balanced' | 'explore';
  diversityLambda?: number;
  enableExploration?: boolean;
}

const BROAD_ROWS = new Set(['recommended-for-you', 'recommended-movies', 'recommended-tv-shows']);
const RECENT_DECAY = [1.0, 0.75, 0.5, 0.35] as const;

/** Shared by live serving and offline replay; purpose-specific utility rows keep their ordering. */
export function rowEligibleForRerank(rowId: string): boolean {
  return ['recommended-for-you', 'recommended-movies', 'recommended-tv-shows'].includes(rowId)
    || rowId.startsWith('recommended-genre-') || rowId.startsWith('recommended-narrow-');
}

function franchisePrefix(title: string): string {
  const words = (title || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return '';
  const prefix = `${words[0]} ${words[1]}`;
  return prefix.length >= 6 ? prefix : '';
}

function itemSimilarity(a: MediaItem, b: MediaItem, mixedTypeRow: boolean): number {
  let sim = 0;
  // Genre Jaccard overlap
  const ga = new Set((a.genres || []).map(g => g.toLowerCase().trim()).filter(Boolean));
  const gb = new Set((b.genres || []).map(g => g.toLowerCase().trim()).filter(Boolean));
  if (ga.size && gb.size) {
    let inter = 0;
    for (const g of ga) if (gb.has(g)) inter++;
    sim += (inter / (ga.size + gb.size - inter)) * 0.55;
  }
  // Shared director or shared top-3 cast member
  const dirMatch = Boolean(a.director && b.director && a.director.toLowerCase() === b.director.toLowerCase());
  let castMatch = false;
  if (!dirMatch && a.cast?.length && b.cast?.length) {
    const ca = new Set(a.cast.slice(0, 3).map(c => c?.name?.toLowerCase()).filter(Boolean));
    castMatch = b.cast.slice(0, 3).some(c => c?.name && ca.has(c.name.toLowerCase()));
  }
  if (dirMatch || castMatch) sim += 0.25;
  // Shared franchise prefix
  const pa = franchisePrefix(a.title);
  if (pa && pa === franchisePrefix(b.title)) sim += 0.25;
  // Same media type in mixed rows
  if (mixedTypeRow && a.type === b.type) sim += 0.10;
  return Math.min(1, sim);
}

export function rerankLearnedRow(
  row: MediaRowSection,
  probabilities: Map<string, number>,
  key: (item: MediaItem) => string,
  blend = 1,
  options?: RerankOptions,
): MediaRowSection {
  if (!rowEligibleForRerank(row.id) || row.items.length <= 2) return row;
  const weight = Math.max(0, Math.min(1, blend));
  const isBroadRow = BROAD_ROWS.has(row.id);
  const mixedTypeRow = row.id === 'recommended-for-you';
  const lambdaDiv = options?.diversityLambda ?? (isBroadRow ? 0.12 : 0.06);
  const exploreBeta = options?.variant === 'explore' ? 0.06 : 0.035;

  const pool = row.items.map((item, index) => {
    const itemKey = key(item);
    const ign = options?.ignored?.get(itemKey) || 0;
    const fatigue = ign > 0 ? 1 / (1 + 0.12 * ign) : 1;
    const baseScore = ((1 - weight) * (1 - index / row.items.length) + weight * (probabilities.get(itemKey) ?? 0)) * fatigue;
    return { item, index, key: itemKey, baseScore };
  });

  const headLimit = Math.min(25, pool.length);
  const remaining = [...pool];
  const selected: typeof pool = [];

  while (selected.length < headLimit && remaining.length > 0) {
    let bestPos = 0;
    if (selected.length === 0) {
      // Slot #1 is always pure exploitation.
      let bestScore = remaining[0].baseScore;
      for (let i = 1; i < remaining.length; i++) {
        if (remaining[i].baseScore > bestScore || (remaining[i].baseScore === bestScore && remaining[i].index < remaining[bestPos].index)) {
          bestScore = remaining[i].baseScore;
          bestPos = i;
        }
      }
    } else {
      const slot = selected.length;
      const isExploreSlot = isBroadRow && Boolean(options?.enableExploration && options?.exposureCounts) && (slot === 4 || slot === 9);
      let topRemainingBase = remaining[0].baseScore;
      if (isExploreSlot) {
        for (let i = 1; i < remaining.length; i++) {
          if (remaining[i].baseScore > topRemainingBase) topRemainingBase = remaining[i].baseScore;
        }
      }
      const minExploreBase = topRemainingBase * 0.75;
      const recent = selected.slice(-4);
      let bestEff = -Infinity;

      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        let ucb = 0;
        if (isExploreSlot && cand.baseScore >= minExploreBase) {
          ucb = exploreBeta / Math.sqrt(1 + (options!.exposureCounts!.get(cand.key) || 0));
        }
        let maxSim = 0;
        for (let r = 0; r < recent.length; r++) {
          const prev = recent[recent.length - 1 - r];
          const weightedSim = RECENT_DECAY[r] * itemSimilarity(cand.item, prev.item, mixedTypeRow);
          if (weightedSim > maxSim) maxSim = weightedSim;
        }
        const eff = cand.baseScore + ucb - lambdaDiv * maxSim;
        if (eff > bestEff || (eff === bestEff && cand.index < remaining[bestPos].index)) {
          bestEff = eff;
          bestPos = i;
        }
      }
    }
    selected.push(remaining.splice(bestPos, 1)[0]);
  }

  remaining.sort((a, b) => b.baseScore - a.baseScore || a.index - b.index);
  return { ...row, items: [...selected, ...remaining].map(entry => entry.item) };
}
