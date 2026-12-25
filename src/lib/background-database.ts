import { assertStateTransactionsClosed } from '@/state/database';
import { log } from '@/log';

/** Check both sides of an await, even when a task catches its own database error. */
export async function backgroundDatabaseTask<T>(stage: string, action: () => T | Promise<T>): Promise<T> {
  try {
    const result = action();
    try { assertStateTransactionsClosed(stage); }
    catch (error) {
      void Promise.resolve(result).catch(() => {});
      throw error;
    }
    const value = await result;
    assertStateTransactionsClosed(stage);
    // Give the API a real writer-free interval; resolved promises alone only
    // yield microtasks and can let a busy worker immediately reclaim the lock.
    await new Promise(resolve => setTimeout(resolve, 25));
    return value;
  } catch (error) {
    log.error('Background database task failed', { stage }, error);
    throw error;
  } finally {
    try { assertStateTransactionsClosed(stage); }
    catch (error) {
      log.error('Background task left an unfinished transaction', { stage });
      throw error;
    }
  }
}
