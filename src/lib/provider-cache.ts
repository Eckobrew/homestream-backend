import { observeRecommendation } from './recommendation-observability';
import { createHash, randomUUID } from 'node:crypto';
import { stateDatabase, dataDirectory } from '@/state/database';

export type Provider = 'tmdb' | 'trakt' | 'wikidata' | 'mdblist';
type Priority = 'background' | 'interactive';
interface Policy { daily: number; reserve: number; windowMs: number; windowLimit: number; concurrent: number; }
export interface ProviderRequest {
  provider: Provider; credential: string; resource: string; ttlMs: number; timeoutMs: number;
  priority?: Priority; cachePolicy?: 'http' | 'application'; fetch: () => Promise<Response>;
}
const inflight = new Map<string, Promise<unknown>>();
const retention = new WeakMap<object,number>();
export const providerRetainUntil=(value:unknown)=>value!==null&&typeof value==='object'?retention.get(value):undefined;
function retain(value:unknown,until:number){if(value!==null&&typeof value==='object')retention.set(value,until);}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function policy(provider: Provider): Policy {
  const raw = Number(process.env[`${provider.toUpperCase()}_DAILY_REQUEST_BUDGET`] || (provider === 'tmdb' ? 5000 : provider === 'wikidata' ? 200 : 1000));
  const daily = Number.isSafeInteger(raw) && raw >= 0 ? Math.min(raw, provider === 'mdblist' ? 1000 : Infinity) : 0;
  return { daily, reserve: Math.ceil(daily * 0.15), windowMs: provider === 'tmdb' ? 1000 : 300000,
    windowLimit: provider === 'tmdb' ? 10 : provider === 'wikidata' ? 60 : 900, concurrent: provider === 'tmdb' ? 6 : 3 };
}
const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (initialized.has(db)) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS provider_responses (
      key TEXT PRIMARY KEY, provider TEXT NOT NULL, identity TEXT NOT NULL, value TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS provider_response_expiry ON provider_responses(expires);
    CREATE TABLE IF NOT EXISTS provider_usage (
      identity TEXT NOT NULL, bucket TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(identity,bucket));
    CREATE TABLE IF NOT EXISTS provider_control (
      identity TEXT PRIMARY KEY, cooldown INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS provider_leases (
      key TEXT PRIMARY KEY, identity TEXT NOT NULL, token TEXT NOT NULL, expires INTEGER NOT NULL);`);
  initialized.add(db);
  return db;
}
function claim(key: string, identity: string, rules: Policy, priority: Priority, leaseMs: number) {
  const db = database(), now = Date.now(), day = `day:${new Date(now).toISOString().slice(0,10)}`;
  const window = `window:${Math.floor(now / rules.windowMs)*rules.windowMs}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM provider_leases WHERE expires<=?').run(now);
    const cooldown = db.prepare('SELECT cooldown FROM provider_control WHERE identity=?').get(identity) as {cooldown:number} | undefined;
    const lease = db.prepare('SELECT 1 FROM provider_leases WHERE key=?').get(key);
    const count = db.prepare('SELECT COUNT(*) AS n FROM provider_leases WHERE identity=?').get(identity) as {n:number};
    const used = (bucket: string) => (db.prepare('SELECT used FROM provider_usage WHERE identity=? AND bucket=?').get(identity,bucket) as {used:number} | undefined)?.used || 0;
    let state: 'claimed' | 'wait' | 'blocked' = 'claimed';
    if (db.prepare('SELECT 1 FROM provider_responses WHERE key=? AND expires>?').get(key,now)) state = 'wait';
    else if ((cooldown?.cooldown || 0) > now || used(day) >= rules.daily - (priority === 'background' ? rules.reserve : 0)) state = 'blocked';
    else if (lease || count.n >= rules.concurrent - (priority === 'background' ? 1 : 0) || used(window) >= rules.windowLimit - (priority === 'background' ? Math.ceil(rules.windowLimit*0.15) : 0)) state = 'wait';
    const token = randomUUID();
    if (state === 'claimed') {
      db.prepare('INSERT INTO provider_leases VALUES(?,?,?,?)').run(key,identity,token,now+leaseMs);
      for (const bucket of [day,window]) db.prepare('INSERT INTO provider_usage VALUES(?,?,1) ON CONFLICT(identity,bucket) DO UPDATE SET used=used+1').run(identity,bucket);
    }
    db.exec('COMMIT'); return {state,token};
  } catch(error) { db.exec('ROLLBACK'); throw error; }
}
function cached<T>(key: string): {value:T|null} | undefined {
  const row = database().prepare('SELECT value,expires FROM provider_responses WHERE key=? AND expires>?').get(key,Date.now()) as {value:string;expires:number} | undefined;
  if(!row)return;
  const value=JSON.parse(row.value) as T|null;retain(value,row.expires);return {value};
}
function retryAt(response: Response, now: number) {
  const raw = response.headers.get('retry-after');
  const delay = raw && /^\d+$/.test(raw) ? Number(raw)*1000 : raw ? Date.parse(raw)-now : 60000;
  return now + Math.max(1000,Number.isFinite(delay) ? delay : 60000);
}
async function request<T>(options: ProviderRequest, identity: string, key: string): Promise<T|null> {
  const rules=policy(options.provider), deadline=Date.now()+options.timeoutMs;
  let waitMs=50;
  while (Date.now() < deadline) {
    const hit=cached<T>(key); if(hit) return hit.value;
    const reservation=claim(key,identity,rules,options.priority || 'background',options.timeoutMs+5000);
    if(reservation.state==='blocked') return null;
    if(reservation.state==='wait') { await pause(waitMs); waitMs=Math.min(250,waitMs+50); continue; }
    try {
      const response=await options.fetch();
      const now=Date.now(), control=response.headers.get('cache-control') || '';
      if(response.status===429 || response.status===503) {
        const until=retryAt(response,now);
        database().prepare('INSERT INTO provider_control VALUES(?,?) ON CONFLICT(identity) DO UPDATE SET cooldown=MAX(cooldown,excluded.cooldown)').run(identity,until);
      }
      let value:T|null=null;
      if(response.ok) value=await response.json() as T;
      else await response.body?.cancel();
      // Failed lookups are briefly cached to prevent mount/retry storms, never mistaken for metadata.
      const appPolicy = options.cachePolicy === 'application' && (options.provider==='wikidata'||options.provider==='mdblist');
      const maxTtl = appPolicy ? 7 * 86400000 : 86400000;
      let ttl=response.ok ? Math.min(options.ttlMs,maxTtl) : 30000;
      if (!appPolicy) {
        const ages=[...control.matchAll(/(?:^|,)\s*(?:s-maxage|max-age)=(\d+)/gi)].map(match=>Number(match[1])*1000);
        if(ages.length) ttl=Math.min(ttl,...ages)-Math.max(0,Number(response.headers.get('age') || 0))*1000;
        const expires=Date.parse(response.headers.get('expires') || '');
        if(Number.isFinite(expires)) ttl=Math.min(ttl,expires-now);
      }
      const forbidden = appPolicy ? /\bno-store\b/i.test(control) : /\b(no-store|no-cache|private)\b/i.test(control);
      retain(value, forbidden ? now : now+Math.max(0,ttl));
      if(!forbidden && ttl>0) {
        const db=database();
        db.prepare(`INSERT INTO provider_responses SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM provider_leases WHERE key=? AND token=?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires`).run(key,options.provider,identity,JSON.stringify(value),now+ttl,key,reservation.token);
        db.prepare('DELETE FROM provider_responses WHERE expires<=?').run(now);
        // The cache holds only fetched app resources, with a bounded instance-wide footprint.
        db.prepare('DELETE FROM provider_responses WHERE key IN (SELECT key FROM provider_responses ORDER BY expires DESC LIMIT -1 OFFSET 10000)').run();
        db.prepare("DELETE FROM provider_usage WHERE bucket LIKE 'day:%' AND bucket<?").run(`day:${new Date(now-7*86400000).toISOString().slice(0,10)}`);
        db.prepare("DELETE FROM provider_usage WHERE identity=? AND bucket LIKE 'window:%' AND bucket<>?").run(identity,`window:${Math.floor(now/rules.windowMs)*rules.windowMs}`);
      }
      return value;
    } catch { return null; }
    finally { database().prepare('DELETE FROM provider_leases WHERE key=? AND token=?').run(key,reservation.token); }
  }
  return null;
}
/** Credentials/resources are hashed before storage; leases and budgets are shared across worker/API processes. */
export async function providerJson<T>(options: ProviderRequest): Promise<T|null> {
  const identity=hash(`${options.provider}:${options.credential.trim()}`), key=hash(`${identity}:${options.resource}`);
  const localKey=`${dataDirectory()}:${key}`;
  const current=inflight.get(localKey); if(current) return current as Promise<T|null>;
  const started=performance.now();
  const wasCached=Boolean(database().prepare('SELECT 1 FROM provider_responses WHERE key=? AND expires>?').get(key,Date.now()));
  const task=request<T>(options,identity,key);
  inflight.set(localKey,task);
  try { const value=await task;observeRecommendation(`provider:${options.provider}`,wasCached?'cache-hit':value===null?'unavailable':'cache-miss',performance.now()-started);return value; } finally { if(inflight.get(localKey)===task) inflight.delete(localKey); }
}
export function providerBudget(provider: Provider, credential: string) {
  const rules=policy(provider), identity=hash(`${provider}:${credential.trim()}`), bucket=`day:${new Date(Date.now()).toISOString().slice(0,10)}`;
  const used=(database().prepare('SELECT used FROM provider_usage WHERE identity=? AND bucket=?').get(identity,bucket) as {used:number}|undefined)?.used || 0;
  return {budget:rules.daily,used,remaining:Math.max(0,rules.daily-used),interactiveReserve:rules.reserve};
}

export function pruneProviderCache() {
  const db=database(),now=Date.now();
  db.prepare('DELETE FROM provider_responses WHERE expires<=?').run(now);
  db.prepare('DELETE FROM provider_leases WHERE expires<=?').run(now);
  db.prepare('DELETE FROM provider_control WHERE cooldown<=?').run(now);
  db.prepare("DELETE FROM provider_usage WHERE bucket LIKE 'day:%' AND bucket<?").run(`day:${new Date(now-7*86400000).toISOString().slice(0,10)}`);
  db.prepare("DELETE FROM provider_usage WHERE bucket LIKE 'window:%' AND CAST(substr(bucket,8) AS INTEGER)<?").run(now-7*86400000);
}
