import { stateDatabase } from '@/state/database';
import type { MediaItem } from '@/types';
export type PlaybackAvailability = { state: 'unknown' | 'release_found' | 'playable' | 'unavailable' | 'temporary_failure'; checkedAt?: number; expiresAt?: number; reason?: string };
const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (!ready.has(db)) { db.exec(`CREATE TABLE IF NOT EXISTS playback_availability (
    target_key TEXT PRIMARY KEY, state TEXT NOT NULL, checked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, reason TEXT NOT NULL)`); ready.add(db); }
  return db;
}
export function playbackTarget(item: Pick<MediaItem, 'id' | 'tmdbId' | 'type' | 'seasonNumber' | 'episodeNumber'>): string {
  const match = /^tmdb-(?:(movie|tv|ep)-)?(\d+)(?:-(\d+)-(\d+))?$/.exec(item.id);
  const id = item.tmdbId || (match ? Number(match[2]) : undefined);
  if (!id) return `native:${item.id}`;
  if (item.type === 'Movie') return `movie:${id}`;
  return `tv:${id}:${item.seasonNumber || Number(match?.[3]) || 1}:${item.episodeNumber || Number(match?.[4]) || 1}`;
}
export function rememberPlaybackAvailability(target: string, state: Exclude<PlaybackAvailability['state'], 'unknown'>, reason = '', now = Date.now()) {
  const ttl = { release_found: 15 * 60000, playable: 24 * 3600000, unavailable: 10 * 60000, temporary_failure: 2 * 60000 }[state];
  database().prepare(`INSERT INTO playback_availability(target_key,state,checked_at,expires_at,reason) VALUES(?,?,?,?,?)
    ON CONFLICT(target_key) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,expires_at=excluded.expires_at,reason=excluded.reason`)
    .run(target, state, now, now + ttl, reason.slice(0, 160));
}
export function cachedPlaybackAvailability(item: MediaItem, now = Date.now()): PlaybackAvailability {
  if (item.source === 'native' && item.status === 'available') return { state: 'playable' };
  const row = database().prepare('SELECT state,checked_at AS checkedAt,expires_at AS expiresAt,reason FROM playback_availability WHERE target_key=?')
    .get(playbackTarget(item)) as PlaybackAvailability | undefined;
  return row?.expiresAt && row.expiresAt > now ? row : { state: 'unknown' };
}
