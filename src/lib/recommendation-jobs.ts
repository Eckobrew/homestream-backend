import { randomUUID } from 'node:crypto';
import { stateDatabase, stateTransaction } from '@/state/database';
import type { HomeResponse } from '@/public-api';
const initialized = new WeakSet<ReturnType<typeof stateDatabase>>();
function database() {
  const db = stateDatabase();
  if (initialized.has(db)) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS recommendation_jobs (
    id TEXT PRIMARY KEY, profile TEXT NOT NULL, headers TEXT NOT NULL, state TEXT NOT NULL,
    lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    available INTEGER NOT NULL, result TEXT, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS recommendation_jobs_ready ON recommendation_jobs(state,available);
    CREATE INDEX IF NOT EXISTS recommendation_jobs_retention ON recommendation_jobs(state,created);`);
  initialized.add(db);
  return db;
}
export function enqueueFeedBuild(profile: string, headers: Record<string,string>): string {
  const db = database(), encoded = JSON.stringify(headers), now = Date.now();
  return stateTransaction(db, () => {
    const existing = db.prepare("SELECT id FROM recommendation_jobs WHERE profile=? AND headers=? AND state IN ('queued','running') AND attempts<3 LIMIT 1").get(profile, encoded) as {id:string} | undefined;
    const id = existing?.id || randomUUID();
    if (!existing) db.prepare("INSERT INTO recommendation_jobs(id,profile,headers,state,available,created) VALUES(?,?,?,'queued',?,?)").run(id,profile,encoded,now,now);
    return id;
  });
}
export function readFeedBuild(id: string): HomeResponse | undefined {
  const row = database().prepare('SELECT state,result FROM recommendation_jobs WHERE id=?').get(id) as {state:string;result:string|null} | undefined;
  if (row?.state === 'failed') throw new Error('Recommendation build failed');
  return row?.result ? JSON.parse(row.result) as HomeResponse : undefined;
}
export function claimFeedBuild() {
  const now = Date.now(), lease = randomUUID();
  database().prepare("UPDATE recommendation_jobs SET state='failed' WHERE state='running' AND attempts>=3 AND lease_until<?").run(now);
  return database().prepare(`UPDATE recommendation_jobs SET state='running',lease=?,lease_until=?,attempts=attempts+1
    WHERE id=(SELECT id FROM recommendation_jobs WHERE attempts<3 AND available<=? AND
    (state='queued' OR (state='running' AND lease_until<?)) ORDER BY created LIMIT 1)
    RETURNING id,profile,headers,lease,attempts`).get(lease,now+120000,now,now) as {id:string;profile:string;headers:string;lease:string;attempts:number} | undefined;
}
export function finishFeedBuild(id: string, lease: string, result?: HomeResponse) {
  database().prepare(`UPDATE recommendation_jobs SET state=?,result=?,available=?,lease_until=0 WHERE id=? AND lease=? AND state='running'`)
    .run(result ? 'done' : 'queued',result ? JSON.stringify(result) : null,Date.now()+10000,id,lease);
  database().prepare("UPDATE recommendation_jobs SET state='failed' WHERE attempts>=3 AND (state='queued' OR (state='running' AND lease_until<?))").run(Date.now());
  database().prepare("DELETE FROM recommendation_jobs WHERE state IN ('done','failed') AND created<?").run(Date.now()-86400000);
}

export function renewFeedBuild(id: string, lease: string) {
  database().prepare("UPDATE recommendation_jobs SET lease_until=? WHERE id=? AND lease=? AND state='running'").run(Date.now()+120000,id,lease);
}

/** Prepared feeds are reused on new visits; refresh work never blocks a usable prior build. */
export function latestFeedBuild(profile: string, headers: Record<string,string>, maxAge = 86400000): HomeResponse | undefined {
  const row=database().prepare("SELECT result FROM recommendation_jobs WHERE profile=? AND headers=? AND state='done' AND created>? ORDER BY created DESC LIMIT 1")
    .get(profile,JSON.stringify(headers),Date.now()-maxAge) as {result:string} | undefined;
  return row ? JSON.parse(row.result) as HomeResponse : undefined;
}
