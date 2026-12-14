import { providerJson,providerRetainUntil } from './provider-cache';
import { stateDatabase } from '@/state/database';
import { fetch } from '@/upstream';
import { getServerConfig } from './config';
import { getNativeItemById } from './native-media';
import { resolveNativeFileByItemOrFileId } from './native-transcode';
import { KIDS_LIMITS, KidsRating } from './parental-store';

export function ratingAge(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const rating = raw.trim().toUpperCase().replace(/^(GB|UK|US)[-:/ ]/, '').replace(/\s+/g, '');
  const ages: Record<string, number> = {
    U: 0, G: 0, 'TV-Y': 0, TVY: 0, 'TV-G': 0, TVG: 0,
    'TV-Y7': 7, 'TV-Y7-FV': 7, TVY7: 7, PG: 8, 'TV-PG': 10, TVPG: 10,
    '12': 12, '12A': 12, 'PG-13': 13, PG13: 13, 'TV-14': 14, TV14: 14,
    '15': 15, '16': 16, R: 17, '18': 18, 'NC-17': 18, 'TV-MA': 18, TVMA: 18,
  };
  return Object.hasOwn(ages, rating) ? ages[rating] : null;
}

export const ratingAllowed = (rating: unknown, ceiling: KidsRating) => {
  const age = ratingAge(rating);
  return age !== null && age <= KIDS_LIMITS[ceiling];
};

const certificates = new Map<string, { rating: string | null; expires: number }>();
const pending = new Map<string, Promise<string | null>>();

function certificateDatabase() {
  const db = stateDatabase();
  db.exec(`CREATE TABLE IF NOT EXISTS parental_certifications (content_key TEXT PRIMARY KEY, rating TEXT, expires INTEGER NOT NULL)`);
  return db;
}
/** Only certifications fetched from the catalogue, never genre guesses or client-provided ratings. */
export function cachedCatalogCertification(id: number, type: 'movie' | 'tv'): string | null {
  const row = certificateDatabase().prepare('SELECT rating FROM parental_certifications WHERE content_key=? AND expires>?')
    .get(`${type}:${id}`, Date.now()) as { rating: string | null } | undefined;
  return row?.rating ?? null;
}
function keep(key: string, rating: string | null,retainUntil=Infinity) {
  const expires=Math.min(retainUntil,Date.now()+(rating?86400000:300000));
  if(expires<=Date.now())return rating;
  certificateDatabase().prepare(`INSERT INTO parental_certifications VALUES(?,?,?)
    ON CONFLICT(content_key) DO UPDATE SET rating=excluded.rating, expires=excluded.expires`)
    .run(key, rating, expires);
  certificates.delete(key);
  certificates.set(key, { rating, expires });
  while (certificates.size > 1000) certificates.delete(certificates.keys().next().value!);
  return rating;
}

/** Fetch actual certifications directly from TMDB. */
export async function catalogCertification(id: number, type: 'movie' | 'tv'): Promise<string | null> {
  const key = `${type}:${id}`;
  const found = certificates.get(key);
  if (found && found.expires>Date.now()) return found.rating;
  const persisted = cachedCatalogCertification(id, type);
  if (persisted) return persisted;
  if (pending.has(key)) return pending.get(key)!;
  const task = (async () => {
    const config = getServerConfig();
    const apiKey = (config.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
    if (!apiKey || !Number.isSafeInteger(id) || id <= 0) return null;
    try {
      const append = type === 'movie' ? 'release_dates' : 'content_ratings';
      const url = new URL(`https://api.themoviedb.org/3/${type}/${id}`);
      url.searchParams.set('api_key', apiKey);
      url.searchParams.set('append_to_response', append);
      const data=await providerJson<any>({provider:'tmdb',credential:apiKey,resource:`certification:${type}:${id}`,ttlMs:86400000,timeoutMs:5500,priority:process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND==='1'?'background':'interactive',fetch:()=>fetch(url.toString(),{signal:AbortSignal.timeout(5000)})});
      if(!data)return keep(key,null);
      const retainUntil=providerRetainUntil(data);
      const store=(rating:string|null)=>keep(key,rating,retainUntil);
      if (data.adult === true) return store(null);
      const records = type === 'movie'
        ? data.release_dates?.results || data.releases?.results || []
        : data.content_ratings?.results || [];
      for (const country of ['GB', 'US']) {
        const entries = records.filter((entry: Record<string, unknown>) => (entry.iso_3166_1 || entry.iso31661) === country);
        const values = entries.flatMap((entry: Record<string, unknown>) => type === 'movie'
          ? (entry.release_dates || entry.releaseDates || []) as { certification?: string }[]
          : [entry]);
        const ratings = values
          .map((value: { certification?: string; rating?: string }) => value.certification || value.rating || '')
          .filter((value: string) => ratingAge(value) !== null);
        if (ratings.length) return store(ratings.sort((a: string, b: string) => ratingAge(b)! - ratingAge(a)!)[0]);
      }
      return store(null);
    } catch {
      return keep(key, null);
    }
  })();
  pending.set(key, task);
  try {
    return await task;
  } finally {
    pending.delete(key);
  }
}

export function nativeCertification(id: string): string | null {
  const item = getNativeItemById(id);
  if (item) {
    if (ratingAge(item.rating) !== null) return item.rating!;
    if (item.type === 'Episode' && item.seriesId) {
      const parent = getNativeItemById(item.seriesId);
      if (parent && ratingAge(parent.rating) !== null) return parent.rating!;
    }
  }
  const file = resolveNativeFileByItemOrFileId(id);
  if (file?.item_id) {
    const owner = getNativeItemById(file.item_id);
    if (owner && ratingAge(owner.rating) !== null) return owner.rating!;
  }
  return null;
}
