import { TmdbClient } from './tmdb';
import { contentKey, learningDatabase, type ViewingContext } from './recommendation-signals';
import { getPosterStyles, profilePosterStyleAffinities } from './ai-features';
import type { MediaItem } from '@/types';

export async function personalisedArtwork(profile: string, item: MediaItem, context: ViewingContext, tmdb = new TmdbClient()) {
  if (!item.tmdbId || !tmdb.isConfigured()) return null;
  const variants = await tmdb.getArtworkVariants(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv');
  const observations = learningDatabase().prepare(`SELECT artwork,event,SUM(count) AS count FROM recommendation_events
    WHERE profile_id=? AND content_key=? AND artwork<>'' GROUP BY artwork,event`)
    .all(profile, contentKey(item)) as Array<{ artwork: string; event: string; count: number }>;
  const styleAffinities = (() => {
    try { return profilePosterStyleAffinities(profile); }
    catch { return new Map<string, number>(); }
  })();
  const pick = (images: typeof variants.posters, role: 'poster' | 'backdrop') => {
    const candidates = images.filter(image => /^\/[a-zA-Z0-9]+\.(jpg|png|webp)$/.test(image.file_path))
      .filter(image => !image.iso_639_1 || image.iso_639_1 === context.language.split('-')[0])
      .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0)).slice(0, 4);
    const styleMap = styleAffinities.size > 0
      ? (() => { try { return getPosterStyles(candidates.map(c => c.file_path)); } catch { return new Map(); } })()
      : new Map();
    const score = (path: string) => {
      const stats = observations.filter(row => row.artwork === path);
      const impressions = stats.find(row => row.event === 'impression')?.count || 0;
      const clicks = stats.filter(row => row.event === 'click' || row.event === 'detail').reduce((sum, row) => sum + row.count, 0);
      const plays = stats.find(row => row.event === 'play')?.count || 0;
      const completions = stats.find(row => row.event === 'complete')?.count || 0;
      const reward = clicks + 3 * plays + 4 * completions;
      let h = 0;
      for (const ch of `${profile}:${item.id}:${role}:${Math.floor(Date.now() / 604800000)}:${path}`) h = Math.imul(h, 31) + ch.charCodeAt(0) | 0;
      let visualBoost = 0;
      const style = styleMap.get(path);
      if (style && styleAffinities.size > 0) {
        const keys = [`palette:${style.palette}`, `comp:${style.composition}`, ...style.styles.map((s: string) => `style:${s}`)];
        const sum = keys.reduce((acc, k) => acc + (styleAffinities.get(k) || 0), 0);
        visualBoost = Math.max(-0.08, Math.min(0.14, (sum / Math.max(1, keys.length)) * 0.14));
      }
      const rawScore = (reward + 1) / (impressions + 5) + 0.12 / Math.sqrt(impressions + 1) + (h >>> 0) / 4294967295 * 0.08 + visualBoost;
      // Rotate stale posters that received >=3 impressions with zero engagement.
      const fatigue = impressions >= 3 && reward === 0 ? 1 / (1 + 0.5 * impressions) : 1;
      return rawScore * fatigue;
    };
    return candidates.sort((a, b) => score(b.file_path) - score(a.file_path))[0]?.file_path;
  };
  const poster = pick(variants.posters, 'poster'), backdrop = pick(variants.backdrops, 'backdrop');
  const proxy = (path?: string) => path ? `/api/mobile/v1/image?url=${encodeURIComponent(`https://image.tmdb.org/t/p/w500${path}`)}` : undefined;
  return { id: item.id, type: item.type, posterUrl: proxy(poster), backdropUrl: proxy(backdrop), posterArtwork: poster, backdropArtwork: backdrop };
}
