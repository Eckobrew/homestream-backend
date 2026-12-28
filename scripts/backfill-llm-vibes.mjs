#!/usr/bin/env node
// Usage:
//   DB_PATH=/app/data/homestream.sqlite \
//   RECOMMENDER_LLM_URL=http://<gpu-host>:11434 \
//   RECOMMENDER_LLM_MODEL=qwen2.5:7b \
//   node scripts/backfill-llm-vibes.mjs
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = process.env.DB_PATH || '/app/data/homestream.sqlite';
const LLM_URL = (process.env.RECOMMENDER_LLM_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const MODEL = process.env.RECOMMENDER_LLM_MODEL || 'qwen2.5:7b';
const REQUEST_TIMEOUT_MS = Number(process.env.BACKFILL_TIMEOUT_MS || 45_000);
const LOG_EVERY = Number(process.env.BACKFILL_LOG_EVERY || 25);

const ALLOWED_PACING = new Set(['slow-burn', 'measured', 'brisk', 'relentless']);
const ALLOWED_MOOD = new Set([
  'cozy', 'uplifting', 'witty', 'tense', 'bleak',
  'surreal', 'thrilling', 'emotional', 'reflective', 'playful',
]);
const ALLOWED_COGNITIVE_LOAD = new Set(['light', 'medium', 'heavy']);
const ALLOWED_ENDING_TYPE = new Set(['standalone', 'cliffhanger', 'anthology', 'completed-series', 'ongoing']);
const GENERIC_GENRES = new Set([
  'action', 'adventure', 'animation', 'comedy', 'crime', 'documentary', 'drama',
  'family', 'fantasy', 'history', 'horror', 'music', 'mystery', 'romance',
  'science fiction', 'sci-fi', 'scifi', 'thriller', 'war', 'western',
  'tv movie', 'kids', 'news', 'reality', 'soap', 'talk', 'movie', 'series', 'tv', 'film',
]);

let stopping = false;
process.on('SIGTERM', () => { stopping = true; console.log('[backfill] SIGTERM received, exiting after current item...'); });
process.on('SIGINT', () => { stopping = true; console.log('[backfill] SIGINT received, exiting after current item...'); });

function sanitizeVibes(rawVibes, genres) {
  if (!Array.isArray(rawVibes)) return [];
  const genreSet = new Set([...GENERIC_GENRES, ...(genres || []).map(g => String(g).toLowerCase().trim())]);
  const cleaned = [...new Set(
    rawVibes
      .filter(v => typeof v === 'string')
      .map(v => v.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, ' ').slice(0, 28))
      .filter(Boolean),
  )];
  const specific = cleaned.filter(v => !genreSet.has(v));
  return (specific.length >= 2 ? specific : cleaned).slice(0, 5);
}

function buildPrompt(item) {
  const genres = Array.isArray(item.genres) ? item.genres : [];
  const yearPart = item.year ? ` (${item.year})` : '';
  const plot = String(item.overview || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  return `Tag this title:
Title: ${item.title}${yearPart}
Genres: ${genres.join(', ') || 'Unknown'}
Plot: ${plot}

Return ONLY strict JSON with keys vibes, pacing, mood, kids_warning, cognitive_load, ending_type, hook:
- vibes: JSON array of 5 specific lowercase 1-3 word viewer vibe tags derived strictly from THIS title's plot and tone (no generic genre repeats like drama/comedy/action, and no mood repeats)
- pacing: choose exactly ONE from [slow-burn, measured, brisk, relentless]
- mood: choose exactly ONE from [cozy, uplifting, witty, tense, bleak, surreal, thrilling, emotional, reflective, playful]
- kids_warning: true ONLY if the plot contains mature/disturbing themes, horror, graphic violence, or adult humor unsuitable for children under 12, otherwise false
- cognitive_load: choose exactly ONE from [light, medium, heavy]
- ending_type: choose exactly ONE from [standalone, cliffhanger, anthology, completed-series, ongoing]
- hook: crisp 8-14 word spoiler-free viewer pitch (<= 120 chars)`;
}

async function generateWithRetry(prompt) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${LLM_URL}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: MODEL,
          prompt,
          format: 'json',
          stream: false,
          keep_alive: '10m',
          options: { temperature: 0.15, num_predict: 190 },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${await res.text().catch(() => '')}`);
      }
      const data = await res.json();
      return {
        response: typeof data.response === 'string' ? data.response : null,
        evalCount: Number(data.eval_count || 0),
        evalDurationNs: Number(data.eval_duration || 0),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && !stopping) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  }
  throw lastErr;
}

async function main() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS recommender_llm_vibes (
      content_key TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      vibes_json TEXT NOT NULL,
      pacing TEXT NOT NULL,
      mood TEXT NOT NULL,
      kids_warning INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `);
  const cols = db.prepare('PRAGMA table_info(recommender_llm_vibes)').all();
  if (!cols.some(c => c.name === 'kids_warning')) {
    db.exec('ALTER TABLE recommender_llm_vibes ADD COLUMN kids_warning INTEGER NOT NULL DEFAULT 0;');
  }
  if (!cols.some(c => c.name === 'cognitive_load')) {
    db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN cognitive_load TEXT NOT NULL DEFAULT '';");
  }
  if (!cols.some(c => c.name === 'ending_type')) {
    db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN ending_type TEXT NOT NULL DEFAULT '';");
  }
  if (!cols.some(c => c.name === 'hook')) {
    db.exec("ALTER TABLE recommender_llm_vibes ADD COLUMN hook TEXT NOT NULL DEFAULT '';");
  }

  const totalEligible = Number(db.prepare('SELECT COUNT(*) AS n FROM recommender_catalog WHERE length(overview) >= 40').get()?.n || 0);
  const alreadyTagged = Number(db.prepare('SELECT COUNT(*) AS n FROM recommender_llm_vibes').get()?.n || 0);

  const candidates = db.prepare(`
    SELECT c.content_key, c.title, c.year, c.genres_json, c.overview
    FROM recommender_catalog c
    LEFT JOIN recommender_llm_vibes v ON v.content_key = c.content_key
    WHERE v.content_key IS NULL AND length(c.overview) >= 40
    ORDER BY c.is_local DESC, COALESCE(c.community_rating, 0) DESC, c.updated_at DESC
  `).all();

  console.log(`[backfill] Starting ${MODEL} vibe backfill via ${LLM_URL} (db=${DB_PATH})`);
  console.log(`[backfill] Eligible=${totalEligible} alreadyTagged=${alreadyTagged} remaining=${candidates.length}`);

  const upsert = db.prepare(`
    INSERT INTO recommender_llm_vibes (content_key, model, vibes_json, pacing, mood, kids_warning, cognitive_load, ending_type, hook, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(content_key) DO UPDATE SET
      model = excluded.model,
      vibes_json = excluded.vibes_json,
      pacing = excluded.pacing,
      mood = excluded.mood,
      kids_warning = excluded.kids_warning,
      cognitive_load = excluded.cognitive_load,
      ending_type = excluded.ending_type,
      hook = excluded.hook,
      updated_at = excluded.updated_at
  `);

  const startedAt = Date.now();
  let taggedThisRun = 0;
  let skippedParse = 0;
  let consecutiveErrors = 0;
  let totalEvalCount = 0;
  let totalEvalNs = 0;

  for (let i = 0; i < candidates.length; i++) {
    if (stopping) break;
    const row = candidates[i];
    let genres = [];
    try { genres = JSON.parse(row.genres_json || '[]'); } catch {}

    try {
      const result = await generateWithRetry(buildPrompt({
        title: row.title,
        year: row.year,
        genres,
        overview: row.overview,
      }));
      consecutiveErrors = 0;
      totalEvalCount += result.evalCount;
      totalEvalNs += result.evalDurationNs;

      if (!result.response) { skippedParse++; continue; }
      let parsed;
      try { parsed = JSON.parse(result.response); } catch { skippedParse++; continue; }

      const vibes = sanitizeVibes(parsed.vibes, genres);
      const pacingCandidates = typeof parsed.pacing === 'string' ? parsed.pacing.toLowerCase().split(/[|,;/]+/).map(s => s.trim()) : [];
      const moodCandidates = typeof parsed.mood === 'string' ? parsed.mood.toLowerCase().split(/[|,;/]+/).map(s => s.trim()) : [];
      const pacing = pacingCandidates.find(p => ALLOWED_PACING.has(p)) || 'measured';
      const mood = moodCandidates.find(m => ALLOWED_MOOD.has(m)) || 'reflective';
      const kidsWarning = parsed.kids_warning === true || parsed.kids_warning === 1 ? 1 : 0;
      const cogRaw = typeof parsed.cognitive_load === 'string' ? parsed.cognitive_load.toLowerCase().trim() : '';
      const cognitiveLoad = ALLOWED_COGNITIVE_LOAD.has(cogRaw) ? cogRaw : '';
      const endRaw = typeof parsed.ending_type === 'string' ? parsed.ending_type.toLowerCase().trim() : '';
      const endingType = ALLOWED_ENDING_TYPE.has(endRaw) ? endRaw : '';
      const hook = typeof parsed.hook === 'string' ? parsed.hook.replace(/\s+/g, ' ').trim().slice(0, 120) : '';

      upsert.run(row.content_key, MODEL, JSON.stringify(vibes), pacing, mood, kidsWarning, cognitiveLoad, endingType, hook, Date.now());
      taggedThisRun++;

      if (taggedThisRun <= 3 || taggedThisRun % LOG_EVERY === 0 || i === candidates.length - 1) {
        const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
        const rate = taggedThisRun / elapsedSec;
        const doneTotal = alreadyTagged + taggedThisRun;
        const pct = totalEligible > 0 ? ((doneTotal / totalEligible) * 100).toFixed(1) : '100.0';
        const remItems = Math.max(0, candidates.length - (i + 1));
        const etaMin = rate > 0 ? (remItems / rate / 60).toFixed(1) : '?';
        const tokPerSec = totalEvalNs > 0 ? (totalEvalCount / (totalEvalNs / 1e9)).toFixed(1) : '?';
        console.log(
          `[backfill] ${doneTotal}/${totalEligible} (${pct}%) rate=${rate.toFixed(2)}/s tok/s=${tokPerSec} eta=${etaMin}m last="${row.title}" vibes=${JSON.stringify(vibes)} pacing=${pacing} mood=${mood} load=${cognitiveLoad || '?'} end=${endingType || '?'} kids_warn=${kidsWarning}`,
        );
      }
    } catch (err) {
      consecutiveErrors++;
      console.error(`[backfill] Error on "${row.title}" (${row.content_key}): ${err?.message || err}`);
      if (consecutiveErrors >= 5) {
        console.error('[backfill] 5 consecutive errors; pausing 5s before continuing...');
        await new Promise(r => setTimeout(r, 5000));
        consecutiveErrors = 0;
      } else {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  db.close();
  const elapsedMin = ((Date.now() - startedAt) / 60_000).toFixed(1);
  console.log(`[backfill] Finished: tagged=${taggedThisRun} skippedParse=${skippedParse} elapsed=${elapsedMin}m stopping=${stopping}`);
}

main().catch(err => {
  console.error('[backfill] Fatal error:', err);
  process.exit(1);
});
