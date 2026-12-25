import { AsyncLocalStorage } from 'node:async_hooks';

type Cleanup = (failure?: unknown) => void;
type CleanupContext = { callbacks: Set<Cleanup>; failed: boolean; failure?: unknown };
const pending = new AsyncLocalStorage<CleanupContext>();

/** Late registrations after cancellation must also release their owned resource. */
export function onPlaybackRequestFailure(cleanup: Cleanup): void {
  const context = pending.getStore();
  if (context?.failed) { try { cleanup(context.failure); } catch { /* Preserve the original failure. */ } }
  else context?.callbacks.add(cleanup);
}

/** Includes response wrapping: ticket/profile/database failures can happen after FFmpeg starts. */
export function withPlaybackRequestCleanup(action: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  const context: CleanupContext = { callbacks: new Set(), failed: false };
  const cleanup = (failure?: unknown) => {
    context.failed = true; context.failure = failure;
    for (const stop of context.callbacks) { try { stop(failure); } catch { /* Keep cleaning other owned resources. */ } }
    context.callbacks.clear();
  };
  return pending.run(context, async () => {
    const abort = () => cleanup();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) cleanup();
    try {
      const response = await action();
      if (!response.ok || signal?.aborted) cleanup(response);
      return response;
    } catch (error) {
      cleanup(error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      context.callbacks.clear();
    }
  });
}
