import type { MediaItem, MediaRowSection } from '@/types';

/** Shared by live serving and offline replay; purpose-specific utility rows keep their ordering. */
export function rowEligibleForRerank(rowId: string): boolean {
  return ['recommended-for-you', 'recommended-movies', 'recommended-tv-shows'].includes(rowId)
    || rowId.startsWith('recommended-genre-') || rowId.startsWith('recommended-narrow-');
}

export function rerankLearnedRow(row: MediaRowSection, probabilities: Map<string, number>, key: (item: MediaItem) => string, blend = 1): MediaRowSection {
  if (!rowEligibleForRerank(row.id) || row.items.length <= 2) return row;
  const weight = Math.max(0, Math.min(1, blend));
  return { ...row, items: row.items.map((item, index) => ({ item, index,
    score: (1 - weight) * (1 - index / row.items.length) + weight * (probabilities.get(key(item)) ?? 0),
  })).sort((a, b) => b.score - a.score || a.index - b.index).map(entry => entry.item) };
}
