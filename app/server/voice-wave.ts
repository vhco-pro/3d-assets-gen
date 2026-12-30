import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { assetDir } from "./files.ts";

export const VOICE_METADATA_FILE = "audio.json";

export interface VoiceWaveMetadata {
  sample_rate: 24000 | 48000;
  duration_sec: number;
}

export function readVoiceWaveMetadata(config: Config, id: string): VoiceWaveMetadata | null {
  try {
    return JSON.parse(readFileSync(join(assetDir(config, id), VOICE_METADATA_FILE), "utf8")) as VoiceWaveMetadata;
  } catch {
    return null;
  }
}

/** RIFF files can have optional chunks before the PCM samples. */
export function measureVoiceWave(bytes: Uint8Array): VoiceWaveMetadata | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645 || view.getUint32(4, true) + 8 !== bytes.length) {
    return null;
  }

  let rate = 0;
  let frameBytes = 0;
  let sampleBytes = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const kind = view.getUint32(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > bytes.length) return null;
    if (kind === 0x666d7420 && size >= 16) {
      if (view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1) return null;
      rate = view.getUint32(start + 4, true);
      frameBytes = view.getUint16(start + 12, true);
      const bits = view.getUint16(start + 14, true);
      if ((bits !== 16 && bits !== 24) || frameBytes !== bits / 8) return null;
    } else if (kind === 0x64617461) {
      sampleBytes = size;
    }
    offset = start + size + (size % 2);
  }

  if ((rate !== 24000 && rate !== 48000) || frameBytes === 0 || sampleBytes === 0 || sampleBytes % frameBytes !== 0) return null;
  return { sample_rate: rate, duration_sec: sampleBytes / frameBytes / rate };
}
