import {
  EMB_IN_DIM,
  FEATURE_NAMES_24,
  FM_RANK,
  MLP_H1,
  MLP_H2,
  NUM_FEATURES_24,
  TOWER_DIM,
  type AdamState,
  type Feature24Vector,
  type WideDeepFMWeights,
} from './types';

// Exact parameter count:
// Wide: 24 + 1 = 25
// FM (rank 8): 24 * 8 = 192
// MLP layer 1 (24 -> 32): 768 + 32 = 800
// MLP layer 2 (32 -> 16): 512 + 16 = 528
// MLP output (16 -> 1): 16 + 1 = 17
// Two-Tower MiniLM projection (384 -> 32): 12,288 + 32 = 12,320
// Total = 13,882 learned parameters.
export const TOTAL_V2_PARAMS =
  NUM_FEATURES_24 + 1 +
  NUM_FEATURES_24 * FM_RANK +
  MLP_H1 * NUM_FEATURES_24 + MLP_H1 +
  MLP_H2 * MLP_H1 + MLP_H2 +
  MLP_H2 + 1 +
  TOWER_DIM * EMB_IN_DIM + TOWER_DIM;

const LEAKY_SLOPE = 0.05;
const TOWER_LOGIT_SCALE = 1.6;
const MAX_GRAD_NORM = 5.0;

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
export const sigmoid = (z: number) => 1 / (1 + Math.exp(-clamp(z, -18, 18)));

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const ADULT_WIDE_INIT: Record<string, number> = {
  fusion: 0.75,
  genre: 0.65,
  metadata: 0.35,
  semanticMax: 0.55,
  semanticMean: 0.25,
  community: 0.30,
  popularity: 0.10,
  recency: 0.15,
  classicAge: 0.05,
  local: 0.20,
  isMovie: 0.0,
  runtimeShort: 0.05,
  runtimeLong: 0.0,
  timeEvening: 0.05,
  timeDaytime: 0.0,
  isWeekend: 0.05,
  rowPosition: 0.25,
  sourceCount: 0.35,
  criticScore: 0.25,
  audienceScore: 0.25,
  hasAwards: 0.20,
  languageMatch: 0.20,
  castCreator: 0.30,
  rewatchAffinity: 0.05,
};

const KIDS_WIDE_INIT: Record<string, number> = {
  ...ADULT_WIDE_INIT,
  genre: 0.85,
  semanticMax: 0.60,
  local: 0.45,
  metadata: 0.10,
  criticScore: 0.05,
  hasAwards: 0.05,
  rewatchAffinity: 0.55,
};

export function createInitialWeights(seedKey = 'default', isKids = false): WideDeepFMWeights {
  const rand = mulberry32(hashSeed(`${seedKey}:${isKids ? 'kids' : 'adult'}`));
  const gauss = () => {
    const u1 = Math.max(1e-7, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const wideInit = isKids ? KIDS_WIDE_INIT : ADULT_WIDE_INIT;
  const wideW = new Float32Array(NUM_FEATURES_24);
  FEATURE_NAMES_24.forEach((name, i) => { wideW[i] = wideInit[name] ?? 0; });

  const fmV = new Float32Array(NUM_FEATURES_24 * FM_RANK);
  for (let i = 0; i < fmV.length; i++) fmV[i] = gauss() * 0.04;

  const mlp1W = new Float32Array(MLP_H1 * NUM_FEATURES_24);
  const s1 = Math.sqrt(2 / NUM_FEATURES_24) * 0.25;
  for (let i = 0; i < mlp1W.length; i++) mlp1W[i] = gauss() * s1;
  const mlp1B = new Float32Array(MLP_H1);

  const mlp2W = new Float32Array(MLP_H2 * MLP_H1);
  const s2 = Math.sqrt(2 / MLP_H1) * 0.25;
  for (let i = 0; i < mlp2W.length; i++) mlp2W[i] = gauss() * s2;
  const mlp2B = new Float32Array(MLP_H2);

  const mlpOutW = new Float32Array(MLP_H2);
  for (let i = 0; i < mlpOutW.length; i++) mlpOutW[i] = gauss() * 0.08;

  // Initialize Two-Tower projection (384 -> 32) as near-orthonormal random projection
  // so cosine similarity in projected 32-D space starts aligned with MiniLM cosine similarity.
  const towerW = new Float32Array(TOWER_DIM * EMB_IN_DIM);
  const sT = 1 / Math.sqrt(EMB_IN_DIM);
  for (let i = 0; i < towerW.length; i++) towerW[i] = gauss() * sT;
  const towerB = new Float32Array(TOWER_DIM);

  return {
    wideW,
    wideB: -1.35,
    fmV,
    mlp1W,
    mlp1B,
    mlp2W,
    mlp2B,
    mlpOutW,
    mlpOutB: 0,
    towerW,
    towerB,
  };
}

export function cloneWeights(w: WideDeepFMWeights): WideDeepFMWeights {
  return {
    wideW: new Float32Array(w.wideW),
    wideB: w.wideB,
    fmV: new Float32Array(w.fmV),
    mlp1W: new Float32Array(w.mlp1W),
    mlp1B: new Float32Array(w.mlp1B),
    mlp2W: new Float32Array(w.mlp2W),
    mlp2B: new Float32Array(w.mlp2B),
    mlpOutW: new Float32Array(w.mlpOutW),
    mlpOutB: w.mlpOutB,
    towerW: new Float32Array(w.towerW),
    towerB: new Float32Array(w.towerB),
  };
}

export function flattenWeights(w: WideDeepFMWeights): Float32Array {
  const flat = new Float32Array(TOTAL_V2_PARAMS);
  let off = 0;
  flat.set(w.wideW, off); off += NUM_FEATURES_24;
  flat[off++] = w.wideB;
  flat.set(w.fmV, off); off += NUM_FEATURES_24 * FM_RANK;
  flat.set(w.mlp1W, off); off += MLP_H1 * NUM_FEATURES_24;
  flat.set(w.mlp1B, off); off += MLP_H1;
  flat.set(w.mlp2W, off); off += MLP_H2 * MLP_H1;
  flat.set(w.mlp2B, off); off += MLP_H2;
  flat.set(w.mlpOutW, off); off += MLP_H2;
  flat[off++] = w.mlpOutB;
  flat.set(w.towerW, off); off += TOWER_DIM * EMB_IN_DIM;
  flat.set(w.towerB, off);
  return flat;
}

export function unflattenWeights(flat: Float32Array): WideDeepFMWeights {
  if (flat.length !== TOTAL_V2_PARAMS) {
    throw new Error(`Unexpected weight vector length ${flat.length} (expected ${TOTAL_V2_PARAMS})`);
  }
  let off = 0;
  const take = (n: number) => {
    const slice = new Float32Array(flat.subarray(off, off + n));
    off += n;
    return slice;
  };
  const wideW = take(NUM_FEATURES_24);
  const wideB = flat[off++];
  const fmV = take(NUM_FEATURES_24 * FM_RANK);
  const mlp1W = take(MLP_H1 * NUM_FEATURES_24);
  const mlp1B = take(MLP_H1);
  const mlp2W = take(MLP_H2 * MLP_H1);
  const mlp2B = take(MLP_H2);
  const mlpOutW = take(MLP_H2);
  const mlpOutB = flat[off++];
  const towerW = take(TOWER_DIM * EMB_IN_DIM);
  const towerB = take(TOWER_DIM);
  return { wideW, wideB, fmV, mlp1W, mlp1B, mlp2W, mlp2B, mlpOutW, mlpOutB, towerW, towerB };
}

export function serializeWeights(w: WideDeepFMWeights): Buffer {
  const flat = flattenWeights(w);
  return Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength);
}

export function deserializeWeights(buf: Buffer | Uint8Array): WideDeepFMWeights {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return unflattenWeights(new Float32Array(copy.buffer));
}

export function createAdamState(): AdamState {
  return {
    step: 0,
    m: new Float32Array(TOTAL_V2_PARAMS),
    v: new Float32Array(TOTAL_V2_PARAMS),
  };
}

export function serializeAdamState(state: AdamState): Buffer {
  const out = Buffer.allocUnsafe(4 + TOTAL_V2_PARAMS * 8);
  out.writeUInt32LE(state.step >>> 0, 0);
  Buffer.from(state.m.buffer, state.m.byteOffset, state.m.byteLength).copy(out, 4);
  Buffer.from(state.v.buffer, state.v.byteOffset, state.v.byteLength).copy(out, 4 + TOTAL_V2_PARAMS * 4);
  return out;
}

export function deserializeAdamState(buf: Buffer | Uint8Array | null | undefined): AdamState {
  if (!buf || buf.byteLength !== 4 + TOTAL_V2_PARAMS * 8) return createAdamState();
  const nodeBuf = Buffer.from(buf);
  const step = nodeBuf.readUInt32LE(0);
  const mBytes = new Uint8Array(TOTAL_V2_PARAMS * 4);
  mBytes.set(nodeBuf.subarray(4, 4 + TOTAL_V2_PARAMS * 4));
  const vBytes = new Uint8Array(TOTAL_V2_PARAMS * 4);
  vBytes.set(nodeBuf.subarray(4 + TOTAL_V2_PARAMS * 4));
  return { step, m: new Float32Array(mBytes.buffer), v: new Float32Array(vBytes.buffer) };
}

export function featuresToArray(f: Feature24Vector | number[]): Float32Array {
  const arr = new Float32Array(NUM_FEATURES_24);
  if (Array.isArray(f)) {
    for (let i = 0; i < NUM_FEATURES_24; i++) arr[i] = Number.isFinite(f[i]) ? f[i]! : 0;
  } else {
    for (let i = 0; i < NUM_FEATURES_24; i++) {
      const val = f[FEATURE_NAMES_24[i]];
      arr[i] = Number.isFinite(val) ? val : 0;
    }
  }
  return arr;
}

export function projectEmbedding(w: WideDeepFMWeights, emb384: ArrayLike<number>): Float32Array {
  const out = new Float32Array(TOWER_DIM);
  if (emb384.length < EMB_IN_DIM) return out;
  let normSq = 0;
  for (let r = 0; r < TOWER_DIM; r++) {
    let sum = w.towerB[r];
    const rowOff = r * EMB_IN_DIM;
    for (let c = 0; c < EMB_IN_DIM; c++) sum += w.towerW[rowOff + c] * emb384[c];
    const act = Math.tanh(sum);
    out[r] = act;
    normSq += act * act;
  }
  const invNorm = 1 / Math.sqrt(normSq + 1e-8);
  for (let r = 0; r < TOWER_DIM; r++) out[r] *= invNorm;
  return out;
}

export interface ForwardCache {
  x: Float32Array;
  fmSums: Float32Array; // FM_RANK
  z1: Float32Array;     // MLP_H1
  h1: Float32Array;     // MLP_H1
  z2: Float32Array;     // MLP_H2
  h2: Float32Array;     // MLP_H2
  hasTower: boolean;
  itemRaw?: Float32Array;    // TOWER_DIM (pre-norm tanh)
  userRaw?: Float32Array;    // TOWER_DIM (pre-norm tanh)
  itemNorm?: number;
  userNorm?: number;
  itemProj?: Float32Array;   // TOWER_DIM (L2 normalized)
  userProj?: Float32Array;   // TOWER_DIM (L2 normalized)
  towerDot: number;
}

export interface ForwardResult {
  logit: number;
  prob: number;
  wideLogit: number;
  fmLogit: number;
  deepLogit: number;
  towerLogit: number;
  cache: ForwardCache;
}

export function forwardV2(
  w: WideDeepFMWeights,
  features: Feature24Vector | number[] | Float32Array,
  itemEmb384?: ArrayLike<number> | null,
  userCentroid384?: ArrayLike<number> | null,
): ForwardResult {
  const x = features instanceof Float32Array ? features : featuresToArray(features);

  // 1. Wide linear term
  let wideLogit = w.wideB;
  for (let i = 0; i < NUM_FEATURES_24; i++) wideLogit += w.wideW[i] * x[i];

  // 2. Factorisation Machine (rank-8 pairwise interactions in O(F*K))
  const fmSums = new Float32Array(FM_RANK);
  let fmLogit = 0;
  for (let k = 0; k < FM_RANK; k++) {
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < NUM_FEATURES_24; i++) {
      const vx = w.fmV[i * FM_RANK + k] * x[i];
      sum += vx;
      sumSq += vx * vx;
    }
    fmSums[k] = sum;
    fmLogit += 0.5 * (sum * sum - sumSq);
  }

  // 3. Deep 2-layer MLP (24 -> 32 -> 16 -> 1)
  const z1 = new Float32Array(MLP_H1);
  const h1 = new Float32Array(MLP_H1);
  for (let r = 0; r < MLP_H1; r++) {
    let s = w.mlp1B[r];
    const off = r * NUM_FEATURES_24;
    for (let c = 0; c < NUM_FEATURES_24; c++) s += w.mlp1W[off + c] * x[c];
    z1[r] = s;
    h1[r] = s > 0 ? s : LEAKY_SLOPE * s;
  }

  const z2 = new Float32Array(MLP_H2);
  const h2 = new Float32Array(MLP_H2);
  for (let r = 0; r < MLP_H2; r++) {
    let s = w.mlp2B[r];
    const off = r * MLP_H1;
    for (let c = 0; c < MLP_H1; c++) s += w.mlp2W[off + c] * h1[c];
    z2[r] = s;
    h2[r] = s > 0 ? s : LEAKY_SLOPE * s;
  }

  let deepLogit = w.mlpOutB;
  for (let i = 0; i < MLP_H2; i++) deepLogit += w.mlpOutW[i] * h2[i];

  // 4. Two-Tower MiniLM Projection Head (384 -> 32)
  let towerLogit = 0;
  let hasTower = false;
  let itemRaw: Float32Array | undefined;
  let userRaw: Float32Array | undefined;
  let itemNorm: number | undefined;
  let userNorm: number | undefined;
  let itemProj: Float32Array | undefined;
  let userProj: Float32Array | undefined;
  let towerDot = 0;

  if (itemEmb384 && userCentroid384 && itemEmb384.length >= EMB_IN_DIM && userCentroid384.length >= EMB_IN_DIM) {
    hasTower = true;
    itemRaw = new Float32Array(TOWER_DIM);
    userRaw = new Float32Array(TOWER_DIM);
    let iSq = 0;
    let uSq = 0;
    for (let r = 0; r < TOWER_DIM; r++) {
      let si = w.towerB[r];
      let su = w.towerB[r];
      const off = r * EMB_IN_DIM;
      for (let c = 0; c < EMB_IN_DIM; c++) {
        const wc = w.towerW[off + c];
        si += wc * itemEmb384[c];
        su += wc * userCentroid384[c];
      }
      const ai = Math.tanh(si);
      const au = Math.tanh(su);
      itemRaw[r] = ai;
      userRaw[r] = au;
      iSq += ai * ai;
      uSq += au * au;
    }
    itemNorm = Math.sqrt(iSq + 1e-8);
    userNorm = Math.sqrt(uSq + 1e-8);
    itemProj = new Float32Array(TOWER_DIM);
    userProj = new Float32Array(TOWER_DIM);
    for (let r = 0; r < TOWER_DIM; r++) {
      itemProj[r] = itemRaw[r] / itemNorm;
      userProj[r] = userRaw[r] / userNorm;
      towerDot += itemProj[r] * userProj[r];
    }
    towerLogit = TOWER_LOGIT_SCALE * towerDot;
  }

  const logit = clamp(wideLogit + fmLogit + deepLogit + towerLogit, -18, 18);
  return {
    logit,
    prob: sigmoid(logit),
    wideLogit,
    fmLogit,
    deepLogit,
    towerLogit,
    cache: { x, fmSums, z1, h1, z2, h2, hasTower, itemRaw, userRaw, itemNorm, userNorm, itemProj, userProj, towerDot },
  };
}

/** Accumulate analytical gradients for dLoss / dParams into `grad` (length TOTAL_V2_PARAMS). */
export function accumulateGradients(
  w: WideDeepFMWeights,
  dLogit: number,
  cache: ForwardCache,
  grad: Float32Array,
  itemEmb384?: ArrayLike<number> | null,
  userCentroid384?: ArrayLike<number> | null,
): void {
  const { x, fmSums, z1, h1, z2, h2 } = cache;
  let off = 0;

  // 1. Wide gradients
  for (let i = 0; i < NUM_FEATURES_24; i++) grad[off + i] += dLogit * x[i];
  off += NUM_FEATURES_24;
  grad[off++] += dLogit;

  // 2. FM gradients: d(fm)/d(V[i,k]) = x[i] * (fmSums[k] - V[i,k] * x[i])
  for (let i = 0; i < NUM_FEATURES_24; i++) {
    const xi = x[i];
    if (xi === 0) continue;
    for (let k = 0; k < FM_RANK; k++) {
      const idx = i * FM_RANK + k;
      grad[off + idx] += dLogit * xi * (fmSums[k] - w.fmV[idx] * xi);
    }
  }
  off += NUM_FEATURES_24 * FM_RANK;

  // 3. Deep MLP backprop
  const dH2 = new Float32Array(MLP_H2);
  for (let i = 0; i < MLP_H2; i++) dH2[i] = dLogit * w.mlpOutW[i];

  const dZ2 = new Float32Array(MLP_H2);
  for (let i = 0; i < MLP_H2; i++) dZ2[i] = dH2[i] * (z2[i] > 0 ? 1 : LEAKY_SLOPE);

  const dH1 = new Float32Array(MLP_H1);
  for (let r = 0; r < MLP_H2; r++) {
    const dz = dZ2[r];
    const rowOff = r * MLP_H1;
    for (let c = 0; c < MLP_H1; c++) dH1[c] += dz * w.mlp2W[rowOff + c];
  }

  const dZ1 = new Float32Array(MLP_H1);
  for (let i = 0; i < MLP_H1; i++) dZ1[i] = dH1[i] * (z1[i] > 0 ? 1 : LEAKY_SLOPE);

  // mlp1W & mlp1B
  for (let r = 0; r < MLP_H1; r++) {
    const dz = dZ1[r];
    const rowOff = r * NUM_FEATURES_24;
    for (let c = 0; c < NUM_FEATURES_24; c++) grad[off + rowOff + c] += dz * x[c];
  }
  off += MLP_H1 * NUM_FEATURES_24;
  for (let r = 0; r < MLP_H1; r++) grad[off + r] += dZ1[r];
  off += MLP_H1;

  // mlp2W & mlp2B
  for (let r = 0; r < MLP_H2; r++) {
    const dz = dZ2[r];
    const rowOff = r * MLP_H1;
    for (let c = 0; c < MLP_H1; c++) grad[off + rowOff + c] += dz * h1[c];
  }
  off += MLP_H2 * MLP_H1;
  for (let r = 0; r < MLP_H2; r++) grad[off + r] += dZ2[r];
  off += MLP_H2;

  // mlpOutW & mlpOutB
  for (let i = 0; i < MLP_H2; i++) grad[off + i] += dLogit * h2[i];
  off += MLP_H2;
  grad[off++] += dLogit;

  // 4. Two-Tower MiniLM projection backprop
  if (cache.hasTower && cache.itemRaw && cache.userRaw && cache.itemProj && cache.userProj && cache.itemNorm && cache.userNorm && itemEmb384 && userCentroid384) {
    const scale = dLogit * TOWER_LOGIT_SCALE;
    const invINorm = 1 / cache.itemNorm;
    const invUNorm = 1 / cache.userNorm;
    const dot = cache.towerDot;
    const towerWOff = off;
    const towerBOff = off + TOWER_DIM * EMB_IN_DIM;

    for (let r = 0; r < TOWER_DIM; r++) {
      // d(dot(p_i, p_u)) / d(raw_i[r]) = (p_u[r] - dot * p_i[r]) / ||raw_i||
      const dRawI = scale * (cache.userProj[r] - dot * cache.itemProj[r]) * invINorm;
      const dRawU = scale * (cache.itemProj[r] - dot * cache.userProj[r]) * invUNorm;
      const dPreI = dRawI * (1 - cache.itemRaw[r] * cache.itemRaw[r]);
      const dPreU = dRawU * (1 - cache.userRaw[r] * cache.userRaw[r]);
      grad[towerBOff + r] += dPreI + dPreU;
      const rowOff = towerWOff + r * EMB_IN_DIM;
      for (let c = 0; c < EMB_IN_DIM; c++) {
        grad[rowOff + c] += dPreI * itemEmb384[c] + dPreU * userCentroid384[c];
      }
    }
  }
}

export function selectBestProjectedCluster(
  w: WideDeepFMWeights,
  itemEmb: ArrayLike<number> | null | undefined,
  clusters: number[][],
  projectedClusters: Float32Array[],
  fallbackCentroid: number[] | null,
): number[] | null {
  if (!itemEmb || itemEmb.length < EMB_IN_DIM || !clusters.length || !projectedClusters.length) {
    return fallbackCentroid;
  }
  const itemProj = projectEmbedding(w, itemEmb);
  let bestIdx = -1;
  let bestDot = -Infinity;
  const count = Math.min(clusters.length, projectedClusters.length);
  for (let i = 0; i < count; i++) {
    const pc = projectedClusters[i];
    let dot = 0;
    for (let d = 0; d < pc.length; d++) dot += itemProj[d] * pc[d];
    if (dot > bestDot) {
      bestDot = dot;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? clusters[bestIdx] : fallbackCentroid;
}

const WIDE_END = NUM_FEATURES_24 + 1;
const FM_END = WIDE_END + NUM_FEATURES_24 * FM_RANK;
const MLP_END = FM_END + MLP_H1 * NUM_FEATURES_24 + MLP_H1 + MLP_H2 * MLP_H1 + MLP_H2 + MLP_H2 + 1;

export function applyAdamWStep(
  w: WideDeepFMWeights,
  adam: AdamState,
  grad: Float32Array,
  priorW: WideDeepFMWeights,
  lr = 0.015,
  priorLambda = 0.02,
): WideDeepFMWeights {
  // Global gradient norm clipping for stability
  let normSq = 0;
  for (let i = 0; i < grad.length; i++) normSq += grad[i] * grad[i];
  const norm = Math.sqrt(normSq);
  const clipScale = norm > MAX_GRAD_NORM ? MAX_GRAD_NORM / norm : 1;

  const params = flattenWeights(w);
  const prior = flattenWeights(priorW);

  adam.step += 1;
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  const bc1 = 1 - Math.pow(beta1, adam.step);
  const bc2 = 1 - Math.pow(beta2, adam.step);

  for (let i = 0; i < TOTAL_V2_PARAMS; i++) {
    // True decoupled AdamW: keep prior decay out of moment estimates m/v.
    const g = grad[i] * clipScale;
    const m = beta1 * adam.m[i] + (1 - beta1) * g;
    const v = beta2 * adam.v[i] + (1 - beta2) * g * g;
    adam.m[i] = m;
    adam.v[i] = v;
    const mHat = m / bc1;
    const vHat = v / bc2;
    let lrScale = 1.0;
    let decayScale = 1.0;
    if (i < WIDE_END) {
      lrScale = 1.0;
      decayScale = 1.0;
    } else if (i < FM_END) {
      lrScale = 0.85;
      decayScale = 1.0;
    } else if (i < MLP_END) {
      lrScale = 0.65;
      decayScale = 1.0;
    } else {
      lrScale = 0.25;
      decayScale = 1.5;
    }
    params[i] = clamp(
      params[i] - (lr * lrScale) * (mHat / (Math.sqrt(vHat) + eps) + (priorLambda * decayScale) * (params[i] - prior[i])),
      -4.5,
      4.5,
    );
  }

  return unflattenWeights(params);
}

export const PROVIDER_FEATURE_INDICES = [0,2,5,6,17,18,19,20] as const;
export function withoutProviderFeatures(features:Float32Array):Float32Array {
  const copy=new Float32Array(features);
  for(const index of PROVIDER_FEATURE_INDICES) copy[index]=0;
  return copy;
}

/** Train one pointwise BCE example (optionally paired with a negative for joint BPR ranking loss). */
export function trainStepV2(
  w: WideDeepFMWeights,
  adam: AdamState,
  priorW: WideDeepFMWeights,
  batch: Array<{
    features: Float32Array;
    label: 0 | 1;
    weight: number;
    itemEmb?: ArrayLike<number> | null;
    userCentroid?: ArrayLike<number> | null;
  }>,
  pairs: Array<{
    posFeatures: Float32Array;
    negFeatures: Float32Array;
    weight: number;
    posEmb?: ArrayLike<number> | null;
    negEmb?: ArrayLike<number> | null;
    userCentroid?: ArrayLike<number> | null;
    negUserCentroid?: ArrayLike<number> | null;
  }> = [],
  lr = 0.015,
  priorLambda = 0.02,
  providerDropout = 0.25,
): WideDeepFMWeights {
  if (!batch.length && !pairs.length) return w;
  const random=mulberry32(adam.step+9173);
  const drop=()=>random()<Math.max(0,Math.min(1,providerDropout));
  const grad = new Float32Array(TOTAL_V2_PARAMS);
  const denom = Math.max(1, batch.length + pairs.length);

  for (const ex of batch) {
    const features=drop()?withoutProviderFeatures(ex.features):ex.features;
    const out = forwardV2(w, features, ex.itemEmb, ex.userCentroid);
    const dLogit = ((out.prob - ex.label) * ex.weight) / denom;
    accumulateGradients(w, dLogit, out.cache, grad, ex.itemEmb, ex.userCentroid);
  }

  // Pairwise BPR loss: -log(sigmoid(logit_pos - logit_neg))
  for (const pair of pairs) {
    const masked=drop();
    const negUser = pair.negUserCentroid !== undefined ? pair.negUserCentroid : pair.userCentroid;
    const pos = forwardV2(w, masked?withoutProviderFeatures(pair.posFeatures):pair.posFeatures, pair.posEmb, pair.userCentroid);
    const neg = forwardV2(w, masked?withoutProviderFeatures(pair.negFeatures):pair.negFeatures, pair.negEmb, negUser);
    const diffProb = sigmoid(pos.logit - neg.logit);
    const dDiff = (-(1 - diffProb) * pair.weight) / denom;
    accumulateGradients(w, dDiff, pos.cache, grad, pair.posEmb, pair.userCentroid);
    accumulateGradients(w, -dDiff, neg.cache, grad, pair.negEmb, negUser);
  }

  return applyAdamWStep(w, adam, grad, priorW, lr, priorLambda);
}
