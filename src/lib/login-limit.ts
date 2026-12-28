import { HttpRequest } from '@/http';
import { getClientIp } from './network';
import { peerIdentity } from '@/request-context';

const attempts = new Map<string, { count: number; expires: number }>();
/** Bound authentication attempts without trusting unconfigured proxy headers. */
export async function allowLogin(request: HttpRequest, options: { bucket?: string; countAttempt?: boolean } = {}): Promise<boolean> {
  const now = Date.now();
  for (const [key, value] of Array.from(attempts)) if (value.expires <= now) attempts.delete(key);
  const address = (await getClientIp(request)) || peerIdentity()?.socketIp || 'unknown-client';
  const key = `${options.bucket || 'login'}:${address}`;
  const value = attempts.get(key) || { count: 0, expires: now + 60000 };
  if (options.countAttempt === false) return value.count < 30 && (attempts.has(key) || attempts.size < 10000);
  if (!attempts.has(key) && attempts.size >= 10000) return false;
  value.count++;
  attempts.set(key, value);
  return value.count <= 30;
}
