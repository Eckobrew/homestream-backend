import fs from 'node:fs';
import path from 'node:path';

/** Only reap orphaned FFmpeg HLS writers in HomeStream's dedicated output tree. */
export async function cleanupOrphanedTranscodes(root: string): Promise<number> {
  if (!fs.existsSync('/proc')) return 0;
  const jobs: Array<{ pid: number; start: string }> = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[1]) !== 1) continue;
      const args = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (path.basename(args[0] || '') !== 'ffmpeg' || !args.includes('hls')) continue;
      const output = args.at(-1) || '';
      const relative = path.relative(path.resolve(root), path.resolve(output));
      if (!/^[a-f0-9]{16,24}\/master\.m3u8$/.test(relative)) continue;
      process.kill(Number(entry), 'SIGTERM');
      jobs.push({ pid: Number(entry), start: fields[19] });
    } catch { /* Process exited, or belongs to a different service account. */ }
  }
  if (!jobs.length) return 0;
  const alive = (job: { pid: number; start: string }) => {
    try {
      const stat = fs.readFileSync(`/proc/${job.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[19] === job.start && fields[0] !== 'Z';
    } catch { return false; }
  };
  const deadline = Date.now() + 3000;
  while (jobs.some(alive) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  for (const job of jobs.filter(alive)) { try { process.kill(job.pid, 'SIGKILL'); } catch {} }
  return jobs.length;
}
