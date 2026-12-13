import { TmdbClient } from './tmdb';
import { contentKey, learningDatabase, type ViewingContext } from './recommendation-signals';
import type { MediaItem } from '@/types';

export async function personalisedArtwork(profile: string, item: MediaItem, context: ViewingContext, tmdb = new TmdbClient()) {
  if (!item.tmdbId || !tmdb.isConfigured()) return null;
  const variants = await tmdb.getArtworkVariants(item.tmdbId, item.type === 'Movie' ? 'movie' : 'tv');
  const observations = learningDatabase().prepare(`SELECT artwork,event,SUM(count) AS count FROM recommendation_events
    WHERE profile_id=? AND content_key=? AND artwork<>'' GROUP BY artwork,event`)
    .all(profile, contentKey(item)) as Array<{ artwork: string; event: string; count: number }>;
  const pick = (images: typeof variants.posters, role: 'poster' | 'backdrop') => {
    const candidates = images.filter(image => /^\/[a-zA-Z0-9]+\.(jpg|png|webp)$/.test(image.file_path))
      .filter(image => !image.iso_639_1 || image.iso_639_1 === context.language.split('-')[0])
      .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0)).slice(0, 4);
    const score = (path: string) => {
      const stats = observations.filter(row => row.artwork === path);
      const impressions = stats.find(row => row.event === 'impression')?.count || 0;
      const clicks = stats.filter(row => row.event === 'click' || row.event === 'detail').reduce((sum, row) => sum + row.count, 0);
      let h = 0;
      for (const ch of `${profile}:${item.id}:${role}:${Math.floor(Date.now() / 604800000)}:${path}`) h = Math.imul(h, 31) + ch.charCodeAt(0) | 0;
      return (clicks + 1) / (impressions + 5) + 0.12 / Math.sqrt(impressions + 1) + (h >>> 0) / 4294967295 * 0.08;
    };
    return candidates.sort((a, b) => score(b.file_path) - score(a.file_path))[0]?.file_path;
  };
  const poster = pick(variants.posters, 'poster'), backdrop = pick(variants.backdrops, 'backdrop');
  const proxy = (path?: string) => path ? `/api/mobile/v1/image?url=${encodeURIComponent(`https://image.tmdb.org/t/p/w500${path}`)}` : undefined;
  return { id: item.id, type: item.type, posterUrl: proxy(poster), backdropUrl: proxy(backdrop), posterArtwork: poster, backdropArtwork: backdrop };
}
