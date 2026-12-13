import { syncNetflixStreamProgress } from '@/lib/netflix-import';
import { closeStateDatabases } from '@/state/database';

const profileId = process.argv[2];
const limitArg = process.argv[3];
const maxAgeArg = process.argv[4];
if (!profileId) {
  console.error('Usage: node dist/sync-netflix-progress.js <profileId> [continueWatchingLimit=20] [maxAgeDays=365]');
  process.exit(1);
}
try {
  const result = await syncNetflixStreamProgress(profileId, {
    continueWatchingLimit: limitArg !== undefined ? Number(limitArg) : 20,
    continueWatchingMaxAgeDays: maxAgeArg !== undefined ? Number(maxAgeArg) : 365,
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  closeStateDatabases();
}
