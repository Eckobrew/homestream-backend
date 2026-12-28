import { randomUUID } from 'node:crypto';
import { stateDatabase } from '@/state/database';
import type { HomeResponse } from '@/public-api';
interface Snapshot { scope: string; expires: number; task: Promise<HomeResponse>; value?: HomeResponse; failed?: boolean; }
const snapshots = new Map<string, Snapshot>();
const lifetime = 24 * 60 * 60 * 1000;
const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (initialized.has(db)) return db;
  db.exec('CREATE TABLE IF NOT EXISTS home_feed_sessions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, value TEXT NOT NULL)');
  initialized.add(db);
  return db;
}
function restore(id: string): Snapshot | undefined {
  const row = database().prepare('SELECT * FROM home_feed_sessions WHERE id=? AND expires>?').get(id, Date.now()) as {scope:string;expires:number;value:string} | undefined;
  if (!row) return;
  const value = JSON.parse(row.value) as HomeResponse;
  return {scope:row.scope, expires:row.expires, value, task:Promise.resolve(value)};
}

const pause = (ms: number) => new Promise<null>(resolve => { const timer = setTimeout(() => resolve(null), ms); timer.unref?.(); });
export class FeedCursorError extends Error {}
/** Cursor snapshots freeze row order and are bound to the profile; learning and context changes affect future sessions. */
export async function homeFeedPage(scope: string, size: number, build: () => Promise<HomeResponse>, fallback: HomeResponse, cursor?: string): Promise<HomeResponse> {
  let id: string, offset = 0, snapshot: Snapshot;
  if (cursor) {
    let decoded: { id?: string; offset?: number };
    try { decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { throw new FeedCursorError('Invalid feed cursor'); }
    const existing = decoded.id && (snapshots.get(decoded.id) || restore(decoded.id));
    if (!existing || existing.expires < Date.now() || existing.scope !== scope || !Number.isInteger(decoded.offset) || decoded.offset! < 0) throw new FeedCursorError('Feed changed or expired. Refresh to continue.');
    id = decoded.id!; offset = decoded.offset!; snapshot = existing;
  } else {
    id = randomUUID();
    snapshot = { scope, expires: Date.now() + lifetime, task: build() };
    void snapshot.task.then(value => { snapshot.value = structuredClone(value);
      database().prepare('INSERT OR REPLACE INTO home_feed_sessions VALUES(?,?,?,?)').run(id, scope, snapshot.expires, JSON.stringify(value));
      database().prepare('DELETE FROM home_feed_sessions WHERE expires<?').run(Date.now()); }, () => { snapshot.failed = true; }).catch(() => { snapshot.failed = true; });
    snapshots.set(id, snapshot);
    const now = Date.now();
    for (const [key, value] of snapshots) {
      if (value.expires < now || snapshots.size > 32) snapshots.delete(key);
    }
  }
  const value = snapshot.value || await Promise.race([snapshot.task.catch(() => null), pause(cursor ? 1500 : 150)]);
  if (snapshot.failed) { snapshots.delete(id); throw new Error('The media feed is temporarily unavailable'); }
  const encode = (next: number) => Buffer.from(JSON.stringify({ id, offset: next })).toString('base64url');
  if (!value) return { ...(cursor ? { sections: [], isDemoMode: fallback.isDemoMode } : fallback), feedId: id,
    sections: cursor ? [] : fallback.sections.slice(0, size), requestSections: [], nextCursor: encode(offset), recommendationsPending: true };
  if (offset > value.sections.length) throw new FeedCursorError('Invalid feed offset');
  const sections = structuredClone(value.sections.slice(offset, offset + size));
  // Reuse the visible rows on Discover without duplicating the whole personalised catalogue in each payload.
  return { ...value, sections, requestSections: offset === 0 ? value.requestSections?.filter(row => !row.id.startsWith('recommended')).slice(0, 4) : [],
    feedId: id, recommendationsPending: false, nextCursor: offset + size < value.sections.length ? encode(offset + size) : undefined };
}
