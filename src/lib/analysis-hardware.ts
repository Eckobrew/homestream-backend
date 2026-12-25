import fs from 'node:fs';
import { getMediaEngineSettings } from './media-settings';
import { runAnalysisTool } from './media-analysis-process';
import type { IdleAnalysis, VisualFile } from './visual-skips';

export interface AnalysisHardwarePlan {
  inputArgs: string[];
  scaleFilter: string;
  key: string;
  device: string;
}
const profiles = new Map<string, { expires: number; result: Promise<string[]> }>();
const disabled = new Map<string, number>();
const metrics = { hardwareJobs: 0, hardwareFrames: 0, softwareJobs: 0, softwareFrames: 0, fallbacks: 0 };
export function analysisHardwareMetrics() { return {...metrics}; }
export function recordAnalysisFrames(hardware: boolean, frames: number) {
  if (hardware) { metrics.hardwareJobs++; metrics.hardwareFrames += frames; }
  else { metrics.softwareJobs++; metrics.softwareFrames += frames; }
}
export function analysisCancelled(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /cancelled|aborted/i.test(error.message));
}

export function parseVaapiDecodeProfiles(output: string): string[] {
  return [...new Set([...output.matchAll(/(VAProfile\w+)\s*:\s*VAEntrypointVLD/g)].map(match => match[1]))];
}

/** Trust decoded pixel depth/profile, never just the presence of an encoder. */
export function createAnalysisHardwarePlan(file: Pick<VisualFile,'streams_json'>, decodeProfiles: string[], device: string): AnalysisHardwarePlan | null {
  let video: Record<string,unknown> | undefined;
  try { video = JSON.parse(file.streams_json || '[]').find((stream: Record<string,unknown>)=>stream.codec_type === 'video'); } catch { return null; }
  if (!video) return null;
  const width = Number(video.width), height = Number(video.height);
  if (![width,height].every(value=>Number.isInteger(value) && value >= 2 && value <= 8192)) return null;
  const codec = String(video.codec_name || '').toLowerCase();
  const pixels = String(video.pix_fmt || '');
  const profile = String(video.profile || '').toLowerCase().replace(/[\s_-]/g,'');
  const tenBit = /10/.test(pixels) || /10/.test(profile) || Number(video.bits_per_raw_sample) > 8 || (codec === 'vp9' && ['2','profile2'].includes(profile));
  if (pixels && !['yuv420p','yuvj420p','nv12','yuv420p10le','p010le',...(codec === 'mjpeg' ? ['yuv422p','yuvj422p'] : [])].includes(pixels)) return null;
  if (video.sample_aspect_ratio && !['1:1','0:1','N/A'].includes(String(video.sample_aspect_ratio))) return null;
  let required: string[] = [];
  switch (codec) {
    case 'h264':
      if (tenBit || (profile && !['baseline','constrainedbaseline','main','high'].includes(profile))) return null;
      required = profile.includes('baseline') ? ['VAProfileH264ConstrainedBaseline','VAProfileH264Baseline','VAProfileH264Main','VAProfileH264High']
        : profile === 'main' ? ['VAProfileH264Main','VAProfileH264High'] : ['VAProfileH264High'];
      break;
    case 'hevc':
      if (profile && !['main','main10','mainstillpicture'].includes(profile)) return null;
      required = [tenBit ? 'VAProfileHEVCMain10' : 'VAProfileHEVCMain']; break;
    case 'mpeg2video': if (!tenBit) required = profile === 'simple' ? ['VAProfileMPEG2Main','VAProfileMPEG2Simple'] : ['VAProfileMPEG2Main']; break;
    case 'vc1': case 'wmv3': if (!tenBit) required = profile === 'advanced' ? ['VAProfileVC1Advanced'] : profile === 'simple' ? ['VAProfileVC1Simple','VAProfileVC1Main','VAProfileVC1Advanced'] : ['VAProfileVC1Main','VAProfileVC1Advanced']; break;
    case 'vp8': if (!tenBit) required = ['VAProfileVP8Version0_3']; break;
    case 'mjpeg': if (!tenBit) required = ['VAProfileJPEGBaseline']; break;
    case 'vp9': if (!['1','profile1','3','profile3'].includes(profile)) required = [tenBit ? 'VAProfileVP9Profile2' : 'VAProfileVP9Profile0']; break;
    case 'av1': if (!profile || profile === 'main') required = ['VAProfileAV1Profile0']; break;
  }
  if (!required.some(value=>decodeProfiles.includes(value))) return null;
  return {
    device, key:JSON.stringify([device,codec,pixels,profile,tenBit,width,height]),
    inputArgs:['-init_hw_device',`vaapi=analysis:${device}`,'-filter_hw_device','analysis',
      '-hwaccel','vaapi','-hwaccel_device','analysis','-hwaccel_output_format','vaapi'],
    scaleFilter:'scale_vaapi=w=512:h=288:format=nv12:force_original_aspect_ratio=decrease:force_divisible_by=2,hwdownload,format=nv12',
  };
}

export async function getAnalysisHardwarePlan(file: Pick<VisualFile,'streams_json'>, run: IdleAnalysis): Promise<AnalysisHardwarePlan | null> {
  const settings = getMediaEngineSettings();
  if (!['auto','vaapi','qsv'].includes(settings.hwAccel)) return null;
  const device = settings.vaapiDevice || '/dev/dri/renderD128';
  if (process.platform !== 'linux' || !fs.existsSync(device)) return null;
  let cached = profiles.get(device);
  if (!cached || cached.expires < Date.now()) {
    const result = (async () => {
      try {
        const probe = await run(signal=>runAnalysisTool('vainfo',['--display','drm','--device',device],signal,undefined,{timeout:4000,maxOutput:64*1024}));
        return parseVaapiDecodeProfiles(`${probe.stdout}\n${probe.stderr}`);
      } catch (error) {
        if (analysisCancelled(error)) { profiles.delete(device); throw error; }
        return [];
      }
    })();
    cached = {expires:Date.now()+10*60_000,result}; profiles.set(device,cached);
  }
  const plan = createAnalysisHardwarePlan(file,await cached.result,device);
  return plan && (disabled.get(plan.key) || 0) <= Date.now() ? plan : null;
}

export function disableAnalysisHardware(plan: AnalysisHardwarePlan) {
  if (disabled.size > 64) disabled.clear();
  disabled.set(plan.key,Date.now()+10*60_000); metrics.fallbacks++;
}
