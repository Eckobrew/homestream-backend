import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);

/** Input seeking with video copying retains the preceding keyframe. */
export function copySeekOrigin(output: string, requestedSeconds: number): number | undefined {
  try {
    const packet = JSON.parse(output).packets?.[0];
    const origin = Number(packet?.pts_time);
    return packet?.flags?.includes('K') && Number.isFinite(origin) && origin >= 0 &&
      origin <= requestedSeconds && requestedSeconds - origin <= 120 ? origin : undefined;
  } catch { return undefined; }
}

export async function probeCopySeekOrigin(file: string, requestedSeconds: number, observe?: (child: ChildProcess) => void, inputHeaders?: string): Promise<number | undefined> {
  try {
    const args = ['-v', 'error', '-read_intervals', `${requestedSeconds}%+#1`,
      '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'json'];
    if (inputHeaders) args.push('-headers', inputHeaders);
    args.push(file);
    const pending = execute('ffprobe', args,
      { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128_000 });
    observe?.(pending.child);
    const { stdout } = await pending;
    return copySeekOrigin(stdout, requestedSeconds);
  } catch { return undefined; }
}
