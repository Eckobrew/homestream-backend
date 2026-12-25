import { spawn } from 'node:child_process';

/** Bounded, cancellable low-priority tools shared by visual and audio analysis. */
export async function runAnalysisTool(command: string, args: string[], signal: AbortSignal, input?: Buffer,
  options: { timeout?: number; maxOutput?: number } = {}): Promise<{ stdout: Buffer; stderr: string }> {
  signal.throwIfAborted();
  const child = spawn('nice', ['-n', '15', command, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OMP_THREAD_LIMIT: '1' },
  });
  let size = 0, stderr = '', reason: Error | undefined;
  const chunks: Buffer[] = [];
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = (error: Error) => {
    reason ||= error;
    child.kill('SIGTERM');
    if (!force) { force = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000); force.unref(); }
  };
  const abort = () => stop(new Error('Media analysis cancelled'));
  const timeout = setTimeout(() => stop(new Error(`${command} analysis timed out`)), options.timeout ?? 180_000);
  signal.addEventListener('abort', abort, { once: true });
  child.stdin.on('error', () => { /* Tool exit is handled below. */ });
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > (options.maxOutput ?? 64 * 1024 * 1024)) stop(new Error('Media analysis output exceeded its limit'));
    else chunks.push(chunk);
  });
  child.stderr.on('data', chunk => { if (stderr.length < 2_000_000) stderr += chunk; });
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject); child.once('close', resolve);
  });
  child.stdin.end(input);
  if (signal.aborted) abort();
  try {
    const code = await finished;
    if (reason) throw reason;
    if (code !== 0) throw new Error(`${command} analysis failed: ${stderr.slice(-400)}`);
    return { stdout: Buffer.concat(chunks), stderr };
  } finally {
    clearTimeout(timeout); if (force) clearTimeout(force);
    signal.removeEventListener('abort', abort);
  }
}
