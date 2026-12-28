import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';

export interface HostTelemetrySnapshot {
  observedAt: number;
  cpuCount: number;
  cpuPercent: number;
  load1: number;
  load5: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  effectiveAvailableBytes?: number;
  memUsedPercent: number;
  swapUsedBytes: number;
  cpuPsiAvg10: number;
  memPsiAvg10: number;
}

export interface HostAdmissionDecision {
  allowed: boolean;
  tier: 'ml' | 'llm';
  source: 'proxmox-host' | 'local-fallback' | 'missing';
  reason: string;
  recommendedThreads: number;
  snapshot: HostTelemetrySnapshot | null;
  ageMs: number | null;
}

const DEFAULT_TELEMETRY_PATH = '/run/homestream/host-telemetry.json';
const MIB = 1024 * 1024;

function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function validSnapshot(raw: unknown): HostTelemetrySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const req = [
    'observedAt', 'cpuCount', 'cpuPercent', 'load1',
    'memTotalBytes', 'memAvailableBytes', 'memUsedPercent',
    'swapUsedBytes', 'cpuPsiAvg10', 'memPsiAvg10',
  ] as const;
  for (const key of req) {
    const v = obj[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  }
  if ((obj.cpuCount as number) < 1 || (obj.memTotalBytes as number) <= 0) return null;
  if ((obj.cpuPercent as number) > 100.5 || (obj.memUsedPercent as number) > 100.5) return null;
  const load5 = typeof obj.load5 === 'number' && Number.isFinite(obj.load5) && obj.load5 >= 0 ? obj.load5 : (obj.load1 as number);
  const eff = typeof obj.effectiveAvailableBytes === 'number' && Number.isFinite(obj.effectiveAvailableBytes) && obj.effectiveAvailableBytes >= 0
    ? obj.effectiveAvailableBytes
    : undefined;
  return {
    observedAt: obj.observedAt as number,
    cpuCount: Math.max(1, Math.round(obj.cpuCount as number)),
    cpuPercent: obj.cpuPercent as number,
    load1: obj.load1 as number,
    load5,
    memTotalBytes: obj.memTotalBytes as number,
    memAvailableBytes: obj.memAvailableBytes as number,
    ...(eff !== undefined ? { effectiveAvailableBytes: eff } : {}),
    memUsedPercent: obj.memUsedPercent as number,
    swapUsedBytes: obj.swapUsedBytes as number,
    cpuPsiAvg10: obj.cpuPsiAvg10 as number,
    memPsiAvg10: obj.memPsiAvg10 as number,
  };
}

function resolveTelemetryPath(fileOverride?: string): { path: string; explicit: boolean } {
  if (fileOverride) return { path: fileOverride, explicit: true };
  const envPath = process.env.HOMESTREAM_HOST_TELEMETRY_FILE?.trim();
  if (envPath) return { path: envPath, explicit: true };
  return { path: DEFAULT_TELEMETRY_PATH, explicit: false };
}

export function readHostTelemetry(
  _nowMs = Date.now(),
  fileOverride?: string,
): { snapshot: HostTelemetrySnapshot | null; path: string; explicit: boolean } {
  const { path, explicit } = resolveTelemetryPath(fileOverride);
  try {
    if (!existsSync(path)) return { snapshot: null, path, explicit };
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { snapshot: validSnapshot(parsed), path, explicit };
  } catch {
    return { snapshot: null, path, explicit };
  }
}

export function checkHostHeadroom(
  tier: 'ml' | 'llm',
  nowMs = Date.now(),
  options?: { telemetryFile?: string },
): HostAdmissionDecision {
  const maxAgeMs = envNum('HOMESTREAM_HOST_TELEMETRY_MAX_AGE_MS', 60_000);
  const { snapshot, explicit } = readHostTelemetry(nowMs, options?.telemetryFile);
  const ageMs = snapshot ? Math.max(0, nowMs - snapshot.observedAt) : null;
  const fresh = Boolean(snapshot && ageMs !== null && ageMs <= maxAgeMs);
  const requireHostTelemetry = tier === 'llm'
    ? process.env.RECOMMENDER_LLM_REQUIRE_HOST_TELEMETRY !== '0'
    : explicit;

  if (!fresh || !snapshot) {
    if (requireHostTelemetry) {
      return {
        allowed: false,
        tier,
        source: 'missing',
        reason: snapshot
          ? `Proxmox host telemetry stale (${Math.round((ageMs || 0) / 1000)}s old > ${Math.round(maxAgeMs / 1000)}s)`
          : 'Proxmox host telemetry missing (fail-closed)',
        recommendedThreads: 1,
        snapshot: snapshot || null,
        ageMs,
      };
    }
    const localFree = os.freemem();
    const localTotal = Math.max(1, os.totalmem());
    const localCores = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length || 1);
    const localLoad1 = os.loadavg()[0] || 0;
    const minFreeBytes = tier === 'llm' ? envNum('RECOMMENDER_LLM_MIN_HOST_FREE_RAM_MB', 6144) * MIB : 256 * MIB;
    if (localFree < minFreeBytes) {
      return {
        allowed: false,
        tier,
        source: 'local-fallback',
        reason: `Local free RAM too low (${Math.round(localFree / MIB)} MiB < ${Math.round(minFreeBytes / MIB)} MiB)`,
        recommendedThreads: 1,
        snapshot: null,
        ageMs: null,
      };
    }
    if (tier === 'llm' && localLoad1 / localCores > envNum('RECOMMENDER_LLM_MAX_HOST_LOAD_PER_CORE', 0.65)) {
      return {
        allowed: false,
        tier,
        source: 'local-fallback',
        reason: `Local load/core too high (${(localLoad1 / localCores).toFixed(2)})`,
        recommendedThreads: 1,
        snapshot: null,
        ageMs: null,
      };
    }
    const usedPct = (1 - localFree / localTotal) * 100;
    return {
      allowed: true,
      tier,
      source: 'local-fallback',
      reason: `Local fallback ok (${Math.round(localFree / MIB)} MiB free, ${usedPct.toFixed(0)}% used)`,
      recommendedThreads: Math.max(1, Math.min(2, Math.floor(localCores * 0.25))),
      snapshot: null,
      ageMs: null,
    };
  }

  const effectiveFree = snapshot.effectiveAvailableBytes ?? snapshot.memAvailableBytes;
  const loadPerCore = snapshot.load1 / snapshot.cpuCount;
  const recommendedThreads = Math.max(
    1,
    Math.min(4, Math.floor(((snapshot.cpuCount * Math.max(5, 100 - snapshot.cpuPercent)) / 100) * 0.4)),
  );

  if (tier === 'llm') {
    const maxCpu = envNum('RECOMMENDER_LLM_MAX_HOST_CPU_PCT', 55);
    const maxLoadPerCore = envNum('RECOMMENDER_LLM_MAX_HOST_LOAD_PER_CORE', 0.65);
    const minFreeMb = envNum('RECOMMENDER_LLM_MIN_HOST_FREE_RAM_MB', 6144);
    const maxMemPct = envNum('RECOMMENDER_LLM_MAX_HOST_MEM_PCT', 78);
    const maxSwapMb = envNum('RECOMMENDER_LLM_MAX_HOST_SWAP_MB', 512);
    const maxCpuPsi = envNum('RECOMMENDER_LLM_MAX_CPU_PSI', 10);
    const maxMemPsi = envNum('RECOMMENDER_LLM_MAX_MEM_PSI', 5);

    if (snapshot.cpuPercent > maxCpu) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host CPU ${snapshot.cpuPercent.toFixed(1)}% > ${maxCpu}%`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (loadPerCore > maxLoadPerCore) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host load/core ${loadPerCore.toFixed(2)} > ${maxLoadPerCore}`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (snapshot.cpuPsiAvg10 > maxCpuPsi) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host CPU PSI ${snapshot.cpuPsiAvg10.toFixed(1)} > ${maxCpuPsi}`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (effectiveFree < minFreeMb * MIB) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host free RAM ${Math.round(effectiveFree / MIB)} MiB < ${minFreeMb} MiB`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (snapshot.memUsedPercent > maxMemPct) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host RAM used ${snapshot.memUsedPercent.toFixed(1)}% > ${maxMemPct}%`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (snapshot.memPsiAvg10 > maxMemPsi) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host RAM PSI ${snapshot.memPsiAvg10.toFixed(1)} > ${maxMemPsi}`, recommendedThreads: 1, snapshot, ageMs };
    }
    if (snapshot.swapUsedBytes > maxSwapMb * MIB) {
      return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host swap used ${Math.round(snapshot.swapUsedBytes / MIB)} MiB > ${maxSwapMb} MiB`, recommendedThreads: 1, snapshot, ageMs };
    }
    return {
      allowed: true,
      tier,
      source: 'proxmox-host',
      reason: `Host headroom ok (CPU ${snapshot.cpuPercent.toFixed(1)}%, free ${Math.round(effectiveFree / MIB)} MiB)`,
      recommendedThreads,
      snapshot,
      ageMs,
    };
  }

  // tier === 'ml'
  const maxCpu = envNum('RECOMMENDER_ML_MAX_HOST_CPU_PCT', 75);
  const minFreeMb = envNum('RECOMMENDER_ML_MIN_HOST_FREE_RAM_MB', 2048);
  const maxMemPct = envNum('RECOMMENDER_ML_MAX_HOST_MEM_PCT', 86);
  const maxMemPsi = envNum('RECOMMENDER_ML_MAX_MEM_PSI', 10);

  if (snapshot.cpuPercent > maxCpu) {
    return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host CPU ${snapshot.cpuPercent.toFixed(1)}% > ${maxCpu}%`, recommendedThreads: 1, snapshot, ageMs };
  }
  if (effectiveFree < minFreeMb * MIB) {
    return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host free RAM ${Math.round(effectiveFree / MIB)} MiB < ${minFreeMb} MiB`, recommendedThreads: 1, snapshot, ageMs };
  }
  if (snapshot.memUsedPercent > maxMemPct) {
    return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host RAM used ${snapshot.memUsedPercent.toFixed(1)}% > ${maxMemPct}%`, recommendedThreads: 1, snapshot, ageMs };
  }
  if (snapshot.memPsiAvg10 > maxMemPsi) {
    return { allowed: false, tier, source: 'proxmox-host', reason: `Proxmox host RAM PSI ${snapshot.memPsiAvg10.toFixed(1)} > ${maxMemPsi}`, recommendedThreads: 1, snapshot, ageMs };
  }

  return {
    allowed: true,
    tier,
    source: 'proxmox-host',
    reason: `Host headroom ok (CPU ${snapshot.cpuPercent.toFixed(1)}%, free ${Math.round(effectiveFree / MIB)} MiB)`,
    recommendedThreads,
    snapshot,
    ageMs,
  };
}

export function hostGuardStatus(nowMs = Date.now()) {
  const ml = checkHostHeadroom('ml', nowMs);
  const llm = checkHostHeadroom('llm', nowMs);
  const { explicit } = readHostTelemetry(nowMs);
  return {
    telemetryConfigured: explicit || ml.source === 'proxmox-host',
    telemetryFresh: ml.source === 'proxmox-host',
    ageMs: ml.ageMs,
    snapshot: ml.snapshot,
    ml,
    llm,
  };
}
