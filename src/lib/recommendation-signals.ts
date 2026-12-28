import { recordSourceOutcome, resetSourceLearning } from './recommendation-source-learning';
import { recordRankingOutcome } from '@/recommender/ranking-evaluation-store';
import { resetOnlineRanker } from './recommendation-online-ranker';
import { standaloneRecommender } from '@/recommender/engine';
import { randomUUID } from 'node:crypto';
import { playbackTarget, rememberPlaybackAvailability } from './playback-availability';
import { readState, stateDatabase, stateTransaction } from '@/state/database';
import type { MediaItem, UserProfile } from '@/types';

export interface ViewingContext { period: 'morning' | 'afternoon' | 'evening' | 'night'; device: 'tv' | 'mobile' | 'desktop'; language: string; }
export function viewingContext(raw?: Partial<ViewingContext>): ViewingContext {
  return {
    period: ['morning', 'afternoon', 'evening', 'night'].includes(raw?.period || '') ? raw!.period! : 'evening',
    device: ['tv', 'mobile', 'desktop'].includes(raw?.device || '') ? raw!.device! : 'desktop',
    language: /^[a-z]{2}(?:-[A-Z]{2})?$/.test(raw?.language || '') ? raw!.language! : 'en',
  };
}
export function contextFromHeaders(headers: Headers): ViewingContext {
  try { return viewingContext(JSON.parse(headers.get('x-homestream-context') || '{}')); }
  catch { return viewingContext(); }
}
export function historyProfileId(profile: string): string {
  const match = readState<UserProfile[]>('profiles', []).find(p => p.id === profile || p.historyUserId === profile);
  return match?.historyUserId || match?.id || profile || 'default';
}
export function contentKey(item: Pick<MediaItem, 'id' | 'type' | 'tmdbId'> & { seriesId?: string }): string {
  const parsed = /^tmdb-(?:(movie|tv|ep)-)?(\d+)(?:-\d+-\d+)?$/.exec(item.id);
  const kind = item.type === 'Movie' ? 'Movie' : 'Series';
  return item.tmdbId || parsed ? `${kind}:${item.tmdbId || Number(parsed![2])}` : item.type === 'Episode' && item.seriesId ? item.seriesId : item.id;
}
export function validLearningItem(raw: unknown): MediaItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<MediaItem>;
  if (typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.id)
    || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 300
    || !['Movie', 'Series', 'Episode'].includes(item.type || '')) return null;
  return { id: item.id, title: item.title, type: item.type!, tmdbId: Number.isSafeInteger(item.tmdbId) && Number(item.tmdbId) > 0 ? item.tmdbId : undefined,
    genres: Array.isArray(item.genres) ? item.genres.filter((g): g is string => typeof g === 'string' && g.length <= 80).slice(0, 12) : [],
    year: Number.isInteger(item.year) && Number(item.year) >= 1800 && Number(item.year) <= 2200 ? item.year : undefined,
    durationMinutes: typeof item.durationMinutes === 'number' && item.durationMinutes > 0 && item.durationMinutes <= 1500 ? item.durationMinutes : undefined,
    seriesId: typeof item.seriesId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(item.seriesId) ? item.seriesId : undefined,
    seriesName: typeof item.seriesName === 'string' ? item.seriesName.slice(0, 300) : undefined,
    seasonNumber: Number.isInteger(item.seasonNumber) && Number(item.seasonNumber) > 0 ? item.seasonNumber : undefined,
    episodeNumber: Number.isInteger(item.episodeNumber) && Number(item.episodeNumber) > 0 ? item.episodeNumber : undefined,
    director: typeof item.director === 'string' ? item.director.slice(0, 120) : undefined,
    cast: Array.isArray(item.cast) ? item.cast.filter(person => person && typeof person.name === 'string').slice(0, 10).map(person => ({ name: person.name.slice(0, 120), role: '' })) : undefined,
    originalLanguage: typeof item.originalLanguage === 'string' ? item.originalLanguage.slice(0, 10) : undefined,
    originCountries: Array.isArray(item.originCountries) ? item.originCountries.filter(country => typeof country === 'string' && /^[A-Z]{2}$/.test(country)).slice(0, 10) : undefined,
    keywords: Array.isArray(item.keywords) ? item.keywords.filter(keyword => typeof keyword === 'string' && keyword.length <= 80).slice(0, 20) : undefined,
    posterUrl: '', backdropUrl: '', overview: '', source: item.source === 'native' ? 'native' : 'tmdb', status: 'not_requested',
  };
}
const lastPruned = new WeakMap<ReturnType<typeof stateDatabase>, number>();
const initialised = new WeakSet<ReturnType<typeof stateDatabase>>();
export function learningDatabase() {
  const db = stateDatabase();
  if (initialised.has(db)) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_feedback (
    profile_id TEXT NOT NULL, content_key TEXT NOT NULL, metadata_json TEXT NOT NULL,
    rating INTEGER NOT NULL DEFAULT 0, onboarding INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL, PRIMARY KEY(profile_id,content_key));
    CREATE TABLE IF NOT EXISTS recommendation_activity (
    profile_id TEXT NOT NULL, content_key TEXT NOT NULL, metadata_json TEXT NOT NULL,
    impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0, plays INTEGER NOT NULL DEFAULT 0,
    watch_seconds REAL NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, last_position REAL NOT NULL DEFAULT 0,
    last_progress_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY(profile_id,content_key));
    CREATE TABLE IF NOT EXISTS recommendation_events (
    day TEXT NOT NULL, profile_id TEXT NOT NULL, variant TEXT NOT NULL, content_key TEXT NOT NULL,
    row_id TEXT NOT NULL, context TEXT NOT NULL, artwork TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, seconds REAL NOT NULL DEFAULT 0,
    PRIMARY KEY(day,profile_id,variant,content_key,row_id,context,artwork,event));
    CREATE TABLE IF NOT EXISTS recommendation_settings (
    profile_id TEXT PRIMARY KEY, setup_done INTEGER NOT NULL DEFAULT 0,
    history_since INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS recommendation_playback_sessions (
    profile_id TEXT NOT NULL, session_id TEXT NOT NULL, playable_id TEXT NOT NULL, content_key TEXT NOT NULL,
    metadata_json TEXT NOT NULL, recommendation_id TEXT NOT NULL DEFAULT '', row_id TEXT NOT NULL DEFAULT '',
    artwork TEXT NOT NULL DEFAULT '', variant TEXT NOT NULL, started_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
    last_position REAL NOT NULL DEFAULT 0, watch_seconds REAL NOT NULL DEFAULT 0,
    play_counted INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id,session_id));
    CREATE INDEX IF NOT EXISTS recommendation_sessions_item ON recommendation_playback_sessions(profile_id,playable_id,last_at);
    CREATE TABLE IF NOT EXISTS recommendation_attributions (
    profile_id TEXT NOT NULL, recommendation_id TEXT NOT NULL, content_key TEXT NOT NULL, row_id TEXT NOT NULL,
    artwork TEXT NOT NULL, variant TEXT NOT NULL, shown_at INTEGER NOT NULL, details INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, plays INTEGER NOT NULL DEFAULT 0, watch_seconds REAL NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id,recommendation_id));
    CREATE INDEX IF NOT EXISTS recommendation_events_profile ON recommendation_events(profile_id,day);
    CREATE INDEX IF NOT EXISTS recommendation_activity_updated ON recommendation_activity(updated_at);`);
  const columns = new Set((db.prepare('PRAGMA table_info(recommendation_activity)').all() as Array<{name:string}>).map(column => column.name));
  if (!columns.has('viewed_at')) {
    db.exec('ALTER TABLE recommendation_activity ADD COLUMN viewed_at INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE recommendation_activity SET viewed_at=updated_at WHERE watch_seconds>0 OR completed>0 OR plays>0');
  }
  if (!columns.has('failure_at')) {
    db.exec('ALTER TABLE recommendation_activity ADD COLUMN failure_at INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE recommendation_activity SET failure_at=updated_at WHERE failures>0');
  }
  initialised.add(db);
  return db;
}
export function experimentVariant(profile: string): 'balanced' | 'explore' {
  let value = 0;
  for (const char of profile) value = Math.imul(value, 31) + char.charCodeAt(0) | 0;
  return (value >>> 0) % 2 ? 'explore' : 'balanced';
}
export function learningRevision(profile: string): number {
  const db = learningDatabase();
  return (db.prepare('SELECT revision FROM recommendation_settings WHERE profile_id=?').get(profile) as { revision: number } | undefined)?.revision || 0;
}
export function bumpLearningRevision(profile: string) {
  learningDatabase().prepare(`INSERT INTO recommendation_settings(profile_id,revision) VALUES(?,1)
    ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1`).run(profile);
}
export function setTitleRating(profile: string, item: MediaItem, rating: number, onboarding = false) {
  if (![-1, 0, 1, 2].includes(rating)) throw new Error('Rating must be -1, 0, 1 or 2');
  learningDatabase().prepare(`INSERT INTO recommendation_feedback(profile_id,content_key,metadata_json,rating,onboarding,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id,content_key) DO UPDATE SET metadata_json=excluded.metadata_json,
    rating=excluded.rating,onboarding=excluded.onboarding,updated_at=excluded.updated_at`)
    .run(profile, contentKey(item), JSON.stringify(item), rating, Number(onboarding), Date.now());
  bumpLearningRevision(profile);
}
export function finishTasteSetup(profile: string) {
  learningDatabase().prepare(`INSERT INTO recommendation_settings(profile_id,setup_done) VALUES(?,1)
    ON CONFLICT(profile_id) DO UPDATE SET setup_done=1`).run(profile);
  bumpLearningRevision(profile);
}
export function resetRecommendations(profile: string) {
  const db = learningDatabase();
  stateTransaction(db, () => {
    resetSourceLearning(profile);
    resetOnlineRanker(profile);
    standaloneRecommender.resetProfile(profile);
    for (const table of ['recommendation_feedback', 'recommendation_activity', 'recommendation_events', 'recommendation_playback_sessions', 'recommendation_attributions']) db.prepare(`DELETE FROM ${table} WHERE profile_id=?`).run(profile);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_jobs'").get()) {
      db.prepare('DELETE FROM recommendation_jobs WHERE profile=?').run(profile);
    }
    db.prepare(`INSERT INTO recommendation_settings(profile_id,setup_done,history_since,revision) VALUES(?,0,?,1)
      ON CONFLICT(profile_id) DO UPDATE SET setup_done=0,history_since=excluded.history_since,revision=revision+1`).run(profile, Date.now());
  });
}
export function historyCutoff(profile: string): number {
  return (learningDatabase().prepare('SELECT history_since FROM recommendation_settings WHERE profile_id=?').get(profile) as { history_since: number } | undefined)?.history_since || 0;
}
export type LearningEvent = 'impression' | 'click' | 'detail' | 'attempt' | 'play' | 'failure' | 'watch' | 'complete';
export function recordRecommendationEvent(profile: string, item: MediaItem, event: LearningEvent,
  context: ViewingContext, rowId = '', artwork = '', seconds = 0) {
  const db = learningDatabase(), key = contentKey(item), now = Date.now();
  const metadata = item.type === 'Episode' ? { ...item, id: item.seriesId || (item.tmdbId ? `tmdb-tv-${item.tmdbId}` : item.id), title: item.seriesName || item.title, type: 'Series' } : item;
  db.prepare(`INSERT INTO recommendation_activity(profile_id,content_key,metadata_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(profile_id,content_key) DO UPDATE SET metadata_json=json_patch(recommendation_activity.metadata_json,excluded.metadata_json),updated_at=excluded.updated_at`)
    .run(profile, key, JSON.stringify(metadata), now);
  const column = { impression: 'impressions', click: 'clicks', detail: 'clicks', attempt: 'clicks', play: 'plays', failure: 'failures', watch: 'watch_seconds', complete: 'completed' }[event];
  if (!(event === 'impression' && artwork)) db.prepare(`UPDATE recommendation_activity SET ${column}=${column}+? WHERE profile_id=? AND content_key=?`)
    .run(event === 'watch' ? Math.max(0, Math.min(seconds, 60)) : 1, profile, key);
  if (event === 'watch' || event === 'play' || event === 'complete') db.prepare('UPDATE recommendation_activity SET viewed_at=? WHERE profile_id=? AND content_key=?').run(now, profile, key);
  if (event === 'failure') db.prepare('UPDATE recommendation_activity SET failure_at=? WHERE profile_id=? AND content_key=?').run(now, profile, key);
  if (event === 'play' || event === 'complete') db.prepare('UPDATE recommendation_activity SET failures=0 WHERE profile_id=? AND content_key=?').run(profile, key);
  const bucket = `${context.period}:${context.device}:${context.language}`;
  db.prepare(`INSERT INTO recommendation_events(day,profile_id,variant,content_key,row_id,context,artwork,event,count,seconds)
    VALUES(?,?,?,?,?,?,?,?,1,?) ON CONFLICT(day,profile_id,variant,content_key,row_id,context,artwork,event)
    DO UPDATE SET count=count+1,seconds=seconds+excluded.seconds`)
    .run(new Date(now).toISOString().slice(0, 10), profile, experimentVariant(profile), key, rowId.slice(0, 120), bucket, artwork.slice(0, 180), event, Math.min(60, Math.max(0, seconds)));
  // Recompute on meaningful feedback; merely scrolling should not continually invalidate the feed.
  if (event === 'complete' || event === 'failure' || event === 'play') bumpLearningRevision(profile);
  // Keep learning observations for 90 days. Feedback itself remains until changed or reset.
  if (now - (lastPruned.get(db) || 0) >= 3600000) {
    db.prepare('DELETE FROM recommendation_events WHERE day < ?').run(new Date(now - 90 * 86400000).toISOString().slice(0, 10));
    lastPruned.set(db, now);
  }
}
export interface RecommendationOrigin { id: string; rowId: string; artwork?: string; }
export interface PlaybackObservation { sessionId?: string; playableId?: string; isPaused?: boolean; isStopped?: boolean; isStarted?: boolean; recommendation?: RecommendationOrigin; }
export function validRecommendationOrigin(raw: unknown): RecommendationOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as RecommendationOrigin;
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.id) || typeof value.rowId !== 'string' || value.rowId.length > 120) return undefined;
  return { id: value.id, rowId: value.rowId, artwork: typeof value.artwork === 'string' ? value.artwork.slice(0, 180) : '' };
}
function attribute(profile: string, item: MediaItem, origin: RecommendationOrigin | undefined, event: LearningEvent, seconds = 0) {
  if (!origin) return;
  const db = learningDatabase();
  recordSourceOutcome(profile, contentKey(item), origin, event, seconds);
  standaloneRecommender.observeOutcome(profile, contentKey(item), origin, event, seconds);
  db.prepare(`INSERT OR IGNORE INTO recommendation_attributions(profile_id,recommendation_id,content_key,row_id,artwork,variant,shown_at)
    VALUES(?,?,?,?,?,?,?)`).run(profile, origin.id, contentKey(item), origin.rowId, origin.artwork || '', experimentVariant(profile), Date.now());
  const column = { detail: 'details', click: 'details', attempt: 'attempts', play: 'plays', failure: 'failures', watch: 'watch_seconds', complete: 'completed', impression: undefined }[event];
  if (column) db.prepare(`UPDATE recommendation_attributions SET ${column}=${column}+? WHERE profile_id=? AND recommendation_id=? AND content_key=?`)
    .run(event === 'watch' ? seconds : 1, profile, origin.id, contentKey(item));
}
export function canonicalPlayableId(id: string): string {
  if (!id.startsWith('nat-f-')) return id;
  const db = learningDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_media_files'").get()) return id;
  const file = db.prepare('SELECT episode_id,item_id FROM native_media_files WHERE id=?').get(id) as {episode_id?:string;item_id:string} | undefined;
  return file?.episode_id || file?.item_id || id;
}
interface PlaybackSession { session_id: string; playable_id: string; content_key: string; recommendation_id: string; row_id: string; artwork: string; started_at: number; last_at: number; last_position: number; watch_seconds: number; play_counted: number; completed: number; stopped: number; }
function playbackSession(profile: string, item: MediaItem, at: number, observation: PlaybackObservation): PlaybackSession {
  const db = learningDatabase(), playable = canonicalPlayableId(observation.playableId || item.id);
  let id = observation.sessionId;
  if (id && !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid playback session');
  if (!id) {
    const previous = db.prepare('SELECT * FROM recommendation_playback_sessions WHERE profile_id=? AND playable_id=? ORDER BY last_at DESC LIMIT 1')
      .get(profile, playable) as unknown as PlaybackSession | undefined;
    id = previous && !previous.stopped && at - previous.last_at <= 30 * 60000 && !observation.isStarted ? previous.session_id : randomUUID();
  }
  const origin = observation.recommendation;
  db.prepare(`INSERT OR IGNORE INTO recommendation_playback_sessions(profile_id,session_id,playable_id,content_key,metadata_json,
    recommendation_id,row_id,artwork,variant,started_at,last_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(profile, id, playable, contentKey(item), JSON.stringify(item), origin?.id || '', origin?.rowId || '', origin?.artwork || '', experimentVariant(profile), at, 0);
  const session = db.prepare('SELECT * FROM recommendation_playback_sessions WHERE profile_id=? AND session_id=?').get(profile, id) as unknown as PlaybackSession;
  // Older TV releases sent compact episode metadata without the series ID.
  // Repair only that legacy identity, retaining the playable/session guard.
  if (session.playable_id === playable && playable.startsWith('nat-') && session.content_key !== contentKey(item)) {
    const episode = db.prepare('SELECT series_id FROM native_media_episodes WHERE id=?').get(playable) as {series_id:string} | undefined;
    if (episode && [playable, episode.series_id].includes(session.content_key)) {
      db.prepare('UPDATE recommendation_playback_sessions SET content_key=?,metadata_json=? WHERE profile_id=? AND session_id=?')
        .run(contentKey(item), JSON.stringify(item), profile, id);
      session.content_key = contentKey(item);
    }
  }
  if (session.playable_id !== playable || session.content_key !== contentKey(item)) throw new Error('Playback session belongs to another title');
  return session;
}
function sessionOrigin(session: PlaybackSession): RecommendationOrigin | undefined {
  return session.recommendation_id ? { id: session.recommendation_id, rowId: session.row_id, artwork: session.artwork } : undefined;
}
export function recordSessionEvent(profile: string, item: MediaItem, event: 'play' | 'failure', context: ViewingContext, observation: PlaybackObservation) {
  const session = playbackSession(profile, item, Date.now(), observation);
  if (event === 'play' && session.play_counted) return;
  if (event === 'play') learningDatabase().prepare('UPDATE recommendation_playback_sessions SET play_counted=1 WHERE profile_id=? AND session_id=?').run(profile, session.session_id);
  const origin = sessionOrigin(session);
  recordRecommendationEvent(profile, item, event, context, origin?.rowId, origin?.artwork);
  attribute(profile, item, origin, event);
  rememberPlaybackAvailability(playbackTarget({ ...item, id: observation.playableId || item.id }), event === 'play' ? 'playable' : 'temporary_failure', event === 'failure' ? 'Playback did not start' : 'Playback started');
}
export function recordAttributedEvent(profile: string, item: MediaItem, event: LearningEvent, context: ViewingContext, origin?: RecommendationOrigin, seconds = 0) {
  recordRecommendationEvent(profile, item, event, context, origin?.rowId, origin?.artwork, seconds);
  attribute(profile, item, origin, event, seconds);
}
export function recordLearningProgress(profile: string, item: MediaItem, positionSeconds: number, durationSeconds: number, context: ViewingContext, recordedAt = Date.now(), observation: PlaybackObservation = {}) {
  const db = learningDatabase();
  const session = playbackSession(profile, item, recordedAt, observation);
  if (session.stopped || session.last_at >= recordedAt) return;
  const elapsed = session.last_at ? Math.max(0, (recordedAt - session.last_at) / 1000) : 0;
  const movement = positionSeconds - session.last_position;
  const seconds = !observation.isPaused && movement > 0 && movement <= elapsed * 1.5 + 3 ? Math.min(movement, elapsed, 60) : 0;
  const origin = sessionOrigin(session);
  if (seconds > 0) {
    if (!session.play_counted) recordSessionEvent(profile, item, 'play', context, { ...observation, sessionId: session.session_id });
    recordAttributedEvent(profile, item, 'watch', context, origin, seconds);
  }
  db.prepare('UPDATE recommendation_playback_sessions SET last_position=?,last_at=?,watch_seconds=watch_seconds+?,stopped=? WHERE profile_id=? AND session_id=?')
    .run(positionSeconds, recordedAt, seconds, Number(Boolean(observation.isStopped)), profile, session.session_id);
  if (session.watch_seconds < 120 && session.watch_seconds + seconds >= 120) {
    bumpLearningRevision(profile);
    try { recordRankingOutcome(profile, session.session_id, contentKey(item), session.started_at, recordedAt); } catch { /* Diagnostics cannot interrupt playback. */ }
  }
  const watched = db.prepare('SELECT SUM(watch_seconds) AS seconds FROM recommendation_playback_sessions WHERE profile_id=? AND playable_id=?')
    .get(profile, session.playable_id) as { seconds: number };
  if (seconds > 0 && durationSeconds > 0 && positionSeconds >= durationSeconds * 0.9 && watched.seconds >= durationSeconds * 0.8 && !session.completed) {
    db.prepare('UPDATE recommendation_playback_sessions SET completed=1 WHERE profile_id=? AND session_id=?').run(profile, session.session_id);
    recordAttributedEvent(profile, item, 'complete', context, origin);
  }
}
interface FeedbackRow { content_key: string; metadata_json: string; rating: number; onboarding: number; updated_at: number; }
interface ActivityRow { content_key: string; metadata_json: string; impressions: number; clicks: number; plays: number; watch_seconds: number; completed: number; failures: number; updated_at: number; viewed_at: number; failure_at: number; }
export interface RecommendationSignals {
  peopleWeights: Map<string, number>; blocked: Set<string>; boosts: Map<string, number>; genreWeights: Map<string, number>;
  peerItems: MediaItem[]; ratedItems: MediaItem[]; recentItems: MediaItem[];
  ignored: Map<string, number>; failed: Set<string>; context: ViewingContext;
  variant: 'balanced' | 'explore';
}
export function recommendationSignals(profile: string, context = viewingContext()): RecommendationSignals {
  const db = learningDatabase();
  const feedback = db.prepare('SELECT * FROM recommendation_feedback WHERE profile_id=?').all(profile) as unknown as FeedbackRow[];
  const activity = db.prepare('SELECT * FROM recommendation_activity WHERE profile_id=? ORDER BY updated_at DESC LIMIT 1000').all(profile) as unknown as ActivityRow[];
  const profileRecord = readState<UserProfile[]>('profiles', []).find(p => p.id === profile || p.historyUserId === profile);
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profile_media_prefs'").get()) {
    const preferences = db.prepare('SELECT audio_lang FROM profile_media_prefs WHERE profile_id=?').get(profileRecord?.id || profile) as { audio_lang?: string } | undefined;
    const languageCodes: Record<string, string> = { eng: 'en', fra: 'fr', fre: 'fr', spa: 'es', deu: 'de', ger: 'de', ita: 'it', jpn: 'ja', kor: 'ko' };
    const raw = preferences?.audio_lang?.toLowerCase();
    const language = raw && (languageCodes[raw] || (/^[a-z]{2}$/.test(raw) ? raw : undefined));
    if (language) context = { ...context, language };
  }
  const cutoff = historyCutoff(profile);
  const result: RecommendationSignals = { peopleWeights: new Map(), blocked: new Set(), boosts: new Map(), genreWeights: new Map(), peerItems: [], ratedItems: [], recentItems: [], ignored: new Map(), failed: new Set(), context, variant: experimentVariant(profile) };
  const addGenres = (item: MediaItem, weight: number) => {
    item.genres.forEach(genre => {
      const key = genre.toLowerCase().trim(); result.genreWeights.set(key, (result.genreWeights.get(key) || 0) + weight);
    });
    [...(item.cast || []).slice(0, 5).map(person => person.name), ...(item.director ? [item.director] : [])].forEach(name => {
      const key = name.toLowerCase(); result.peopleWeights.set(key, (result.peopleWeights.get(key) || 0) + weight);
    });
  };
  for (const row of activity) {
    const item = JSON.parse(row.metadata_json) as MediaItem;
    const recency = Math.pow(0.5, (Date.now() - (row.viewed_at || row.updated_at)) / (30 * 86400000));
    const strength = (row.completed ? 3 : Math.min(row.watch_seconds / 600, 2)) * recency;
    if (strength) { addGenres(item, strength); result.boosts.set(row.content_key, strength); }
    if (row.watch_seconds >= 120) result.recentItems.push(item);
    if (row.failures && row.failure_at > Date.now() - 6 * 3600000) result.failed.add(row.content_key);
    if (row.impressions >= 4 && row.clicks === 0 && row.plays === 0) result.ignored.set(row.content_key, Math.min(8, row.impressions / 2));
  }
  // Native and torrent watch state is also useful before recommendation telemetry has accumulated.
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='native_watch_history'").get()) {
    const watched = db.prepare(`SELECT m.*,p.watch_seconds,p.played,p.last_played_at FROM native_watch_history p
      JOIN native_media_items m ON m.id=COALESCE(p.series_id,p.item_id)
      WHERE p.profile_id=? AND (p.played=1 OR p.watch_seconds>=120)
      ORDER BY p.last_played_at DESC LIMIT 100`).all(profile) as Array<Record<string, unknown>>;
    const seen = new Set<string>();
    for (const row of watched) {
      const when = Date.parse(String(row.last_played_at));
      if (when < cutoff || seen.has(String(row.id))) continue;
      seen.add(String(row.id));
      const item = { id: String(row.id), title: String(row.title), type: row.type as MediaItem['type'], tmdbId: Number(row.tmdb_id) || undefined, genres: JSON.parse(String(row.genres_json || '[]')) } as MediaItem;
      addGenres(item, (row.played ? 3 : 1) * Math.pow(0.5, Math.max(0, Date.now() - when) / (30 * 86400000)));
      result.recentItems.push(item);
    }
  }
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stream_resume_metadata'").get()) {
    const streamed = db.prepare(`SELECT m.metadata_json,p.position_ticks,p.updated_at FROM stream_resume_metadata m
      JOIN stream_progress p USING(profile_id,item_id) WHERE p.profile_id=? AND EXISTS (SELECT 1 FROM recommendation_activity a WHERE a.profile_id=p.profile_id AND a.content_key=CASE WHEN json_extract(m.metadata_json,'$.type')='Movie' THEN 'Movie:' ELSE 'Series:' END || json_extract(m.metadata_json,'$.tmdbId') AND a.watch_seconds>=120)
      ORDER BY p.updated_at DESC LIMIT 100`).all(profile) as Array<{ metadata_json: string; position_ticks: number; updated_at: number }>;
    for (const row of streamed) {
      if (row.updated_at < cutoff) continue;
      const raw = JSON.parse(row.metadata_json) as MediaItem;
      const item = { ...raw, id: raw.seriesId || raw.id, title: raw.seriesName || raw.title, type: raw.type === 'Episode' ? 'Series' as const : raw.type };
      result.recentItems.push(item);
      addGenres(item, 1.5 * Math.pow(0.5, (Date.now() - row.updated_at) / (30 * 86400000)));
    }
  }
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='netflix_watch_history'").get()) {
    const imported = db.prepare(`SELECT metadata_json,MAX(watched_at) AS last_watched,COUNT(*) AS views
      FROM netflix_watch_history WHERE profile_id=? AND watched_at>=? AND metadata_json IS NOT NULL
      GROUP BY json_extract(metadata_json,'$.id') ORDER BY last_watched DESC`)
      .all(profile, cutoff) as Array<{ metadata_json: string; last_watched: number; views: number }>;
    const recentKeys = new Set(result.recentItems.map(contentKey));
    for (const row of imported) {
      const item = JSON.parse(row.metadata_json) as MediaItem;
      // An episode listing is a taste signal, not evidence that the whole series is complete.
      const weight = Math.min(3, 1 + Math.log2(row.views)) * Math.pow(0.5, Math.max(0, Date.now() - row.last_watched) / (90 * 86400000));
      addGenres(item, weight);
      const key = contentKey(item);
      if (!recentKeys.has(key)) { result.recentItems.push(item); recentKeys.add(key); }
    }
  }
  const hasRecentViewing = result.recentItems.length > 0;
  for (const row of feedback) {
    const item = JSON.parse(row.metadata_json) as MediaItem;
    if (row.rating < 0) result.blocked.add(row.content_key);
    if (row.rating > 0) { result.ratedItems.push(item); result.boosts.set(row.content_key, row.rating * 5); }
    addGenres(item, row.rating * (row.onboarding && hasRecentViewing ? 0.5 : 3));
  }
  // Context is learned from actual sustained viewing, never demographic assumptions.
  const contextual = db.prepare(`SELECT a.metadata_json,SUM(e.seconds) AS seconds FROM recommendation_events e
    JOIN recommendation_activity a ON a.profile_id=e.profile_id AND a.content_key=e.content_key
    WHERE e.profile_id=? AND e.event='watch' AND e.context=? GROUP BY e.content_key HAVING seconds>=120`)
    .all(profile, `${context.period}:${context.device}:${context.language}`) as Array<{ metadata_json: string; seconds: number }>;
  for (const row of contextual) addGenres(JSON.parse(row.metadata_json), Math.min(3, row.seconds / 1200));
  // Anonymous household collaborative filtering. Require two shared positive titles before using a neighbour.
  const positive = new Set([...result.boosts].filter(([, boost]) => boost > 0).map(([key]) => key));
  for (const item of result.recentItems) positive.add(contentKey(item));
  const neighbours = db.prepare(`SELECT profile_id,content_key,metadata_json,rating FROM recommendation_feedback WHERE profile_id<>? AND rating>0
    UNION ALL SELECT profile_id,content_key,metadata_json,1 AS rating FROM recommendation_activity WHERE profile_id<>? AND (watch_seconds>=600 OR completed>0)`)
    .all(profile, profile) as Array<{ profile_id: string; content_key: string; metadata_json: string; rating: number }>;
  const byProfile = new Map<string, Map<string, typeof neighbours[number]>>();
  neighbours.forEach(row => {
    const entries = byProfile.get(row.profile_id) || new Map(); entries.set(row.content_key, row); byProfile.set(row.profile_id, entries);
  });
  const peers = new Map<string, { item: MediaItem; score: number }>();
  for (const entries of byProfile.values()) {
    const shared = [...entries.keys()].filter(key => positive.has(key)).length;
    if (shared < 2) continue;
    const similarity = shared / Math.sqrt(Math.max(1, positive.size * entries.size));
    for (const [key, row] of entries) {
      if (positive.has(key) || result.blocked.has(key)) continue;
      const current = peers.get(key);
      peers.set(key, { item: JSON.parse(row.metadata_json), score: (current?.score || 0) + similarity * row.rating });
    }
  }
  result.peerItems = [...peers.values()].sort((a, b) => b.score - a.score).slice(0, 60).map(entry => entry.item);
  return result;
}
export function recommendationState(profile: string) {
  const db = learningDatabase();
  const ratings = db.prepare('SELECT content_key,metadata_json,rating,onboarding FROM recommendation_feedback WHERE profile_id=? ORDER BY updated_at DESC').all(profile) as unknown as FeedbackRow[];
  const settings = db.prepare('SELECT setup_done FROM recommendation_settings WHERE profile_id=?').get(profile) as { setup_done: number } | undefined;
  const metrics = db.prepare(`SELECT variant,event,SUM(count) AS count,SUM(seconds) AS seconds FROM recommendation_events
    WHERE profile_id=? GROUP BY variant,event`).all(profile);
  return { ratings: ratings.map(row => ({ key: row.content_key, item: JSON.parse(row.metadata_json), rating: row.rating })),
    setupDone: Boolean(settings?.setup_done || ratings.length), variant: experimentVariant(profile), metrics };
}
export function personaliseSearch(items: MediaItem[], query: string, signals: RecommendationSignals): MediaItem[] {
  const text = query.trim().toLowerCase();
  return items.map((item, index) => {
    const title = item.title.toLowerCase();
    const relevance = title === text ? 10000 : title.startsWith(text) ? 1000 : title.includes(text) ? 100 : 0;
    const taste = item.genres.reduce((sum, genre) => sum + (signals.genreWeights.get(genre.toLowerCase()) || 0), 0);
    return { item, score: relevance + Math.min(20, taste) + (signals.boosts.get(contentKey(item)) || 0) - index * 0.01 };
  }).sort((a, b) => b.score - a.score).map(entry => entry.item);
}

export function wilsonInterval(successes: number, total: number): [number, number] | null {
  if (!total) return null;
  const z = 1.96, p = successes / total, denominator = 1 + z * z / total;
  const centre = (p + z * z / (2 * total)) / denominator;
  const margin = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denominator;
  return [Math.max(0, centre - margin), Math.min(1, centre + margin)];
}
export function recommendationExperimentReport() {
  const db = learningDatabase();
  const rows = db.prepare(`SELECT variant,event,SUM(count) AS count,SUM(seconds) AS seconds FROM recommendation_events
    WHERE event<>'impression' OR artwork='' GROUP BY variant,event`).all() as Array<{ variant: string; event: string; count: number; seconds: number }>;
  const units = db.prepare(`SELECT variant,profile_id,MAX(CASE WHEN event='impression' AND artwork='' THEN 1 ELSE 0 END) AS exposed,
    MAX(CASE WHEN event='play' THEN 1 ELSE 0 END) AS played FROM recommendation_events GROUP BY variant,profile_id`).all() as Array<{variant:string;profile_id:string;exposed:number;played:number}>;
  const convertedProfiles = db.prepare('SELECT profile_id,variant,MAX(CASE WHEN plays>0 THEN 1 ELSE 0 END) AS converted FROM recommendation_attributions WHERE row_id<>\'direct\' GROUP BY profile_id,variant').all() as Array<{profile_id:string;variant:string;converted:number}>;
  const attributed = db.prepare(`SELECT variant,COUNT(*) AS shown,SUM(CASE WHEN attempts>0 THEN 1 ELSE 0 END) AS attempted,
    SUM(CASE WHEN plays>0 THEN 1 ELSE 0 END) AS started,SUM(CASE WHEN plays>0 AND attempts>0 THEN 1 ELSE 0 END) AS attempted_started,SUM(watch_seconds) AS watch_seconds FROM recommendation_attributions WHERE row_id<>'direct' GROUP BY variant`)
    .all() as Array<{variant:string;shown:number;attempted:number;started:number;attempted_started:number;watch_seconds:number}>;
  return ['balanced', 'explore'].map(variant => {
    const observations = rows.filter(row => row.variant === variant), profiles = units.filter(row => row.variant === variant && row.exposed);
    const count = (event: string) => observations.find(row => row.event === event)?.count || 0;
    const impressions = count('impression'), plays = count('play');
    const watchSeconds = observations.find(row => row.event === 'watch')?.seconds || 0;
    const conversions = profiles.filter(row => convertedProfiles.some(attribution => attribution.profile_id === row.profile_id && attribution.variant === variant && attribution.converted)).length;
    const origin = attributed.find(row => row.variant === variant);
    return { variant, profiles: profiles.length, impressions, clicks: count('click') + count('detail'), attempts: count('attempt'),
      plays, completions: count('complete'), failures: count('failure'), watchSeconds,
      clickThroughRate: impressions ? (count('click') + count('detail')) / impressions : null,
      watchSecondsPerPlay: plays ? watchSeconds / plays : null,
      profileConversionInterval: wilsonInterval(conversions, profiles.length),
      attributedStarts: origin?.started || 0, attributedAttempts: origin?.attempted || 0,
      attributedStartRate: origin?.attempted ? origin.attempted_started / origin.attempted : null,
      enoughData: profiles.length >= 10 && impressions >= 500 && plays >= 30,
      evaluationUnit: 'profile', conclusion: 'Collect outcomes and compare confidence intervals before choosing a winner',
    };
  });
}

/** Genuine household popularity: each profile contributes at most one vote per title per day. */
export function popularHouseholdKeys(now = Date.now()): string[] {
  return (learningDatabase().prepare(`SELECT content_key,SUM(vote) AS popularity FROM (
    SELECT content_key,profile_id,day,1 AS vote FROM recommendation_events WHERE event='play' AND day>=?
    GROUP BY content_key,profile_id,day) GROUP BY content_key ORDER BY popularity DESC,content_key LIMIT 30`)
    .all(new Date(now - 7 * 86400000).toISOString().slice(0,10)) as Array<{content_key:string}>).map(row => row.content_key);
}
