import type { MediaItem } from '@/types';
import { stateDatabase } from '@/state/database';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { cosine } from '@/lib/recommendation-semantic';
import { historicalTitles } from './training-data';

export interface SequenceProfile {
  lastItem: MediaItem | null;
  recentSequence: MediaItem[];
  nextGenreProbs: Map<string, number>;
  contextGenreBoosts: Map<string, number>;
  preferredTypeNow: 'Movie' | 'Series' | null;
  preferredMaxMinutesNow: number | null;
  attentionVector: number[] | null;
  contextLabel: string;
}

const normGenre = (g: string) => g.toLowerCase().trim();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function normalizeVector(vec: number[]): number[] | null {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  if (normSq <= 1e-12) return null;
  const inv = 1 / Math.sqrt(normSq);
  return vec.map(v => v * inv);
}

/**
 * Builds a lightweight sequential watch-order & device/period context profile.
 * Reads only local SQLite state (outside any write transaction) and retains ~0 MB idle RAM.
 */
export function buildSequenceProfile(
  profileId: string,
  signals: RecommendationSignals,
  embeddings?: Map<string, number[]>,
  _nowMs = Date.now(),
): SequenceProfile {
  const db = stateDatabase();
  const device = signals.context?.device || 'desktop';
  const period = signals.context?.period || 'evening';
  const contextLabel = `${period} ${device === 'tv' ? 'TV' : device === 'mobile' ? 'mobile' : 'desktop'}`;

  // Chronological oldest -> newest from historicalTitles, fallback to reversed recentItems.
  let chronological: MediaItem[] = [];
  try {
    chronological = historicalTitles(profileId, signals).map(h => h.item);
  } catch {
    chronological = [];
  }
  if (!chronological.length && signals.recentItems.length) {
    chronological = [...signals.recentItems].reverse();
  }

  const recentSequence = [...chronological].reverse().slice(0, 30);
  const lastItem = recentSequence[0] || null;

  // 1. Smoothed genre transition probabilities P(next_genre | lastItem.genres)
  const nextGenreProbs = new Map<string, number>();
  if (lastItem && chronological.length >= 2) {
    const lastGenres = new Set((lastItem.genres || []).map(normGenre).filter(Boolean));
    const transCounts = new Map<string, number>();
    let totalWeight = 0;
    const nPairs = chronological.length - 1;
    for (let i = 0; i < nPairs; i++) {
      const prev = chronological[i];
      const next = chronological[i + 1];
      const prevMatch = (prev.genres || []).some(g => lastGenres.has(normGenre(g)));
      if (!prevMatch) continue;
      // More recent transitions carry higher weight
      const recW = Math.exp(-(nPairs - 1 - i) / 12);
      for (const g of next.genres || []) {
        const ng = normGenre(g);
        if (!ng) continue;
        transCounts.set(ng, (transCounts.get(ng) || 0) + recW);
        totalWeight += recW;
      }
    }
    if (totalWeight > 0) {
      const numGenres = Math.max(1, transCounts.size);
      const alpha = 0.5; // Laplace smoothing
      let maxProb = 0;
      for (const [g, count] of transCounts.entries()) {
        const prob = (count + alpha) / (totalWeight + alpha * numGenres);
        nextGenreProbs.set(g, prob);
        if (prob > maxProb) maxProb = prob;
      }
      if (maxProb > 0) {
        for (const [g, p] of nextGenreProbs.entries()) {
          nextGenreProbs.set(g, p / maxProb);
        }
      }
    }
  }

  // 2. Empirically learned (device, period) context boosts from recommendation_events + activity
  const contextGenreBoosts = new Map<string, number>();
  let movieSec = 0;
  let seriesSec = 0;
  const durations: Array<{ mins: number; weight: number }> = [];
  const contextMatchedKeys = new Set<string>();

  try {
    const hasEvents = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_events'").get());
    const hasActivity = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_activity'").get());
    if (hasEvents && hasActivity) {
      const rows = db.prepare(`
        SELECT e.content_key, e.context, SUM(e.seconds) AS seconds, a.metadata_json
        FROM recommendation_events e
        JOIN recommendation_activity a ON a.profile_id=e.profile_id AND a.content_key=e.content_key
        WHERE e.profile_id=? AND e.event='watch' AND e.context LIKE ?
        GROUP BY e.content_key, e.context
        HAVING seconds>=60
      `).all(profileId, `${period}:${device}:%`) as Array<{
        content_key: string; context: string; seconds: number; metadata_json: string;
      }>;

      const rawGenreSec = new Map<string, number>();
      let maxGenreSec = 0;
      for (const row of rows) {
        let meta: MediaItem;
        try { meta = JSON.parse(row.metadata_json) as MediaItem; } catch { continue; }
        contextMatchedKeys.add(row.content_key);
        const sec = Math.max(0, Number(row.seconds || 0));
        if (meta.type === 'Movie') movieSec += sec;
        else if (meta.type === 'Series' || meta.type === 'Episode') seriesSec += sec;
        if (meta.durationMinutes && meta.durationMinutes > 0) {
          durations.push({ mins: meta.durationMinutes, weight: sec });
        }
        for (const g of meta.genres || []) {
          const ng = normGenre(g);
          if (!ng) continue;
          const next = (rawGenreSec.get(ng) || 0) + sec;
          rawGenreSec.set(ng, next);
          if (next > maxGenreSec) maxGenreSec = next;
        }
      }
      if (maxGenreSec > 0) {
        for (const [g, s] of rawGenreSec.entries()) {
          contextGenreBoosts.set(g, clamp(s / maxGenreSec, 0, 1));
        }
      }
    }
  } catch {
    // Context tables unavailable or schema mismatch — stay gracefully neutral.
  }

  let preferredTypeNow: 'Movie' | 'Series' | null = null;
  const totalTypeSec = movieSec + seriesSec;
  if (totalTypeSec >= 300) {
    if (movieSec >= seriesSec * 1.35) preferredTypeNow = 'Movie';
    else if (seriesSec >= movieSec * 1.35) preferredTypeNow = 'Series';
  }

  let preferredMaxMinutesNow: number | null = null;
  if (durations.length >= 2) {
    durations.sort((a, b) => a.mins - b.mins);
    const totalW = durations.reduce((sum, d) => sum + d.weight, 0);
    let accW = 0;
    for (const d of durations) {
      accW += d.weight;
      if (accW >= totalW * 0.75) {
        preferredMaxMinutesNow = Math.round(d.mins + 15);
        break;
      }
    }
  }

  // 3. Causal self-attention vector over the last 12 embedded watches
  let attentionVector: number[] | null = null;
  if (embeddings && embeddings.size > 0 && recentSequence.length > 0) {
    const embeddedRecent: Array<{ item: MediaItem; vec: number[]; key: string; idx: number }> = [];
    for (let i = 0; i < recentSequence.length && embeddedRecent.length < 12; i++) {
      const item = recentSequence[i];
      const key = contentKey(item);
      const vec = embeddings.get(key);
      if (vec && vec.length > 0) {
        embeddedRecent.push({ item, vec, key, idx: embeddedRecent.length });
      }
    }

    if (embeddedRecent.length > 0) {
      const dim = embeddedRecent[0].vec.length;
      const queryRaw = new Array<number>(dim).fill(0);
      // Query blends most recent 2 watches with context-matched watches
      for (const entry of embeddedRecent) {
        let qw = 0;
        if (entry.idx === 0) qw += 1.0;
        else if (entry.idx === 1) qw += 0.65;
        if (contextMatchedKeys.has(entry.key)) qw += 0.55;
        if (preferredTypeNow && entry.item.type === preferredTypeNow) qw += 0.25;
        if (qw > 0) {
          for (let d = 0; d < dim; d++) queryRaw[d] += entry.vec[d] * qw;
        }
      }
      const query = normalizeVector(queryRaw);
      if (query) {
        const invSqrtD = 1 / Math.sqrt(dim);
        const logits = embeddedRecent.map(entry => {
          const ctxBonus = contextMatchedKeys.has(entry.key) ? 0.35 : 0;
          return cosine(query, entry.vec) * invSqrtD * 8 + ctxBonus - 0.18 * entry.idx;
        });
        const maxLogit = Math.max(...logits);
        const exps = logits.map(l => Math.exp(l - maxLogit));
        const expSum = exps.reduce((a, b) => a + b, 0) || 1;
        const outVec = new Array<number>(dim).fill(0);
        for (let i = 0; i < embeddedRecent.length; i++) {
          const a = exps[i] / expSum;
          const v = embeddedRecent[i].vec;
          for (let d = 0; d < dim; d++) outVec[d] += v[d] * a;
        }
        attentionVector = normalizeVector(outVec);
      }
    }
  }

  return {
    lastItem,
    recentSequence,
    nextGenreProbs,
    contextGenreBoosts,
    preferredTypeNow,
    preferredMaxMinutesNow,
    attentionVector,
    contextLabel,
  };
}

export function scoreSequenceFit(
  item: MediaItem,
  seq: SequenceProfile,
  itemEmb?: number[] | null,
): { score: number; reason: string | null } {
  const hasAttention = Boolean(itemEmb && seq.attentionVector && itemEmb.length === seq.attentionVector.length);
  const attentionSim = hasAttention ? clamp(cosine(itemEmb!, seq.attentionVector!), 0, 1) : 0;

  // Transition fit: average top-2 nextGenreProbs for item.genres
  let transitionFit = 0;
  let hasTransition = false;
  if (seq.nextGenreProbs.size > 0 && item.genres?.length) {
    hasTransition = true;
    const probs = item.genres
      .map(g => seq.nextGenreProbs.get(normGenre(g)) || 0)
      .sort((a, b) => b - a)
      .slice(0, 2);
    transitionFit = probs.reduce((a, b) => a + b, 0) / Math.max(1, probs.length);
  }

  // Context fit: genre boost + preferredTypeNow + preferredMaxMinutesNow
  let ctxNum = 0;
  let ctxDen = 0;
  if (seq.contextGenreBoosts.size > 0 && item.genres?.length) {
    const bestCtxGenre = Math.max(0, ...item.genres.map(g => seq.contextGenreBoosts.get(normGenre(g)) || 0));
    ctxNum += bestCtxGenre * 0.6;
    ctxDen += 0.6;
  }
  if (seq.preferredTypeNow) {
    ctxNum += item.type === seq.preferredTypeNow ? 0.25 : 0;
    ctxDen += 0.25;
  }
  if (seq.preferredMaxMinutesNow !== null && item.durationMinutes && item.durationMinutes > 0) {
    const fit = item.durationMinutes <= seq.preferredMaxMinutesNow
      ? 1
      : clamp(1 - (item.durationMinutes - seq.preferredMaxMinutesNow) / 60, 0, 1);
    ctxNum += fit * 0.15;
    ctxDen += 0.15;
  }
  const hasContext = ctxDen > 0;
  const contextFit = hasContext ? ctxNum / ctxDen : 0;

  let totalW = 0;
  let weighted = 0;
  if (hasAttention) { weighted += 0.40 * attentionSim; totalW += 0.40; }
  if (hasTransition) { weighted += 0.30 * transitionFit; totalW += 0.30; }
  if (hasContext) { weighted += 0.30 * contextFit; totalW += 0.30; }
  const score = totalW > 0 ? clamp(weighted / totalW, 0, 1) : 0;

  let reason: string | null = null;
  if (hasContext && contextFit >= 0.7 && seq.contextLabel) {
    reason = `Fits your ${seq.contextLabel} mood`;
  } else if (hasTransition && transitionFit >= 0.65 && seq.lastItem?.title) {
    reason = `Great follow-up after ${seq.lastItem.title}`;
  } else if (hasAttention && attentionSim >= 0.55 && seq.lastItem?.title) {
    reason = `Matches your recent vibe after ${seq.lastItem.title}`;
  }

  return { score, reason };
}
