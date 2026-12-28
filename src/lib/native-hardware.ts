import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HwAccelMode } from './media-settings';
import { join } from 'node:path';
import { dataDirectory } from '../state/database';

const run = promisify(execFile);

export const hardwareEncoders = {
  vaapi: 'h264_vaapi',
  qsv: 'h264_qsv',
  nvenc: 'h264_nvenc',
  videotoolbox: 'h264_videotoolbox',
} as const;

export type HardwareMode = Exclude<HwAccelMode, 'none' | 'auto'>;

export function hardwareDeviceArgs(encoder: string, vaapiDevice: string): string[] {
  return encoder === hardwareEncoders.vaapi
    ? ['-init_hw_device', `vaapi=hs:${vaapiDevice || '/dev/dri/renderD128'}`, '-filter_hw_device', 'hs']
    : [];
}

export function hardwareVideoFilters(encoder: string): string[] {
  return encoder === hardwareEncoders.vaapi ? ['format=nv12', 'hwupload'] : [];
}

export const SOFTWARE_HDR_TONE_MAPPING = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

/** Vulkan shaders can tone-map HDR even when fixed-function Main10 decode/VPP is absent. */
export function gpuHdrToneMappingFilter(cacheFile: string): string {
  const escaped = cacheFile.replace(/'/g, "'\\''");
  return `libplacebo=tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=nv12:peak_detect=0:shader_cache='${escaped}'`;
}

const hdrProbeCache = new Map<string, { expires: number; result: Promise<string> }>();
type HdrProbe = (args: string[]) => Promise<unknown>;
export async function getNativeHdrToneMapping(device: string, acceleration: string, probe?: HdrProbe): Promise<string> {
  if (acceleration !== 'vaapi') return SOFTWARE_HDR_TONE_MAPPING;
  const key = JSON.stringify([device, dataDirectory()]);
  const cached = !probe && hdrProbeCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = (async () => {
    try {
      const directory = join(dataDirectory(), 'hdr-shaders');
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const filter = gpuHdrToneMappingFilter(join(directory, 'tonemap.cache'));
      const args = ['-nostdin', '-v', 'error', ...hardwareDeviceArgs('h264_vaapi', device),
        '-f', 'lavfi', '-i', 'color=size=64x48:rate=24,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
        '-vf', [filter, ...hardwareVideoFilters('h264_vaapi')].join(','),
        '-c:v', 'h264_vaapi', '-b:v', '2M', '-frames:v', '2', '-f', 'null', '-'];
      if (probe) await probe(args);
      else await run('ffmpeg', args, { timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
      return filter;
    } catch { return SOFTWARE_HDR_TONE_MAPPING; }
  })();
  if (!probe) { if (hdrProbeCache.size > 8) hdrProbeCache.clear(); hdrProbeCache.set(key, { expires: Date.now() + 10 * 60000, result }); }
  return result;
}

/** Use bitrate-based modes when a maximum bitrate is configured. CQP/ICQ ignore VBV caps. */
export function hardwareRateControlArgs(encoder: string, maxMbps: number): string[] {
  const target = `${Math.max(0.1, maxMbps * 0.8)}M`;
  if (encoder === 'h264_vaapi') return ['-rc_mode', 'VBR', '-b:v', target];
  if (encoder === 'h264_nvenc') return ['-rc', 'vbr', '-cq', '21', '-b:v', target];
  if (encoder === 'h264_qsv' || encoder === 'h264_videotoolbox') return ['-b:v', target];
  return [];
}

const cache = new Map<string, { expires: number; result: Promise<HardwareMode[]> }>();

export function getNativeHardwareAcceleration(vaapiDevice: string): Promise<HardwareMode[]> {
  const cached = cache.get(vaapiDevice);
  if (cached && cached.expires > Date.now()) return cached.result;
  const modes = Object.keys(hardwareEncoders) as HardwareMode[];
  const result = Promise.all(modes.map(async mode => {
    const encoder = hardwareEncoders[mode];
    const filters = hardwareVideoFilters(encoder);
    try {
      await run('ffmpeg', [
        '-nostdin', '-v', 'error', ...hardwareDeviceArgs(encoder, vaapiDevice),
        '-f', 'lavfi', '-i', 'color=size=320x180:rate=24',
        ...(filters.length ? ['-vf', filters.join(',')] : []),
        '-c:v', encoder, '-b:v', '2M', '-frames:v', '4', '-f', 'null', '-',
      ], { timeout: 4000, maxBuffer: 64 * 1024 });
      return mode;
    } catch {
      return null;
    }
  })).then(results => results.filter((mode): mode is HardwareMode => mode !== null));
  cache.clear();
  cache.set(vaapiDevice, { expires: Date.now() + 60_000, result });
  return result;
}

/** Use the selected working hardware encoder for file/torrent/offline MP4 output. */
export async function prepareHardwareEncoding(args: string[], settings: import('./media-settings').MediaEngineSettings): Promise<string[]> {
  const codecIndex = args.indexOf('-c:v');
  if (codecIndex < 0 || args[codecIndex + 1] !== 'libx264' || settings.hwAccel === 'none') return args;
  const supported = await getNativeHardwareAcceleration(settings.vaapiDevice);
  const mode = settings.hwAccel === 'auto' ? supported[0] : supported.find(mode => mode === settings.hwAccel);
  if (!mode) return args;
  const encoder = hardwareEncoders[mode];
  const result = [...hardwareDeviceArgs(encoder, settings.vaapiDevice)];
  let videoFilter = '';
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (['-preset', '-crf', '-pix_fmt'].includes(option)) { index++; continue; }
    if (option === '-vf') { videoFilter = args[++index]; continue; }
    if (option === '-c:v') { result.push(option, encoder); index++; continue; }
    result.push(option);
  }
  // All options precede the output destination, including MP4's pipe:1 target.
  const output = result.pop()!;
  const filters = [videoFilter, ...hardwareVideoFilters(encoder)].filter(Boolean);
  if (filters.length) result.push('-vf', filters.join(','));
  result.push(...hardwareRateControlArgs(encoder, settings.maxTranscodeBitrateMbps || 20));
  result.push('-maxrate', `${settings.maxTranscodeBitrateMbps || 20}M`, '-bufsize', `${(settings.maxTranscodeBitrateMbps || 20) * 2}M`, output);
  return result;
}

let fontStatus: { expires: number; result: Promise<{ ready: boolean; font?: string }> } | undefined;
export function getNativeSubtitleFontStatus(): Promise<{ ready: boolean; font?: string }> {
  if (fontStatus && fontStatus.expires > Date.now()) return fontStatus.result;
  const result = run('fc-match', ['--format', '%{family}\n%{file}', 'sans-serif'], { timeout: 4000, maxBuffer: 8192 })
    .then(({ stdout }) => {
      const [font, file] = stdout.trim().split('\n');
      return { ready: Boolean(file && fs.existsSync(file)), font };
    }).catch(() => ({ ready: false }));
  fontStatus = { expires: Date.now() + 60000, result };
  return result;
}
