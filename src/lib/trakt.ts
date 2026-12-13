import { providerJson } from './provider-cache';
import { getServerConfig } from './config';
import type { MediaItem } from '@/types';
import type { TmdbClient } from './tmdb';
interface TraktTitle { ids?: { trakt?: number; tmdb?: number }; }
interface TraktEntry { movie?: TraktTitle; show?: TraktTitle; }
export class TraktSuggestions {
  private clientId: string;
  constructor(clientId = getServerConfig().traktEnabled === false ? '' : getServerConfig().traktClientId || '') { this.clientId = clientId.trim(); }
  isConfigured() { return Boolean(this.clientId); }
  async testConnection(): Promise<{success: boolean}> {
    const titles = await this.request<unknown[]>('/movies/trending?limit=1', 'interactive');
    return { success: Array.isArray(titles) };
  }
  private async request<T>(endpoint: string, priority: 'background' | 'interactive' = 'background'): Promise<T | null> {
    if (!this.clientId) return null;
    return providerJson<T>({
      provider: 'trakt', credential: this.clientId, resource: endpoint,
      ttlMs: 6 * 3600000, timeoutMs: 10000, priority,
      fetch: () => fetch(`https://api.trakt.tv${endpoint}`, {
        headers: { 'trakt-api-version': '2', 'trakt-api-key': this.clientId, Accept: 'application/json' },
        signal: AbortSignal.timeout(1800),
      }),
    });
  }

  async candidates(seeds: Array<{ tmdbId: number; type: 'movie' | 'tv' }>, tmdb: TmdbClient): Promise<MediaItem[]> {
    if (!this.isConfigured() || !tmdb.isConfigured()) return [];
    const deadline = Date.now() + 6000;
    const related = await Promise.all(seeds.slice(0, 3).map(async seed => {
      const kind = seed.type === 'movie' ? 'movie' : 'show';
      const matches = await this.request<TraktEntry[]>(`/search/tmdb/${seed.tmdbId}?type=${kind}`);
      const id = Array.isArray(matches) ? matches[0]?.[kind]?.ids?.trakt : undefined;
      if (!Number.isSafeInteger(id) || !id || id < 1) return [];
      const titles = await this.request<TraktTitle[]>(`/${kind === 'movie' ? 'movies' : 'shows'}/${id}/related?limit=12`);
      return Array.isArray(titles) ? titles.map(title => ({ id: title.ids?.tmdb, type: seed.type })) : [];
    }));
    const trending = await Promise.all((['movie', 'tv'] as const).map(async type => {
      const kind = type === 'movie' ? 'movie' : 'show';
      const entries = await this.request<TraktEntry[]>(`/${type === 'movie' ? 'movies' : 'shows'}/trending?limit=10`);
      return Array.isArray(entries) ? entries.map(entry => ({ id: entry[kind]?.ids?.tmdb, type })) : [];
    }));
    // Round-robin lists so one seed or media type cannot consume the hydration budget.
    const lists = [...related, ...trending], unique = new Map<string, { id: number; type: 'movie' | 'tv' }>();
    for (let rank = 0; rank < 12; rank++) for (const list of lists) {
      const entry = list[rank];
      if (entry?.id && Number.isSafeInteger(entry.id) && entry.id > 0 && unique.size < 24) unique.set(`${entry.type}:${entry.id}`, { id: entry.id, type: entry.type });
    }
    const entries = [...unique.values()], results: Array<MediaItem | null> = Array(entries.length).fill(null);
    let index = 0;
    await Promise.all(Array.from({length: Math.min(3, entries.length)}, async () => {
      while (index < entries.length && Date.now() < deadline) {
        const current = index++, entry = entries[current];
        results[current] = await tmdb.getRecommendationMetadata(entry.id, entry.type, Math.min(1200, Math.max(1, deadline - Date.now()))).catch(() => null);
      }
    }));
    return results.filter((item): item is MediaItem => Boolean(item));
  }
}
