import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDatabase } from '@/state/database';
import type { BookItem, MediaItem, MusicTrack } from '@/types';
import { contentKey } from '@/lib/recommendation-signals';
import { catalogAllowedForProfile } from '@/recommender/retrieval';
import { checkHostHeadroom } from '@/recommender/host-guard';
import { ensureLlmTables, getTitleVibes, isRemoteLlmUrl, llmConfig, llmGenerateJson } from '@/recommender/llm-critic';

const ready = new WeakSet<ReturnType<typeof stateDatabase>>();
const SEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function ensureAiFeatureTables() {
  const db = stateDatabase();
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_search_cache (
        query_key TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        result_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_series_recaps (
        series_key TEXT NOT NULL,
        up_to_key TEXT NOT NULL,
        model TEXT NOT NULL,
        summary TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (series_key, up_to_key)
      );
      CREATE TABLE IF NOT EXISTS ai_music_vibes (
        album_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        moods_json TEXT NOT NULL,
        energy TEXT NOT NULL,
        activity TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_book_vibes (
        book_id INTEGER PRIMARY KEY,
        model TEXT NOT NULL,
        moods_json TEXT NOT NULL,
        pacing TEXT NOT NULL,
        themes_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_youtube_summaries (
        video_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        one_liner TEXT NOT NULL,
        bullets_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_download_explanations (
        fingerprint TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        explanation TEXT NOT NULL,
        suggestion TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_filename_parses (
        file_key TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        parsed_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_poster_styles (
        artwork_path TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        styles_json TEXT NOT NULL,
        palette TEXT NOT NULL,
        composition TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    ready.add(db);
  }
  return db;
}

// ---------------------------------------------------------------------------
// 1. Natural-Language Search
// ---------------------------------------------------------------------------

export interface ParsedAiSearch {
  isNaturalLanguage: boolean;
  mediaType: 'movie' | 'tv' | 'any';
  genres: string[];
  vibes: string[];
  mood?: string;
  decade?: number;
  maxRuntimeMinutes?: number;
  minRating?: number;
  similarTo?: string;
  keywords: string[];
  interpreted: string;
}

const NL_CUE_REGEX = /\b(under\s+\d+\s*(?:min|mins|minutes|hr|hour|hours)|less\s+than\s+\d+|short\b|quick\b|(?:19)?[5-9]0s|20[0-2]0s|like\b|similar\s+to\b|something\b|movies?\s+about|shows?\s+about|series\s+about|funny|scary|cozy|dark|sad|uplifting|chill|mind[- ]?bending|feel[- ]?good|atmospheric|slow[- ]?burn|gripping|wholesome|weird|surreal|witty|tense|bleak|nostalgic|romantic)\b/i;

export function looksLikeNaturalLanguageQuery(query: string): boolean {
  const q = (query || '').trim();
  if (q.length < 6) return false;
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length >= 4) return true;
  return NL_CUE_REGEX.test(q);
}

function normalizeStringArray(raw: unknown, max = 5, maxLen = 32): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((v): v is string => typeof v === 'string')
      .map(v => v.toLowerCase().trim().replace(/\s+/g, ' ').slice(0, maxLen))
      .filter(Boolean),
  )].slice(0, max);
}

const NL_GENRE_PATTERNS: Array<[string, RegExp]> = [
  ['comedy', /\b(comed(?:y|ies)|funny|hilarious|rom[- ]?com|sitcoms?|parod(?:y|ies)|slapstick|laugh[- ]out[- ]loud)\b/i],
  ['science fiction', /\b(sci[- ]?fi|science fiction|scifi|cyberpunk|space opera|time travel|aliens?|dystopian|post[- ]apocalyptic)\b/i],
  ['horror', /\b(horror|scary|terrifying|slasher|haunted|ghosts?|zombies?|supernatural horror|spooky)\b/i],
  ['thriller', /\b(thrillers?|suspenseful?|gripping|tense|psychological thriller|whodunit|espionage)\b/i],
  ['action', /\b(action|explosive|martial arts|heist|shoot[- ]?em[- ]?up)\b/i],
  ['adventure', /\b(adventure|quest|expedition|treasure hunt)\b/i],
  ['animation', /\b(animat(?:ed|ion)|anime|cartoon|pixar|ghibli)\b/i],
  ['crime', /\b(crime|detective|true crime|noir|gangster|mafia|murder|heist|serial killer)\b/i],
  ['documentary', /\b(documentar(?:y|ies)|docuseries|nature doc|biopic doc)\b/i],
  ['drama', /\b(dramas?|dramatic|melodrama|period piece|courtroom)\b/i],
  ['family', /\b(family|kids|children|wholesome|all[- ]ages)\b/i],
  ['fantasy', /\b(fantasy|magical|wizards?|dragons?|sword and sorcery|mytholog(?:y|ical))\b/i],
  ['history', /\b(historical|history|ww2|wwii|world war|medieval|period drama)\b/i],
  ['music', /\b(musical|music doc|rock|concert|band)\b/i],
  ['mystery', /\b(myster(?:y|ies)|whodunit|conspiracy|unsolved|detective)\b/i],
  ['romance', /\b(romance|romantic|rom[- ]?com|love story)\b/i],
  ['war', /\b(war|wartime|military|ww2|wwii|world war|soldier)\b/i],
  ['western', /\b(westerns?|cowboys?|frontier)\b/i],
];

const NL_MOOD_PATTERNS: Array<[string, RegExp]> = [
  ['cozy', /\b(cozy|cosy|comfort|comforting|gentle|warm|wholesome|heartwarming)\b/i],
  ['uplifting', /\b(uplifting|feel[- ]?good|inspirational|hopeful|heartwarming)\b/i],
  ['witty', /\b(witty|funny|clever|sharp|snarky|hilarious|dry humor|satirical)\b/i],
  ['tense', /\b(tense|gripping|edge[- ]of[- ]your[- ]seat|nail[- ]biting|suspenseful?|paranoi[ad])\b/i],
  ['bleak', /\b(bleak|grim|dark|gritty|depressing|nihilistic|heavy)\b/i],
  ['surreal', /\b(surreal|weird|bizarre|trippy|mind[- ]?bending|dreamlike|abstract)\b/i],
  ['thrilling', /\b(thrilling|adrenaline|action[- ]packed|intense|explosive|fast[- ]paced)\b/i],
  ['emotional', /\b(emotional|sad|tearjerker|moving|poignant|heartbreaking|bittersweet)\b/i],
  ['reflective', /\b(reflective|contemplative|thoughtful|philosophical|quiet|meditative|atmospheric)\b/i],
  ['playful', /\b(playful|silly|goofy|lighthearted|fun|campy|whimsical|cheerful)\b/i],
];

const NL_VIBE_PATTERNS: Array<[string, RegExp]> = [
  ['slow-burn', /\bslow[- ]?burn\b/i],
  ['mind-bending', /\bmind[- ]?bending\b/i],
  ['time travel', /\btime[- ]?travel\b/i],
  ['whodunit', /\bwhodunit\b/i],
  ['atmospheric', /\batmospheric\b/i],
  ['feel-good', /\bfeel[- ]?good\b/i],
  ['cozy', /\b(?:cozy|cosy)\b/i],
  ['noir', /\bnoir\b/i],
  ['heist', /\bheist\b/i],
  ['coming-of-age', /\bcoming[- ]?of[- ]?age\b/i],
  ['dystopian', /\bdystopian\b/i],
  ['cyberpunk', /\bcyberpunk\b/i],
  ['post-apocalyptic', /\bpost[- ]?apocalyptic\b/i],
  ['british', /\bbritish\b/i],
  ['christmas', /\bchristmas\b/i],
  ['holiday', /\bholiday\b/i],
  ['nostalgic', /\bnostalgic\b/i],
  ['gritty', /\bgritty\b/i],
  ['surreal', /\bsurreal\b/i],
  ['survival', /\bsurvival\b/i],
  ['revenge', /\brevenge\b/i],
  ['true crime', /\btrue[- ]?crime\b/i],
  ['cult', /\bcult\b/i],
  ['wholesome', /\bwholesome\b/i],
  ['heartwarming', /\bheartwarming\b/i],
  ['tearjerker', /\btearjerker\b/i],
  ['bittersweet', /\bbittersweet\b/i],
  ['paranoid', /\bparanoi[ad]\b/i],
  ['cerebral', /\bcerebral\b/i],
  ['campy', /\bcampy\b/i],
  ['whimsical', /\bwhimsical\b/i],
];

const NL_WORD_DECADES: Record<string, number> = {
  fifties: 1950, sixties: 1960, seventies: 1970, eighties: 1980, nineties: 1990,
};

const NL_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'about', 'that', 'this', 'from', 'something', 'anything',
  'good', 'best', 'great', 'nice', 'want', 'find', 'show', 'shows', 'movie', 'movies',
  'film', 'films', 'flick', 'flicks', 'series', 'like', 'similar', 'under', 'less',
  'than', 'shorter', 'max', 'min', 'mins', 'minute', 'minutes', 'hour', 'hours', 'hrs',
  'rated', 'rating', 'score', 'imdb', 'above', 'over', 'least', 'highly', 'top',
  'short', 'quick', 'watch', 'stream', 'me', 'some', 'please', 'need', 'looking',
  'into', 'where', 'have', 'has', 'are', 'but', 'not',
]);

export function deterministicParseNaturalLanguageSearch(query: string): ParsedAiSearch | null {
  const clean = (query || '').trim();
  if (clean.length < 4) return null;

  const mediaType: 'movie' | 'tv' | 'any' =
    /\b(shows?|tv|series|sitcoms?|miniseries|docuseries|anime\s+series)\b/i.test(clean)
      ? 'tv'
      : /\b(movies?|films?|flicks?|cinema)\b/i.test(clean)
        ? 'movie'
        : 'any';

  let decade: number | undefined;
  const fullDecade = /\b(19[2-9]0|20[0-2]0)s\b/i.exec(clean);
  if (fullDecade) {
    decade = Number(fullDecade[1]);
  } else {
    const shortOld = /(?:^|[\s'(])'?([5-9]0)s\b/i.exec(clean);
    if (shortOld) decade = 1900 + Number(shortOld[1]);
    else {
      const shortNew = /(?:^|[\s'(])'?(00|10|20)s\b/i.exec(clean);
      if (shortNew) decade = 2000 + Number(shortNew[1]);
      else {
        const wordDec = /\b(fifties|sixties|seventies|eighties|nineties)\b/i.exec(clean);
        if (wordDec) decade = NL_WORD_DECADES[wordDec[1].toLowerCase()];
      }
    }
  }

  let maxRuntimeMinutes: number | undefined;
  const rtMatch = /\b(?:under|less\s+than|shorter\s+than|max)\s*(\d+(?:\.\d+)?)\s*(min|mins|minutes?|hr|hrs|hours?)\b/i.exec(clean)
    || /<=?\s*(\d+(?:\.\d+)?)\s*(min|mins|minutes?|hr|hrs|hours?)\b/i.exec(clean);
  if (rtMatch) {
    const value = Number(rtMatch[1]);
    const isHour = /^hr|^hour/i.test(rtMatch[2]);
    const mins = Math.round(isHour ? value * 60 : value);
    if (Number.isFinite(mins) && mins >= 10 && mins <= 400) maxRuntimeMinutes = mins;
  } else if (/\b(short|quick)\b/i.test(clean)) {
    maxRuntimeMinutes = 100;
  }

  let minRating: number | undefined;
  const ratingMatch = /\b(?:rated|rating|score|imdb)\s*(?:above|over|at\s+least|>=?)?\s*(\d(?:\.\d)?)\+?/i.exec(clean)
    || /(?:^|\s)([6-9](?:\.\d)?)\+(?=\s|$)/i.exec(clean);
  if (ratingMatch) {
    const val = Number(ratingMatch[1]);
    if (Number.isFinite(val) && val >= 1 && val <= 10) minRating = val;
  } else if (/\b(highly\s+rated|top\s+rated|acclaimed|critically\s+acclaimed)\b/i.test(clean)) {
    minRating = 7.5;
  }

  let similarTo: string | undefined;
  const simMatch = /\b(?:similar\s+to|(?:movies?|shows?|series|films?|something)\s+like)\s+([a-z0-9][a-z0-9'’:&\- ]{1,50}?)(?=\s+(?:but|with|from|in|under|less|movies?|shows?|series|rated)\b|$)/i.exec(clean);
  if (simMatch?.[1]) {
    similarTo = simMatch[1].trim().replace(/[.,;!?]+$/, '').slice(0, 80) || undefined;
  }

  const genres: string[] = [];
  for (const [canonical, re] of NL_GENRE_PATTERNS) {
    if (re.test(clean) && !genres.includes(canonical)) genres.push(canonical);
    if (genres.length >= 4) break;
  }

  let mood: string | undefined;
  for (const [canonical, re] of NL_MOOD_PATTERNS) {
    if (re.test(clean)) { mood = canonical; break; }
  }

  const vibes: string[] = [];
  for (const [tag, re] of NL_VIBE_PATTERNS) {
    if (re.test(clean) && !vibes.includes(tag)) vibes.push(tag);
    if (vibes.length >= 5) break;
  }

  if (!genres.length && !vibes.length && !mood && !decade && !maxRuntimeMinutes && !minRating && !similarTo) {
    return null;
  }

  const simWords = new Set((similarTo || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const keywords = [...new Set(
    clean.toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length >= 3 && !NL_STOPWORDS.has(w) && !simWords.has(w) && !/^\d+s?$/.test(w)),
  )].slice(0, 6);

  const parts: string[] = [];
  if (mood) parts.push(mood[0].toUpperCase() + mood.slice(1));
  if (decade) parts.push(`${decade}s`);
  if (genres.length) parts.push(genres.slice(0, 2).join(' & '));
  if (mediaType === 'movie') parts.push('movies');
  else if (mediaType === 'tv') parts.push('shows');
  if (maxRuntimeMinutes) parts.push(`under ${maxRuntimeMinutes}m`);
  if (minRating) parts.push(`rated ${minRating}+`);
  if (similarTo) parts.push(`like ${similarTo}`);

  return {
    isNaturalLanguage: true,
    mediaType,
    genres,
    vibes,
    ...(mood ? { mood } : {}),
    ...(decade ? { decade } : {}),
    ...(maxRuntimeMinutes ? { maxRuntimeMinutes } : {}),
    ...(minRating ? { minRating } : {}),
    ...(similarTo ? { similarTo } : {}),
    keywords,
    interpreted: (parts.join(' ').trim() || clean).slice(0, 140),
  };
}

export async function parseNaturalLanguageSearch(
  query: string,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number },
): Promise<ParsedAiSearch | null> {
  const clean = (query || '').trim();
  if (!looksLikeNaturalLanguageQuery(clean)) return null;
  const now = options?.nowMs ?? Date.now();
  const key = clean.toLowerCase().replace(/\s+/g, ' ');
  const db = ensureAiFeatureTables();
  const cached = db.prepare('SELECT result_json FROM ai_search_cache WHERE query_key = ? AND expires_at > ?').get(key, now) as { result_json: string } | undefined;
  if (cached) {
    try { return JSON.parse(cached.result_json) as ParsedAiSearch; } catch {}
  }

  const cfg = llmConfig();
  if (!cfg.configured) return deterministicParseNaturalLanguageSearch(clean);

  const prompt = `Parse this movie/TV search query into structured filters.
Query: "${clean.slice(0, 240)}"

Return ONLY strict JSON:
{"isNaturalLanguage":true,"mediaType":"movie","genres":["comedy","science fiction"],"vibes":["time travel","witty"],"mood":"witty","decade":1990,"maxRuntimeMinutes":100,"minRating":null,"similarTo":null,"keywords":["aliens"],"interpreted":"Funny 1990s sci-fi movies under 100 minutes"}
Rules:
- Set isNaturalLanguage to false if the query is just a specific movie or show title.
- mediaType must be "movie", "tv", or "any".
- Use null for decade, maxRuntimeMinutes, minRating, mood, or similarTo when not implied.`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: options?.timeoutMs ?? 7000,
    numPredict: 180,
    fastFail: true,
    temperature: 0.1,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok || !res.text) return deterministicParseNaturalLanguageSearch(clean);

  let raw: Record<string, unknown>;
  try { raw = JSON.parse(res.text) as Record<string, unknown>; } catch { return deterministicParseNaturalLanguageSearch(clean); }

  const mediaType = raw.mediaType === 'movie' || raw.mediaType === 'tv' ? raw.mediaType : 'any';
  const decadeNum = Number(raw.decade);
  const decade = Number.isFinite(decadeNum) && decadeNum >= 1920 && decadeNum <= 2030 ? Math.floor(decadeNum / 10) * 10 : undefined;
  const maxRtNum = Number(raw.maxRuntimeMinutes);
  const maxRuntimeMinutes = Number.isFinite(maxRtNum) && maxRtNum >= 10 && maxRtNum <= 400 ? Math.floor(maxRtNum) : undefined;
  const minRatingNum = Number(raw.minRating);
  const minRating = Number.isFinite(minRatingNum) && minRatingNum > 0 && minRatingNum <= 10 ? minRatingNum : undefined;
  const parsed: ParsedAiSearch = {
    isNaturalLanguage: raw.isNaturalLanguage !== false,
    mediaType,
    genres: normalizeStringArray(raw.genres, 4, 28),
    vibes: normalizeStringArray(raw.vibes, 5, 28),
    ...(typeof raw.mood === 'string' && raw.mood.trim() ? { mood: raw.mood.toLowerCase().trim().slice(0, 24) } : {}),
    ...(decade ? { decade } : {}),
    ...(maxRuntimeMinutes ? { maxRuntimeMinutes } : {}),
    ...(minRating ? { minRating } : {}),
    ...(typeof raw.similarTo === 'string' && raw.similarTo.trim() ? { similarTo: raw.similarTo.trim().slice(0, 80) } : {}),
    keywords: normalizeStringArray(raw.keywords, 6, 28),
    interpreted: typeof raw.interpreted === 'string' && raw.interpreted.trim() ? raw.interpreted.trim().slice(0, 140) : clean,
  };

  db.prepare(`
    INSERT INTO ai_search_cache (query_key, model, result_json, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(query_key) DO UPDATE SET
      model = excluded.model,
      result_json = excluded.result_json,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `).run(key, cfg.model, JSON.stringify(parsed), now + SEARCH_CACHE_TTL_MS, now);

  return parsed;
}

export function searchCatalogByAiIntent(
  parsed: ParsedAiSearch,
  options: { isKids?: boolean; profileId?: string; limit?: number } = {},
): MediaItem[] {
  const db = ensureLlmTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_catalog'").get()) {
    return [];
  }
  const limit = Math.max(1, Math.min(50, options.limit ?? 24));
  const rows = db.prepare(`
    SELECT c.content_key, c.tmdb_id, c.media_type, c.title, c.year, c.genres_json, c.overview,
           c.community_rating, c.runtime_minutes, c.poster_url, c.backdrop_url, c.is_local,
           v.vibes_json, v.pacing, v.mood, v.kids_warning
    FROM recommender_catalog c
    LEFT JOIN recommender_llm_vibes v ON v.content_key = c.content_key
    LIMIT 4000
  `).all() as Array<{
    content_key: string; tmdb_id: number; media_type: string; title: string; year: number | null;
    genres_json: string; overview: string; community_rating: number | null; runtime_minutes: number | null;
    poster_url: string | null; backdrop_url: string | null; is_local: number;
    vibes_json: string | null; pacing: string | null; mood: string | null; kids_warning: number | null;
  }>;

  const scored: Array<{ item: MediaItem; score: number }> = [];
  for (const r of rows) {
    if (options.isKids) {
      if (r.kids_warning === 1) continue;
      if (!catalogAllowedForProfile(r.content_key, options.profileId)) continue;
    }
    if (parsed.mediaType !== 'any' && r.media_type !== parsed.mediaType) continue;
    if (parsed.decade && (!r.year || r.year < parsed.decade || r.year >= parsed.decade + 10)) continue;
    if (parsed.maxRuntimeMinutes && r.runtime_minutes && r.runtime_minutes > parsed.maxRuntimeMinutes) continue;
    if (parsed.minRating && r.community_rating && r.community_rating < parsed.minRating) continue;

    let genres: string[] = [];
    let vibes: string[] = [];
    try { genres = JSON.parse(r.genres_json || '[]') as string[]; } catch {}
    try { if (r.vibes_json) vibes = JSON.parse(r.vibes_json) as string[]; } catch {}
    const genreLower = genres.map(g => g.toLowerCase());
    const haystack = `${r.title} ${r.overview} ${genres.join(' ')} ${vibes.join(' ')} ${r.mood || ''} ${r.pacing || ''}`.toLowerCase();

    let score = 0;
    for (const g of parsed.genres) {
      if (genreLower.some(gl => gl.includes(g) || g.includes(gl))) score += 3;
    }
    for (const v of parsed.vibes) {
      if (vibes.some(tv => tv.includes(v) || v.includes(tv))) score += 3.5;
      else if (haystack.includes(v)) score += 1.5;
    }
    if (parsed.mood && r.mood && r.mood.toLowerCase() === parsed.mood) score += 2.5;
    for (const kw of parsed.keywords) {
      if (haystack.includes(kw)) score += 1.2;
    }
    if (score <= 0) continue;
    if (r.community_rating) score += Math.min(1.5, Math.max(0, (r.community_rating - 5.5) * 0.35));
    if (r.is_local) score += 0.5;

    scored.push({
      score,
      item: {
        id: `tmdb-${r.media_type === 'tv' ? 'tv' : 'movie'}-${r.tmdb_id}`,
        tmdbId: r.tmdb_id,
        type: r.media_type === 'tv' ? 'Series' : 'Movie',
        title: r.title,
        year: r.year ?? undefined,
        genres,
        overview: r.overview || '',
        communityRating: r.community_rating ?? undefined,
        durationMinutes: r.runtime_minutes ?? undefined,
        posterUrl: r.poster_url || '',
        backdropUrl: r.backdrop_url || '',
        source: r.is_local ? 'native' : 'tmdb',
        status: r.is_local ? 'available' : 'not_requested',
        ...(vibes.length ? { vibes } : {}),
        ...(r.pacing ? { pacing: r.pacing } : {}),
        ...(r.mood ? { mood: r.mood } : {}),
      },
    });
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map(s => s.item);
}

// ---------------------------------------------------------------------------
// 2. Spoiler-Safe "Previously On..." Series Recaps
// ---------------------------------------------------------------------------

export interface SeriesWatermark {
  upToKey: string;
  upToLabel: string;
  watchedEpisodes: Array<{ seasonNumber: number; episodeNumber: number; name: string; overview: string }>;
}

export function getWatchedEpisodesWatermark(item: MediaItem): SeriesWatermark | null {
  if (item.type !== 'Series' || !item.seasons?.length) return null;
  const watched: SeriesWatermark['watchedEpisodes'] = [];
  for (const season of item.seasons) {
    for (const ep of season.episodes || []) {
      if (ep.played === true) {
        watched.push({
          seasonNumber: ep.seasonNumber || season.seasonNumber,
          episodeNumber: ep.episodeNumber,
          name: ep.name || `Episode ${ep.episodeNumber}`,
          overview: String(ep.overview || '').replace(/\s+/g, ' ').trim().slice(0, 320),
        });
      }
    }
  }
  if (!watched.length) return null;
  watched.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  const last = watched[watched.length - 1];
  const upToKey = `S${last.seasonNumber}E${last.episodeNumber}`;
  return {
    upToKey,
    upToLabel: `Through ${upToKey}`,
    watchedEpisodes: watched,
  };
}

export function getCachedSeriesRecap(seriesKey: string, upToKey: string): string | null {
  const db = ensureAiFeatureTables();
  const row = db.prepare('SELECT summary FROM ai_series_recaps WHERE series_key = ? AND up_to_key = ?').get(seriesKey, upToKey) as { summary: string } | undefined;
  return row?.summary || null;
}

function trimEpisodeSentences(overview: string, maxLen = 220): string {
  const clean = overview.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  let out = sentences.slice(0, 2).join(' ').trim();
  if (out.length > maxLen) out = out.slice(0, maxLen - 1).trimEnd() + '…';
  return out;
}

export function deterministicSpoilerSafeSeriesRecap(
  item: MediaItem,
  watermark: SeriesWatermark,
): { upToLabel: string; summary: string } | null {
  // Strictly read ONLY watchedEpisodes (never unwatched future episodes).
  const withOverview = watermark.watchedEpisodes.filter(ep => ep.overview && ep.overview.trim().length > 0);
  if (!withOverview.length) return null;
  const recent = withOverview.slice(-2);
  let summary: string;
  if (recent.length === 1) {
    const ep = recent[0];
    summary = `Last watched S${ep.seasonNumber}E${ep.episodeNumber} "${ep.name}": ${trimEpisodeSentences(ep.overview)}`;
  } else {
    const [a, b] = recent;
    summary = `Previously on ${item.title}: in S${a.seasonNumber}E${a.episodeNumber} "${a.name}", ${trimEpisodeSentences(a.overview)} Then in S${b.seasonNumber}E${b.episodeNumber} "${b.name}", ${trimEpisodeSentences(b.overview)}`;
  }
  if (summary.length > 520) summary = summary.slice(0, 519).trimEnd() + '…';
  return { upToLabel: watermark.upToLabel, summary };
}

export async function generateSpoilerSafeSeriesRecap(
  item: MediaItem,
  watermark: SeriesWatermark,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number },
): Promise<{ upToLabel: string; summary: string } | null> {
  const seriesKey = contentKey(item);
  const cached = getCachedSeriesRecap(seriesKey, watermark.upToKey);
  if (cached) return { upToLabel: watermark.upToLabel, summary: cached };

  const cfg = llmConfig();
  if (!cfg.configured) return deterministicSpoilerSafeSeriesRecap(item, watermark);

  // Strictly include ONLY watched episodes (never unwatched future episodes).
  const slice = watermark.watchedEpisodes.slice(-12);
  const lines = slice.map(ep => `S${ep.seasonNumber}E${ep.episodeNumber} "${ep.name}": ${ep.overview || 'No summary.'}`).join('\n');
  const prompt = `Write a concise 2-3 sentence "Previously on ${item.title}..." recap using ONLY the watched episodes listed below (${watermark.upToLabel}).
NEVER invent or hint at any future events beyond ${watermark.upToKey}.

Watched episodes:
${lines}

Return ONLY strict JSON:
{"summary":"2-3 sentence spoiler-free recap"}`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: options?.timeoutMs ?? 4500,
    numPredict: 160,
    fastFail: true,
    temperature: 0.2,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: options?.nowMs,
  });
  if (!res.ok || !res.text) return deterministicSpoilerSafeSeriesRecap(item, watermark);
  let parsed: { summary?: unknown };
  try { parsed = JSON.parse(res.text) as { summary?: unknown }; } catch { return deterministicSpoilerSafeSeriesRecap(item, watermark); }
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 600) : '';
  if (!summary) return deterministicSpoilerSafeSeriesRecap(item, watermark);

  const db = ensureAiFeatureTables();
  db.prepare(`
    INSERT INTO ai_series_recaps (series_key, up_to_key, model, summary, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(series_key, up_to_key) DO UPDATE SET
      model = excluded.model, summary = excluded.summary, updated_at = excluded.updated_at
  `).run(seriesKey, watermark.upToKey, cfg.model, summary, options?.nowMs ?? Date.now());

  return { upToLabel: watermark.upToLabel, summary };
}

// ---------------------------------------------------------------------------
// 3. Music Mood Tagging & AI Mood Playlists
// ---------------------------------------------------------------------------

export interface MusicVibeEntry {
  moods: string[];
  energy: string;
  activity: string;
}

export function getMusicAlbumVibes(albumIds: string[]): Map<string, MusicVibeEntry> {
  const out = new Map<string, MusicVibeEntry>();
  const unique = [...new Set(albumIds.filter(Boolean))];
  if (!unique.length) return out;
  const db = ensureAiFeatureTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT album_id, moods_json, energy, activity FROM ai_music_vibes WHERE album_id IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{ album_id: string; moods_json: string; energy: string; activity: string }>;
    for (const r of rows) {
      let moods: string[] = [];
      try { moods = JSON.parse(r.moods_json) as string[]; } catch {}
      out.set(r.album_id, { moods, energy: r.energy, activity: r.activity });
    }
  }
  return out;
}

export function listAvailableMusicMoods(): string[] {
  const db = ensureAiFeatureTables();
  const rows = db.prepare('SELECT moods_json FROM ai_music_vibes LIMIT 500').all() as Array<{ moods_json: string }>;
  const counts = new Map<string, number>();
  for (const r of rows) {
    let moods: string[] = [];
    try { moods = JSON.parse(r.moods_json) as string[]; } catch {}
    for (const m of moods) {
      const clean = m.toLowerCase().trim();
      if (clean) counts.set(clean, (counts.get(clean) || 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([m]) => m);
}

export async function warmMusicVibesStep(
  limit = 3,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ tagged: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { tagged: 0, pausedReason: 'LLM not configured' };
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_albums'").get()) {
    return { tagged: 0, pausedReason: null };
  }
  const hasTracks = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_tracks'").get());
  const albums = db.prepare(`
    SELECT a.id, a.title, a.artist, a.year
    FROM music_albums a
    LEFT JOIN ai_music_vibes v ON v.album_id = a.id
    WHERE v.album_id IS NULL AND a.in_library = 1
    ORDER BY a.updated_at DESC
    LIMIT ?
  `).all(Math.max(1, limit)) as Array<{ id: string; title: string; artist: string; year: number | null }>;

  if (!albums.length) return { tagged: 0, pausedReason: null };

  const upsert = db.prepare(`
    INSERT INTO ai_music_vibes (album_id, model, moods_json, energy, activity, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(album_id) DO UPDATE SET
      model = excluded.model, moods_json = excluded.moods_json, energy = excluded.energy, activity = excluded.activity, updated_at = excluded.updated_at
  `);

  let tagged = 0;
  for (const alb of albums) {
    const sampleTracks = hasTracks
      ? (db.prepare('SELECT title FROM music_tracks WHERE album_id = ? LIMIT 8').all(alb.id) as Array<{ title: string }>).map(t => t.title)
      : [];
    const prompt = `Tag this music album with listener mood descriptors:
Album: "${alb.title}" by ${alb.artist}${alb.year ? ` (${alb.year})` : ''}
Sample tracks: ${sampleTracks.join(', ') || 'Unknown'}

Return ONLY strict JSON:
{"moods":["chill","late-night","melancholy"],"energy":"low","activity":"relax"}
Allowed energy: low, medium, high.
Allowed activity: workout, focus, late-night, driving, relax, party.
Give 3-4 short lowercase moods.`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 30_000,
      numPredict: 100,
      temperature: 0.15,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: options?.nowMs,
    });
    if (!res.ok) return { tagged, pausedReason: res.pausedReason };
    if (!res.text) continue;
    let parsed: { moods?: unknown; energy?: unknown; activity?: unknown };
    try { parsed = JSON.parse(res.text) as typeof parsed; } catch { continue; }
    const moods = normalizeStringArray(parsed.moods, 4, 20);
    const energy = ['low', 'medium', 'high'].includes(String(parsed.energy).toLowerCase()) ? String(parsed.energy).toLowerCase() : 'medium';
    const activity = ['workout', 'focus', 'late-night', 'driving', 'relax', 'party'].includes(String(parsed.activity).toLowerCase()) ? String(parsed.activity).toLowerCase() : 'relax';
    upsert.run(alb.id, cfg.model, JSON.stringify(moods), energy, activity, options?.nowMs ?? Date.now());
    tagged++;
  }
  return { tagged, pausedReason: null };
}

export async function selectTracksForMoodPrompt(
  profileId: string,
  moodPrompt: string,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; limit?: number },
): Promise<MusicTrack[]> {
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_albums'").get() ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_tracks'").get()) {
    return [];
  }
  const limit = Math.max(1, Math.min(40, options?.limit ?? 20));
  const albums = db.prepare(`
    SELECT m.id, m.title, m.artist, v.moods_json, v.energy, v.activity
    FROM profile_music_albums p
    JOIN music_albums m ON m.id = p.album_id
    LEFT JOIN ai_music_vibes v ON v.album_id = m.id
    WHERE p.profile_id = ? AND m.in_library = 1
    LIMIT 150
  `).all(profileId) as Array<{ id: string; title: string; artist: string; moods_json: string | null; energy: string | null; activity: string | null }>;

  if (!albums.length) return [];

  let chosenAlbumIds: string[] = [];
  const cfg = llmConfig();
  if (cfg.configured) {
    const compact = albums.slice(0, 60).map(a => {
      let moods: string[] = [];
      try { if (a.moods_json) moods = JSON.parse(a.moods_json) as string[]; } catch {}
      return { id: a.id, title: a.title, artist: a.artist, moods, energy: a.energy || undefined, activity: a.activity || undefined };
    });
    const prompt = `Pick up to 6 album IDs from this library that best fit the playlist mood: "${moodPrompt.slice(0, 160)}".
Library: ${JSON.stringify(compact)}
Return ONLY strict JSON: {"albumIds":["id1","id2"]}`;
    const res = await llmGenerateJson(prompt, {
      timeoutMs: 4000,
      numPredict: 160,
      fastFail: true,
      temperature: 0.2,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: options?.nowMs,
    });
    if (res.ok && res.text) {
      try {
        const parsed = JSON.parse(res.text) as { albumIds?: unknown };
        const allowed = new Set(albums.map(a => a.id));
        if (Array.isArray(parsed.albumIds)) {
          chosenAlbumIds = parsed.albumIds.filter((id): id is string => typeof id === 'string' && allowed.has(id)).slice(0, 6);
        }
      } catch {}
    }
  }

  // Deterministic keyword fallback when LLM is offline or returned nothing.
  if (!chosenAlbumIds.length) {
    const tokens = moodPrompt.toLowerCase().split(/[^a-z0-9-]+/).filter(t => t.length >= 3);
    const ranked = albums.map(a => {
      let hay = `${a.title} ${a.artist} ${a.energy || ''} ${a.activity || ''}`.toLowerCase();
      if (a.moods_json) hay += ' ' + a.moods_json.toLowerCase();
      const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
      return { id: a.id, score };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score);
    chosenAlbumIds = ranked.slice(0, 6).map(r => r.id);
  }
  if (!chosenAlbumIds.length) return [];

  const tracks = db.prepare(`
    SELECT * FROM music_tracks
    WHERE album_id IN (${chosenAlbumIds.map(() => '?').join(',')})
    ORDER BY disc_number ASC, track_number ASC
    LIMIT ?
  `).all(...chosenAlbumIds, limit * 2) as Array<{
    id: string; album_id: string; title: string; artist: string; album: string;
    track_number: number; disc_number: number; duration_seconds: number;
  }>;

  // Spread across selected albums evenly.
  const byAlbum = new Map<string, typeof tracks>();
  for (const t of tracks) {
    const list = byAlbum.get(t.album_id) || [];
    list.push(t);
    byAlbum.set(t.album_id, list);
  }
  const picked: MusicTrack[] = [];
  let round = 0;
  while (picked.length < limit) {
    let addedAny = false;
    for (const albumId of chosenAlbumIds) {
      const list = byAlbum.get(albumId);
      if (list && list[round]) {
        const t = list[round];
        picked.push({
          id: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          trackNumber: t.track_number,
          discNumber: t.disc_number,
          durationSeconds: t.duration_seconds || undefined,
          streamUrl: `/api/v1/music/stream?trackId=${encodeURIComponent(t.id)}`,
          coverUrl: `/api/v1/music/artwork?albumId=${encodeURIComponent(t.album_id)}`,
        });
        addedAny = true;
        if (picked.length >= limit) break;
      }
    }
    if (!addedAny) break;
    round++;
  }
  return picked;
}

// ---------------------------------------------------------------------------
// 4. Book Reading-Mood Matching
// ---------------------------------------------------------------------------

export interface BookVibeEntry {
  moods: string[];
  pacing: string;
  themes: string[];
}

export function getBookVibes(bookIds: number[]): Map<number, BookVibeEntry> {
  const out = new Map<number, BookVibeEntry>();
  const unique = [...new Set(bookIds.filter(n => Number.isFinite(n) && n > 0))];
  if (!unique.length) return out;
  const db = ensureAiFeatureTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT book_id, moods_json, pacing, themes_json FROM ai_book_vibes WHERE book_id IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{ book_id: number; moods_json: string; pacing: string; themes_json: string }>;
    for (const r of rows) {
      let moods: string[] = [];
      let themes: string[] = [];
      try { moods = JSON.parse(r.moods_json) as string[]; } catch {}
      try { themes = JSON.parse(r.themes_json) as string[]; } catch {}
      out.set(r.book_id, { moods, pacing: r.pacing, themes });
    }
  }
  return out;
}

export async function warmBookVibesStep(
  limit = 3,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ tagged: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { tagged: 0, pausedReason: 'LLM not configured' };
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='books_catalog'").get()) {
    return { tagged: 0, pausedReason: null };
  }
  const books = db.prepare(`
    SELECT b.book_id, b.title, b.author
    FROM books_catalog b
    LEFT JOIN ai_book_vibes v ON v.book_id = b.book_id
    WHERE v.book_id IS NULL
    ORDER BY b.updated_at DESC
    LIMIT ?
  `).all(Math.max(1, limit)) as Array<{ book_id: number; title: string; author: string }>;
  if (!books.length) return { tagged: 0, pausedReason: null };

  const upsert = db.prepare(`
    INSERT INTO ai_book_vibes (book_id, model, moods_json, pacing, themes_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(book_id) DO UPDATE SET
      model = excluded.model, moods_json = excluded.moods_json, pacing = excluded.pacing, themes_json = excluded.themes_json, updated_at = excluded.updated_at
  `);

  let tagged = 0;
  for (const b of books) {
    const prompt = `Tag this book with reading mood and themes:
Title: "${b.title}" by ${b.author}

Return ONLY strict JSON:
{"moods":["tense","reflective","cozy"],"pacing":"slow-burn","themes":["space exploration","survival"]}
Allowed pacing: slow-burn, measured, brisk, relentless.
Give 3 short lowercase moods and 2-4 themes.`;

    const res = await llmGenerateJson(prompt, {
      timeoutMs: 30_000,
      numPredict: 110,
      temperature: 0.15,
      fetchFn: options?.fetchFn,
      telemetryFile: options?.telemetryFile,
      nowMs: options?.nowMs,
    });
    if (!res.ok) return { tagged, pausedReason: res.pausedReason };
    if (!res.text) continue;
    let parsed: { moods?: unknown; pacing?: unknown; themes?: unknown };
    try { parsed = JSON.parse(res.text) as typeof parsed; } catch { continue; }
    const moods = normalizeStringArray(parsed.moods, 4, 20);
    const themes = normalizeStringArray(parsed.themes, 4, 28);
    const pacing = ['slow-burn', 'measured', 'brisk', 'relentless'].includes(String(parsed.pacing).toLowerCase()) ? String(parsed.pacing).toLowerCase() : 'measured';
    upsert.run(b.book_id, cfg.model, JSON.stringify(moods), pacing, JSON.stringify(themes), options?.nowMs ?? Date.now());
    tagged++;
  }
  return { tagged, pausedReason: null };
}

export function matchBooksToProfileWatchMood(books: BookItem[], profileId?: string): BookItem[] {
  if (!books.length) return [];
  try {
    const db = ensureLlmTables();
    const recentKeys: string[] = [];
    if (profileId && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_watch_history'").get() &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_media_items'").get()) {
      const rows = db.prepare(`
        SELECT m.type, m.tmdb_id FROM native_watch_history h
        JOIN native_media_items m ON m.id = COALESCE(h.series_id, h.item_id)
        WHERE h.profile_id = ? AND m.tmdb_id IS NOT NULL
        ORDER BY h.last_played_at DESC LIMIT 25
      `).all(profileId) as Array<{ type: string; tmdb_id: number }>;
      for (const r of rows) {
        recentKeys.push(`${r.type === 'Series' || r.type === 'Episode' ? 'Series' : 'Movie'}:${r.tmdb_id}`);
      }
    }
    const vibes = getTitleVibes(recentKeys);
    if (!vibes.size) return [];

    const moodCounts = new Map<string, number>();
    const vibeCounts = new Map<string, number>();
    const pacingCounts = new Map<string, number>();
    for (const v of vibes.values()) {
      if (v.mood) moodCounts.set(v.mood.toLowerCase(), (moodCounts.get(v.mood.toLowerCase()) || 0) + 1);
      if (v.pacing) pacingCounts.set(v.pacing.toLowerCase(), (pacingCounts.get(v.pacing.toLowerCase()) || 0) + 1);
      for (const tag of v.vibes) vibeCounts.set(tag.toLowerCase(), (vibeCounts.get(tag.toLowerCase()) || 0) + 1);
    }

    const numericIds = books.map(b => Number(b.id)).filter(n => Number.isFinite(n) && n > 0);
    const bookVibes = getBookVibes(numericIds);

    const scored: Array<{ book: BookItem; score: number; reason: string }> = [];
    for (const book of books) {
      const bv = bookVibes.get(Number(book.id));
      const matched: string[] = [];
      let score = 0;
      if (bv) {
        for (const m of bv.moods) {
          if (moodCounts.has(m) || vibeCounts.has(m)) { score += 2.5; matched.push(m); }
        }
        if (bv.pacing && pacingCounts.has(bv.pacing)) { score += 1.5; matched.push(bv.pacing); }
        for (const th of bv.themes) {
          if (vibeCounts.has(th)) { score += 1.8; matched.push(th); }
        }
      }
      // Fallback: overview text overlap with dominant watch moods/vibes
      if (score === 0 && book.overview) {
        const lower = book.overview.toLowerCase();
        for (const [tag] of [...vibeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
          if (tag.length >= 4 && lower.includes(tag)) { score += 1; matched.push(tag); }
        }
        for (const [mood] of [...moodCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
          if (mood.length >= 4 && lower.includes(mood)) { score += 1; matched.push(mood); }
        }
      }
      if (score <= 0) continue;
      const uniq = [...new Set(matched)].slice(0, 2);
      scored.push({
        book: { ...book, moodMatchReason: `Matches your recent ${uniq.join(' & ')} watch mood` },
        score,
        reason: uniq.join(' & '),
      });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, 6).map(s => s.book);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 5. YouTube Archive TL;DR Summaries
// ---------------------------------------------------------------------------

export interface YouTubeSummaryEntry {
  oneLiner: string;
  bullets: string[];
}

export function getCachedYouTubeSummaries(videoIds: string[]): Map<string, YouTubeSummaryEntry> {
  const out = new Map<string, YouTubeSummaryEntry>();
  const unique = [...new Set(videoIds.filter(Boolean))];
  if (!unique.length) return out;
  const db = ensureAiFeatureTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT video_id, one_liner, bullets_json FROM ai_youtube_summaries WHERE video_id IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{ video_id: string; one_liner: string; bullets_json: string }>;
    for (const r of rows) {
      let bullets: string[] = [];
      try { bullets = JSON.parse(r.bullets_json) as string[]; } catch {}
      out.set(r.video_id, { oneLiner: r.one_liner, bullets });
    }
  }
  return out;
}

function readAdjacentYouTubeContext(filePath?: string, allowedRoot?: string): string {
  if (!filePath || !allowedRoot) return '';
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const realFile = fs.realpathSync(filePath);
    const rel = path.relative(realRoot, realFile);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return '';
    const dir = path.dirname(realFile);
    const base = path.basename(realFile, path.extname(realFile));
    const parts: string[] = [];

    const infoPath = path.join(dir, `${base}.info.json`);
    if (fs.existsSync(infoPath)) {
      const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8')) as { description?: string };
      if (parsed.description) parts.push(parsed.description.slice(0, 1200));
    }

    for (const ext of ['.en.vtt', '.vtt', '.en.srt', '.srt']) {
      const subPath = path.join(dir, `${base}${ext}`);
      if (fs.existsSync(subPath)) {
        const cleaned = fs.readFileSync(subPath, 'utf8')
          .replace(/WEBVTT[\s\S]*?\n\n/, '')
          .replace(/\d{2}:\d{2}:\d{2}[.,]\d+\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d+.*/g, '')
          .replace(/<[^>]+>/g, '')
          .replace(/^\d+\s*$/gm, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 1800);
        if (cleaned) parts.push(cleaned);
        break;
      }
    }
    return parts.join('\n').slice(0, 2500);
  } catch {
    return '';
  }
}

const YT_PROMO_LINE_RE = /\b(subscribe|patreon|sponsor(?:ed)?|merch|follow me|instagram|twitter|discord|tiktok|use code|link in)\b/i;

export function deterministicYouTubeSummary(
  input: { title: string; description?: string; filePath?: string; storageRoot?: string },
): YouTubeSummaryEntry | null {
  const sidecar = readAdjacentYouTubeContext(input.filePath, input.storageRoot);
  const raw = [input.description || '', sidecar].filter(Boolean).join('\n');
  if (!raw.trim()) return null;

  const cleanedLines = raw
    .split(/\r?\n/)
    .map(line =>
      line
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '')
        .replace(/#[a-z0-9_]+/gi, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(line => line.length >= 20 && !YT_PROMO_LINE_RE.test(line));

  const seen = new Set<string>();
  const sentences: string[] = [];
  for (const line of cleanedLines) {
    for (const part of line.split(/(?<=[.!?])\s+/)) {
      const s = part.trim();
      if (s.length < 20 || YT_PROMO_LINE_RE.test(s)) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      sentences.push(s);
    }
  }
  if (!sentences.length) return null;

  const oneLiner = sentences[0].slice(0, 200);
  const bullets = sentences.slice(1, 4).map(s => s.slice(0, 180));
  return { oneLiner, bullets };
}

export async function summarizeYouTubeVideo(
  input: { videoId: string; title: string; channelName?: string; description?: string; filePath?: string; storageRoot?: string },
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number; allowFallback?: boolean },
): Promise<YouTubeSummaryEntry | null> {
  const existing = getCachedYouTubeSummaries([input.videoId]).get(input.videoId);
  if (existing) return existing;

  const fallback = () => (options?.allowFallback ? deterministicYouTubeSummary(input) : null);
  const cfg = llmConfig();
  if (!cfg.configured) return fallback();

  const sidecar = readAdjacentYouTubeContext(input.filePath, input.storageRoot);
  const context = [input.description || '', sidecar].filter(Boolean).join('\n').slice(0, 2500);
  const prompt = `Summarize this YouTube video in a crisp TL;DR.
Title: ${input.title}
Channel: ${input.channelName || 'Unknown'}
Context: ${context || 'No transcript or description available; infer only from title and channel cautiously.'}

Return ONLY strict JSON:
{"oneLiner":"One concise sentence summary","bullets":["Takeaway 1","Takeaway 2","Takeaway 3"]}`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: options?.timeoutMs ?? 6000,
    numPredict: 200,
    fastFail: true,
    temperature: 0.2,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: options?.nowMs,
  });
  if (!res.ok || !res.text) return fallback();
  let parsed: { oneLiner?: unknown; bullets?: unknown };
  try { parsed = JSON.parse(res.text) as typeof parsed; } catch { return fallback(); }
  const oneLiner = typeof parsed.oneLiner === 'string' ? parsed.oneLiner.trim().slice(0, 200) : '';
  const bullets = Array.isArray(parsed.bullets)
    ? parsed.bullets.filter((b): b is string => typeof b === 'string').map(b => b.trim().slice(0, 180)).filter(Boolean).slice(0, 3)
    : [];
  if (!oneLiner && !bullets.length) return fallback();

  const db = ensureAiFeatureTables();
  db.prepare(`
    INSERT INTO ai_youtube_summaries (video_id, model, one_liner, bullets_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET
      model = excluded.model, one_liner = excluded.one_liner, bullets_json = excluded.bullets_json, updated_at = excluded.updated_at
  `).run(input.videoId, cfg.model, oneLiner, JSON.stringify(bullets), options?.nowMs ?? Date.now());

  return { oneLiner, bullets };
}

export async function warmYouTubeSummariesStep(
  limit = 2,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ summarized: number; pausedReason: string | null }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { summarized: 0, pausedReason: 'LLM not configured' };
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='youtube_downloads'").get()) {
    return { summarized: 0, pausedReason: null };
  }
  const rows = db.prepare(`
    SELECT d.video_id, d.title, d.channel_title, d.file_path
    FROM youtube_downloads d
    LEFT JOIN ai_youtube_summaries s ON s.video_id = d.video_id
    WHERE d.status = 'completed' AND s.video_id IS NULL
    ORDER BY d.completed_at DESC
    LIMIT ?
  `).all(Math.max(1, limit)) as Array<{ video_id: string; title: string; channel_title: string | null; file_path: string | null }>;
  let summarized = 0;
  for (const r of rows) {
    const out = await summarizeYouTubeVideo({
      videoId: r.video_id,
      title: r.title,
      channelName: r.channel_title || undefined,
      filePath: r.file_path || undefined,
    }, options);
    if (!out) return { summarized, pausedReason: isRemoteLlmUrl(cfg.url) ? 'Remote LLM unavailable' : 'LLM paused' };
    summarized++;
  }
  return { summarized, pausedReason: null };
}

// ---------------------------------------------------------------------------
// 6. Plain-English Download & Failure Explanations
// ---------------------------------------------------------------------------

export interface DownloadProblemInput {
  source: string;
  title: string;
  state: string;
  error?: string;
  seeds?: number;
  leechers?: number;
}

export interface DownloadExplanation {
  explanation: string;
  suggestion: string;
}

export function downloadProblemFingerprint(input: DownloadProblemInput): string {
  const key = [
    input.source.toLowerCase(),
    input.state.toLowerCase(),
    String(input.seeds ?? ''),
    (input.error || '').toLowerCase().slice(0, 160),
  ].join('|');
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function deterministicDownloadExplanation(input: DownloadProblemInput): DownloadExplanation {
  const s = (input.state || '').toLowerCase();
  const err = (input.error || '').toLowerCase();
  const src = (input.source || '').toLowerCase();

  if (s === 'missingfiles') {
    return {
      explanation: 'qBittorrent cannot find the downloaded files on disk.',
      suggestion: 'Run a Force Recheck or verify the storage mount path did not move.',
    };
  }
  if (s === 'metadl') {
    return {
      explanation: 'Still waiting to fetch the torrent file list (metadata) from peers.',
      suggestion: input.seeds === 0 ? 'No seeders are currently online; try a healthier release or wait.' : 'Give it a minute to connect to peers.',
    };
  }
  if (s === 'stalleddl') {
    return {
      explanation: input.seeds === 0
        ? 'No active seeders are sharing the complete file right now.'
        : 'Download is connected but peers are not uploading pieces right now.',
      suggestion: 'Wait for peers to come back online, or replace with a release that has more seeds.',
    };
  }
  if (src === 'slskd' || (src === 'music' && (err.includes('peer') || err.includes('queue') || err.includes('soulseek')))) {
    if (err.includes('reject') || err.includes('denied')) {
      return {
        explanation: 'The Soulseek peer rejected the download request (often due to share rules).',
        suggestion: 'Retry so HomeStream selects a different peer.',
      };
    }
    if (err.includes('offline') || err.includes('timeout')) {
      return {
        explanation: 'The Soulseek peer went offline or stopped responding.',
        suggestion: 'Remove and re-request to search active peers.',
      };
    }
    return {
      explanation: 'Music transfer ran into a Soulseek peer issue.',
      suggestion: 'Retry the request or check slskd connectivity in Integrations.',
    };
  }
  if (src === 'youtube') {
    if (err.includes('cookie') || err.includes('sign in') || err.includes('bot') || err.includes('age')) {
      return {
        explanation: 'YouTube blocked the download because it requires signed-in cookies or age verification.',
        suggestion: 'Refresh your YouTube cookies under YouTube → Connect Account.',
      };
    }
    if (err.includes('403') || err.includes('forbidden')) {
      return {
        explanation: 'YouTube rejected the temporary media stream URL (HTTP 403).',
        suggestion: 'Retry the download to fetch a fresh link or update yt-dlp.',
      };
    }
  }
  if (src === 'books') {
    return {
      explanation: input.error ? `Bookshelf reported an issue: ${input.error.slice(0, 120)}` : 'Bookshelf could not complete this book request.',
      suggestion: 'Check Bookshelf queue warnings or try another edition.',
    };
  }
  if (err.includes('space') || err.includes('enospc')) {
    return {
      explanation: 'The destination drive ran out of free disk space.',
      suggestion: 'Free up disk space or clear old downloads, then resume.',
    };
  }
  return {
    explanation: input.error
      ? `Download failed or stalled: ${input.error.slice(0, 140)}`
      : `Download is currently stuck in "${input.state}".`,
    suggestion: 'Check connectivity, disk space, or retry with an alternative source.',
  };
}

export function getCachedDownloadExplanation(input: DownloadProblemInput, nowMs = Date.now()): DownloadExplanation | null {
  const fp = downloadProblemFingerprint(input);
  const db = ensureAiFeatureTables();
  const row = db.prepare('SELECT explanation, suggestion, updated_at FROM ai_download_explanations WHERE fingerprint = ?').get(fp) as { explanation: string; suggestion: string; updated_at: number } | undefined;
  if (!row || nowMs - row.updated_at > DOWNLOAD_CACHE_TTL_MS) return null;
  return { explanation: row.explanation, suggestion: row.suggestion };
}

export async function explainDownloadProblem(
  input: DownloadProblemInput,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number },
): Promise<DownloadExplanation> {
  const now = options?.nowMs ?? Date.now();
  const cached = getCachedDownloadExplanation(input, now);
  if (cached) return cached;

  const fallback = deterministicDownloadExplanation(input);
  const cfg = llmConfig();
  if (!cfg.configured) return fallback;

  const prompt = `Explain this home media download problem in plain, friendly English for a non-technical user.
Source: ${input.source}
Title: ${input.title.slice(0, 140)}
State: ${input.state}
Seeds: ${input.seeds ?? 'unknown'}, Peers: ${input.leechers ?? 'unknown'}
Error: ${(input.error || 'none').slice(0, 240)}

Return ONLY strict JSON:
{"explanation":"One clear sentence explaining why it is stuck or failed","suggestion":"One short actionable next step"}`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: options?.timeoutMs ?? 4500,
    numPredict: 120,
    fastFail: true,
    temperature: 0.15,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: now,
  });
  if (!res.ok || !res.text) return fallback;

  let parsed: { explanation?: unknown; suggestion?: unknown };
  try { parsed = JSON.parse(res.text) as typeof parsed; } catch { return fallback; }
  const explanation = typeof parsed.explanation === 'string' && parsed.explanation.trim() ? parsed.explanation.trim().slice(0, 220) : fallback.explanation;
  const suggestion = typeof parsed.suggestion === 'string' && parsed.suggestion.trim() ? parsed.suggestion.trim().slice(0, 200) : fallback.suggestion;

  const db = ensureAiFeatureTables();
  const fp = downloadProblemFingerprint(input);
  db.prepare(`
    INSERT INTO ai_download_explanations (fingerprint, model, explanation, suggestion, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(fingerprint) DO UPDATE SET
      model = excluded.model, explanation = excluded.explanation, suggestion = excluded.suggestion, updated_at = excluded.updated_at
  `).run(fp, cfg.model, explanation, suggestion, now);

  return { explanation, suggestion };
}

export async function warmDownloadExplanationsStep(
  limit = 2,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ explained: number }> {
  const cfg = llmConfig();
  if (!cfg.configured) return { explained: 0 };
  const db = ensureAiFeatureTables();
  const problems: DownloadProblemInput[] = [];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='youtube_downloads'").get()) {
    const ytFails = db.prepare("SELECT title, status, error_message FROM youtube_downloads WHERE status = 'failed' LIMIT ?").all(limit) as Array<{ title: string; status: string; error_message: string | null }>;
    for (const r of ytFails) problems.push({ source: 'youtube', title: r.title, state: r.status, error: r.error_message || undefined });
  }
  if (problems.length < limit && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_requests'").get()) {
    const mFails = db.prepare("SELECT album_title, artist_name, status, error_message FROM music_requests WHERE status = 'failed' LIMIT ?").all(limit - problems.length) as Array<{ album_title: string; artist_name: string; status: string; error_message: string | null }>;
    for (const r of mFails) problems.push({ source: 'music', title: `${r.artist_name} — ${r.album_title}`, state: r.status, error: r.error_message || undefined });
  }
  let explained = 0;
  for (const p of problems.slice(0, limit)) {
    if (getCachedDownloadExplanation(p, options?.nowMs)) continue;
    await explainDownloadProblem(p, options);
    explained++;
  }
  return { explained };
}

// ---------------------------------------------------------------------------
// 7. Auto-Cleaning Messy Torrent / File Metadata -> TMDB Matching
// ---------------------------------------------------------------------------

export interface ParsedFilenameAi {
  cleanTitle: string;
  year?: number;
  mediaType: 'movie' | 'tv';
  seasonNumber?: number;
  episodeNumber?: number;
  isSpecial?: boolean;
}

function filenameCacheKey(filePath: string, expectedKind: 'movie' | 'tv'): string {
  const base = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath));
  const grandParent = path.basename(path.dirname(path.dirname(filePath)));
  return createHash('sha256')
    .update(`${expectedKind}|${grandParent}/${parent}/${base}`.toLowerCase())
    .digest('hex')
    .slice(0, 40);
}

export async function parseMessyFilenameWithAi(
  filePath: string,
  expectedKind: 'movie' | 'tv',
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number },
): Promise<ParsedFilenameAi | null> {
  const db = ensureAiFeatureTables();
  const key = filenameCacheKey(filePath, expectedKind);
  const cached = db.prepare('SELECT parsed_json FROM ai_filename_parses WHERE file_key = ?').get(key) as { parsed_json: string } | undefined;
  if (cached) {
    try { return JSON.parse(cached.parsed_json) as ParsedFilenameAi; } catch {}
  }

  const cfg = llmConfig();
  if (!cfg.configured) return null;

  const base = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath));
  const grandParent = path.basename(path.dirname(path.dirname(filePath)));
  const prompt = `Extract clean TMDB-searchable metadata from this messy media filename and folder path.
Expected type: ${expectedKind}
Folder path tail: ${grandParent}/${parent}/${base}

Strip release groups (e.g. [SubsPlease], RARBG, YTS), codecs, resolution, audio tags, dual-audio, hashes, and CRC tags. Handle anime/OVA/multi-part numbering cleanly.
Return ONLY strict JSON:
{"cleanTitle":"Clean official title","year":2021,"mediaType":"${expectedKind}","seasonNumber":1,"episodeNumber":4,"isSpecial":false}
Use null for year, seasonNumber, or episodeNumber when unknown.`;

  const res = await llmGenerateJson(prompt, {
    timeoutMs: options?.timeoutMs ?? 4000,
    numPredict: 120,
    fastFail: true,
    temperature: 0.1,
    fetchFn: options?.fetchFn,
    telemetryFile: options?.telemetryFile,
    nowMs: options?.nowMs,
  });
  if (!res.ok || !res.text) return null;

  let raw: Record<string, unknown>;
  try { raw = JSON.parse(res.text) as Record<string, unknown>; } catch { return null; }

  const cleanTitle = typeof raw.cleanTitle === 'string' ? raw.cleanTitle.trim().slice(0, 140) : '';
  if (!cleanTitle) return null;
  const yearNum = Number(raw.year);
  const year = Number.isFinite(yearNum) && yearNum >= 1888 && yearNum <= 2035 ? Math.floor(yearNum) : undefined;
  const seasonNum = Number(raw.seasonNumber);
  const seasonNumber = Number.isFinite(seasonNum) && seasonNum >= 0 && seasonNum <= 100 ? Math.floor(seasonNum) : undefined;
  const epNum = Number(raw.episodeNumber);
  const episodeNumber = Number.isFinite(epNum) && epNum >= 0 && epNum <= 5000 ? Math.floor(epNum) : undefined;
  const mediaType: 'movie' | 'tv' = raw.mediaType === 'movie' || raw.mediaType === 'tv' ? raw.mediaType : expectedKind;

  const parsed: ParsedFilenameAi = {
    cleanTitle,
    mediaType,
    ...(year !== undefined ? { year } : {}),
    ...(seasonNumber !== undefined ? { seasonNumber } : {}),
    ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    ...(raw.isSpecial === true ? { isSpecial: true } : {}),
  };

  db.prepare(`
    INSERT INTO ai_filename_parses (file_key, model, parsed_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(file_key) DO UPDATE SET
      model = excluded.model, parsed_json = excluded.parsed_json, updated_at = excluded.updated_at
  `).run(key, cfg.model, JSON.stringify(parsed), options?.nowMs ?? Date.now());

  return parsed;
}

// ---------------------------------------------------------------------------
// 8. Visual AI Poster Picker (Ollama Vision + Profile Style-Preference Bandit)
// ---------------------------------------------------------------------------

export interface PosterStyleEntry {
  styles: string[];
  palette: string;
  composition: string;
}

const ALLOWED_PALETTES = new Set(['dark', 'vibrant', 'warm', 'cool', 'monochrome']);
const ALLOWED_COMPOSITIONS = new Set(['minimalist', 'closeup', 'action', 'ensemble', 'scenic']);
const SAFE_ARTWORK_PATH_RE = /^\/[a-zA-Z0-9]+\.(jpg|png|webp)$/;

let visionBackoffUntil = 0;

function visionModel(): string {
  return (process.env.RECOMMENDER_VISION_MODEL || '').trim();
}

export function getPosterStyles(artworkPaths: string[]): Map<string, PosterStyleEntry> {
  const out = new Map<string, PosterStyleEntry>();
  const unique = [...new Set(artworkPaths.filter(p => SAFE_ARTWORK_PATH_RE.test(p)))];
  if (!unique.length) return out;
  const db = ensureAiFeatureTables();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const chunk = unique.slice(offset, offset + 200);
    const rows = db.prepare(
      `SELECT artwork_path, styles_json, palette, composition FROM ai_poster_styles WHERE artwork_path IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk) as Array<{ artwork_path: string; styles_json: string; palette: string; composition: string }>;
    for (const r of rows) {
      let styles: string[] = [];
      try { styles = JSON.parse(r.styles_json) as string[]; } catch {}
      out.set(r.artwork_path, { styles, palette: r.palette, composition: r.composition });
    }
  }
  return out;
}

export async function analyzePosterStyleWithVision(
  artworkPath: string,
  options?: { imageBase64?: string; fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number; timeoutMs?: number },
): Promise<PosterStyleEntry | null> {
  if (!SAFE_ARTWORK_PATH_RE.test(artworkPath)) return null;
  const db = ensureAiFeatureTables();
  const cached = db.prepare('SELECT styles_json, palette, composition FROM ai_poster_styles WHERE artwork_path = ?').get(artworkPath) as { styles_json: string; palette: string; composition: string } | undefined;
  if (cached) {
    let styles: string[] = [];
    try { styles = JSON.parse(cached.styles_json) as string[]; } catch {}
    return { styles, palette: cached.palette, composition: cached.composition };
  }

  const cfg = llmConfig();
  const model = visionModel();
  if (!cfg.configured || !model || cfg.provider !== 'ollama') return null;

  const now = options?.nowMs ?? Date.now();
  const remote = isRemoteLlmUrl(cfg.url);
  if (remote && now < visionBackoffUntil) return null;
  if (!remote) {
    const admission = checkHostHeadroom('llm', now, { telemetryFile: options?.telemetryFile });
    if (!admission.allowed) return null;
  }

  const fetchFn = options?.fetchFn ?? fetch;
  let imageBase64 = options?.imageBase64 || '';
  if (!imageBase64) {
    try {
      const imgRes = await fetchFn(`https://image.tmdb.org/t/p/w185${artworkPath}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!imgRes.ok) return null;
      imageBase64 = Buffer.from(await imgRes.arrayBuffer()).toString('base64');
    } catch {
      return null;
    }
  }
  if (!imageBase64) return null;

  const prompt = `Classify the visual style of this movie/TV poster.
Return ONLY strict JSON with keys styles, palette, composition:
- styles: array of 3 concise lowercase visual tags (e.g. atmospheric, moody, neon, retro, sleek, playful, gritty)
- palette: choose exactly ONE from [dark, vibrant, warm, cool, monochrome]
- composition: choose exactly ONE from [minimalist, closeup, action, ensemble, scenic]`;

  try {
    const res = await fetchFn(`${cfg.url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        images: [imageBase64],
        format: 'json',
        stream: false,
        keep_alive: '2m',
        options: { temperature: 0.1, num_predict: 100 },
      }),
      signal: AbortSignal.timeout(options?.timeoutMs ?? 20_000),
    });
    if (!res.ok) {
      if (remote) visionBackoffUntil = now + 60_000;
      return null;
    }
    const data = await res.json() as { response?: string };
    if (!data.response) return null;
    const raw = JSON.parse(data.response) as { styles?: unknown; palette?: unknown; composition?: unknown };
    const styles = normalizeStringArray(raw.styles, 3, 24);
    const paletteRaw = typeof raw.palette === 'string' ? raw.palette.toLowerCase().trim() : 'dark';
    const compRaw = typeof raw.composition === 'string' ? raw.composition.toLowerCase().trim() : 'ensemble';
    const palette = ALLOWED_PALETTES.has(paletteRaw) ? paletteRaw : 'dark';
    const composition = ALLOWED_COMPOSITIONS.has(compRaw) ? compRaw : 'ensemble';

    db.prepare(`
      INSERT INTO ai_poster_styles (artwork_path, model, styles_json, palette, composition, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(artwork_path) DO UPDATE SET
        model = excluded.model, styles_json = excluded.styles_json, palette = excluded.palette,
        composition = excluded.composition, updated_at = excluded.updated_at
    `).run(artworkPath, model, JSON.stringify(styles), palette, composition, now);

    visionBackoffUntil = 0;
    return { styles, palette, composition };
  } catch {
    if (remote) visionBackoffUntil = now + 60_000;
    return null;
  }
}

export function profilePosterStyleAffinities(profileId: string): Map<string, number> {
  const out = new Map<string, number>();
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_events'").get()) {
    return out;
  }
  const rows = db.prepare(`
    SELECT artwork, event, SUM(count) AS count
    FROM recommendation_events
    WHERE profile_id = ? AND artwork <> ''
    GROUP BY artwork, event
  `).all(profileId) as Array<{ artwork: string; event: string; count: number }>;
  if (!rows.length) return out;

  const byArt = new Map<string, { impressions: number; reward: number }>();
  for (const r of rows) {
    if (!SAFE_ARTWORK_PATH_RE.test(r.artwork)) continue;
    const entry = byArt.get(r.artwork) || { impressions: 0, reward: 0 };
    if (r.event === 'impression') entry.impressions += r.count;
    else if (r.event === 'click' || r.event === 'detail') entry.reward += r.count;
    else if (r.event === 'play') entry.reward += 3 * r.count;
    else if (r.event === 'complete') entry.reward += 4 * r.count;
    byArt.set(r.artwork, entry);
  }

  const styleMap = getPosterStyles([...byArt.keys()]);
  if (!styleMap.size) return out;

  const rawScores = new Map<string, number>();
  for (const [art, stats] of byArt.entries()) {
    const style = styleMap.get(art);
    if (!style) continue;
    let signal = 0;
    if (stats.reward > 0) signal = stats.reward / (stats.impressions + 2);
    else if (stats.impressions >= 3) signal = -0.25 * Math.min(2, stats.impressions / 4);
    if (signal === 0) continue;
    const keys = [`palette:${style.palette}`, `comp:${style.composition}`, ...style.styles.map(s => `style:${s}`)];
    for (const k of keys) rawScores.set(k, (rawScores.get(k) || 0) + signal);
  }

  const maxAbs = Math.max(1e-6, ...[...rawScores.values()].map(Math.abs));
  for (const [k, v] of rawScores.entries()) {
    out.set(k, Math.max(-1, Math.min(1, v / maxAbs)));
  }
  return out;
}

export async function warmPosterStylesStep(
  limit = 3,
  options?: { fetchFn?: typeof fetch; telemetryFile?: string; nowMs?: number },
): Promise<{ tagged: number }> {
  const cfg = llmConfig();
  if (!cfg.configured || !visionModel()) return { tagged: 0 };
  const db = ensureAiFeatureTables();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommender_catalog'").get()) {
    return { tagged: 0 };
  }
  const rows = db.prepare(`
    SELECT poster_url FROM recommender_catalog
    WHERE poster_url IS NOT NULL AND poster_url <> ''
    ORDER BY is_local DESC, updated_at DESC
    LIMIT 200
  `).all() as Array<{ poster_url: string }>;

  const paths: string[] = [];
  for (const r of rows) {
    let raw = r.poster_url;
    try { raw = decodeURIComponent(r.poster_url); } catch {}
    const m = /\/t\/p\/[^/]+(\/[a-zA-Z0-9]+\.(?:jpg|png|webp))/.exec(raw) || (SAFE_ARTWORK_PATH_RE.test(raw) ? [raw, raw] : null);
    if (m?.[1] && !paths.includes(m[1])) paths.push(m[1]);
  }
  const existing = getPosterStyles(paths);
  const todo = paths.filter(p => !existing.has(p)).slice(0, Math.max(1, limit));

  let tagged = 0;
  for (const artworkPath of todo) {
    const res = await analyzePosterStyleWithVision(artworkPath, options);
    if (!res) break;
    tagged++;
  }
  return { tagged };
}
