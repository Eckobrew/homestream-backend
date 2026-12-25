import { spawn, type ChildProcess } from 'node:child_process';

// Chromaprint algorithm 2: 1365 samples per fingerprint at 11025 Hz.
// Fingerprints describe overlapping ~2.6 second audio windows.
export const FINGERPRINT_STEP = 1365 / 11025;
export const FINGERPRINT_CENTER = 1.3;
export const FINGERPRINT_VERSION = 'chromaprint-algorithm-2-v1';
export interface FingerprintMatch { startA: number; startB: number; lengthSec: number; confidence: number }

function bits(value: number): number {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Compare perceptual audio fingerprints; these are not cryptographic hashes. */
export function matchFingerprints(a: number[], b: number[], options: { minSeconds?: number; maxSeconds?: number } = {}): FingerprintMatch[] {
  const minFrames = Math.ceil((options.minSeconds ?? 8) / FINGERPRINT_STEP);
  const maxFrames = Math.ceil((options.maxSeconds ?? 180) / FINGERPRINT_STEP);
  if (a.length < minFrames || b.length < minFrames) return [];
  const votes = new Map<number, number>();
  // Two independent 16-bit bands nominate offsets, followed by full 32-bit
  // comparisons. Repetitive/silent fingerprints cannot dominate the index.
  for (const shift of [0, 16]) {
    const index = new Map<number, number[]>();
    for (let j = 0; j < b.length; j++) {
      const key = (b[j] >>> shift) & 65535;
      const positions = index.get(key) || [];
      if (positions.length < 33) positions.push(j);
      index.set(key, positions);
    }
    for (let i = 0; i < a.length; i++) {
      const positions = index.get((a[i] >>> shift) & 65535);
      if (!positions || positions.length > 32) continue;
      for (const j of positions) votes.set(j - i, (votes.get(j - i) || 0) + 1);
    }
  }
  const offsets = new Set<number>();
  for (const [offset, count] of [...votes].sort((x, y) => y[1] - x[1]).slice(0, 12)) {
    if (count < 6) continue;
    for (const delta of [-1, 0, 1]) offsets.add(offset + delta);
  }
  const found: FingerprintMatch[] = [];
  for (const offset of offsets) {
    const first = Math.max(0, -offset), last = Math.min(a.length, b.length - offset);
    const errors: number[] = [];
    for (let i = first; i < last; i++) errors.push(bits((a[i] ^ b[i + offset]) >>> 0));
    let start = -1, sum = 0;
    const window = 8;
    const save = (end: number) => {
      if (start < 0 || end - start < minFrames || end - start > maxFrames) return;
      const values = a.slice(first + start, first + end);
      if (new Set(values).size < Math.min(20, Math.floor(values.length / 3))) return;
      let error = 0, good = 0;
      for (let k = start; k < end; k++) { error += errors[k]; if (errors[k] <= 8) good++; }
      if (good / (end - start) < 0.9) return;
      found.push({ startA: (first + start) * FINGERPRINT_STEP + FINGERPRINT_CENTER,
        startB: (first + start + offset) * FINGERPRINT_STEP + FINGERPRINT_CENTER,
        lengthSec: (end - start) * FINGERPRINT_STEP,
        confidence: 1 - error / ((end - start) * 32) });
    };
    for (let k = 0; k <= errors.length; k++) {
      if (k < errors.length) sum += errors[k];
      if (k >= window) sum -= errors[k - window];
      if (k < window - 1) continue;
      const matches = k < errors.length && sum / window <= 5;
      if (matches && start < 0) start = k - window + 1;
      if (!matches && start >= 0) { save(Math.max(start, k - window + 1)); start = -1; }
    }
  }
  const result: FingerprintMatch[] = [];
  for (const match of found.sort((x, y) => (y.lengthSec * y.confidence) - (x.lengthSec * x.confidence))) {
    if (result.some(other => Math.abs(other.startA - match.startA) < 3 && Math.abs(other.startB - match.startB) < 3)) continue;
    result.push(match);
  }
  return result.slice(0, 8);
}

/** Audio decoding only, one CPU thread; the caller aborts when playback starts. */
export async function extractChromaprint(filePath: string, start: number, seconds: number, signal?: AbortSignal): Promise<number[]> {
  if (signal?.aborted) throw signal.reason;
  const processes: ChildProcess[] = [];
  let output = '', stderr = '', aborted = false;
  const terminate = () => {
    for (const child of processes) { try { child.kill('SIGTERM'); } catch {} }
    const force = setTimeout(() => { for (const child of processes) if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} } }, 2000);
    force.unref();
  };
  const abort = () => { aborted = true; terminate(); };
  const timeout = setTimeout(abort, 120_000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const decoder = spawn('nice', ['-n', '15', 'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-ss', String(start), '-i', filePath,
      '-t', String(seconds), '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '11025', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const printer = spawn('nice', ['-n', '15', 'fpcalc', '-format', 's16le', '-rate', '11025', '-channels', '1',
      '-algorithm', '2', '-length', String(seconds), '-raw', '-json', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    processes.push(decoder, printer);
    decoder.stdout.pipe(printer.stdin);
    printer.stdin.on('error', () => { /* Early tool exit is handled by its close status. */ });
    for (const child of processes) child.stderr?.on('data', chunk => { if (stderr.length < 4000) stderr += chunk; });
    printer.stdout.on('data', chunk => { output += chunk; if (output.length > 2_000_000) abort(); });
    const statuses = await Promise.all(processes.map(child => new Promise<number | null>((resolve, reject) => {
      child.once('error', error => { terminate(); reject(error); });
      child.once('close', resolve);
    })));
    if (aborted || signal?.aborted) throw new Error('Fingerprint extraction interrupted');
    // fpcalc can report EOF (3) after successfully emitting the final fingerprint.
    if (statuses[0] !== 0 || ![0, 3].includes(statuses[1] ?? -1)) throw new Error(`Chromaprint extraction failed: ${stderr.slice(0, 300)}`);
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed.fingerprint) || !parsed.fingerprint.every((v: unknown) => Number.isInteger(v) && Number(v) >= -2147483648 && Number(v) <= 4294967295)) throw new Error('Invalid Chromaprint output');
    return parsed.fingerprint.map((v: number) => v >>> 0);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    terminate();
  }
}
