export type TranscodeStopReason = 'viewer-stopped' | 'unused' | 'idle' | 'replaced' | 'shutdown' | 'request-failed' | 'stream-failed' | 'manual';
export type TranscodeLifecycleEvent = {
  at: number; sessionId: string; pid?: number;
  event: 'started' | 'stop-requested' | 'process-exited' | 'force-kill' | 'files-removed' | 'cleanup-failed';
  reason?: TranscodeStopReason; exitCode?: number | null; signal?: string | null;
};

/** In-memory ownership survives stop-before-registration races without depending on SQLite. */
export class TranscodeLifecycle {
  private readonly stopped = new Map<string, number>();
  private readonly preparing = new Map<string, Set<AbortController>>();
  private readonly allPreparing = new Set<AbortController>();
  private readonly events: TranscodeLifecycleEvent[] = [];
  private readonly terminating = new Map<string, TranscodeLifecycleEvent>();
  private key(profile: string, owner: string) { return JSON.stringify([profile, owner]); }
  private prune(now = Date.now()) {
    for (const [key, expiry] of this.stopped) if (expiry <= now) this.stopped.delete(key);
    while (this.stopped.size > 2048) this.stopped.delete(this.stopped.keys().next().value!);
  }
  begin(profile: string, owner?: string) {
    this.prune();
    const controller = new AbortController();
    const key = owner ? this.key(profile, owner) : undefined;
    if (key && this.stopped.has(key)) controller.abort(new Error('Playback session stopped'));
    if (key && !controller.signal.aborted) {
      const pending = this.preparing.get(key) || new Set<AbortController>();
      pending.add(controller); this.preparing.set(key, pending);
    }
    if (!controller.signal.aborted) this.allPreparing.add(controller);
    return {
      signal: controller.signal,
      cancel: () => controller.abort(new Error('Playback request cancelled')),
      dispose: () => {
        this.allPreparing.delete(controller);
        if (!key) return;
        const pending = this.preparing.get(key);
        pending?.delete(controller);
        if (!pending?.size) this.preparing.delete(key);
      },
    };
  }
  stop(profile: string, owner: string) {
    const key = this.key(profile, owner);
    this.stopped.delete(key); this.stopped.set(key, Date.now() + 30 * 60_000);
    this.prune();
    for (const controller of this.preparing.get(key) || []) controller.abort(new Error('Playback session stopped'));
  }
  cancelPreparations() {
    for (const controller of this.allPreparing) controller.abort(new Error('Media engine is shutting down'));
  }
  record(event: Omit<TranscodeLifecycleEvent, 'at'>) {
    const entry = { ...event, at: Date.now() };
    this.events.push(entry);
    if (this.events.length > 256) this.events.shift();
    if (event.event === 'stop-requested') this.terminating.set(event.sessionId, entry);
    if (event.event === 'files-removed' || event.event === 'cleanup-failed') this.terminating.delete(event.sessionId);
  }
  snapshot() {
    return {
      preparing: this.allPreparing.size,
      stopping: [...this.terminating.values()].map(event => ({ ...event })),
      recent: this.events.map(event => ({ ...event })),
    };
  }
}
