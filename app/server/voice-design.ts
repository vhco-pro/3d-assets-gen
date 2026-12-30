import { SPEECH_DIRECTION_LIMIT } from "../pipeline/speech.ts";

const LANGUAGES = ["Chinese", "English", "Japanese", "Korean", "German", "French", "Russian", "Portuguese", "Spanish", "Italian"];
const LEGACY_KEYS = ["kind", "text", "lines", "takes", "direction"];
const CONTROL_KEYS = ["mode", "language", "voice_identity", "delivery_and_intonation", "generation_tuning", "output", "persist_as_character"];

export interface VoiceDesignSettings {
  mode: "design";
  compiled_instruct: string;
  language: string;
  generation_tuning: Record<string, number>;
  sample_rate: 24000 | 48000;
}

export class VoiceDesignError extends Error {}

export function hasVoiceDesignControls(raw: Record<string, unknown>): boolean {
  return Object.keys(raw).some((key) => !LEGACY_KEYS.includes(key));
}

function fields(value: unknown, name: string, keys: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VoiceDesignError(`${name} must be an object.`);
  }
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new VoiceDesignError(`${name} contains an unsupported field.`);
  }
  return value as Record<string, unknown>;
}

function words(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new VoiceDesignError(`${name} must contain 1 to ${String(max)} characters.`);
  }
  return value.trim();
}

function option(value: unknown, name: string, choices: readonly string[]): string | undefined {
  const clean = words(value, name, 100);
  if (clean === undefined) return undefined;
  const match = choices.find((choice) => choice.toLowerCase() === clean.toLowerCase());
  if (!match) throw new VoiceDesignError(`${name} is not supported.`);
  return match;
}

function numeric(value: unknown, name: string, min: number, max: number, whole = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    throw new VoiceDesignError(`${name} is outside the supported range.`);
  }
  return value;
}

function sentence(heading: string, values: Record<string, string | undefined>): string {
  const parts = Object.entries(values).flatMap(([key, value]) => value === undefined ? [] : [`${key} ${value}`]);
  return parts.length === 0 ? "" : `${heading}: ${parts.join("; ")}.`;
}

export function sanitizeDialogue(text: string): string {
  const directions = /\[[^()[\]]*\]|\([^()[\]]*\)/g;
  let spoken = text;
  for (;;) {
    const next = spoken.replace(directions, " ");
    if (next === spoken) return spoken === text ? spoken.trim() : spoken.replace(/\s+/g, " ").trim();
    spoken = next;
  }
}

export function speechSeed(seed: number, position: number): number {
  return (seed + position) % (2 ** 32);
}

export function compileVoiceDesign(raw: Record<string, unknown>): { settings: VoiceDesignSettings; requestedSeed: number } {
  fields(raw, "Speech request", [...LEGACY_KEYS, ...CONTROL_KEYS]);
  if (raw.mode !== undefined && raw.mode !== "design") {
    throw new VoiceDesignError("Only VoiceDesign is configured.");
  }

  const identity = fields(raw.voice_identity, "voice_identity", ["age_group", "gender", "timbre", "accent", "speaker", "voice_id"]);
  if ("speaker" in identity || "voice_id" in identity) {
    throw new VoiceDesignError("Speaker presets and saved character voices are unavailable in design mode.");
  }
  const delivery = fields(raw.delivery_and_intonation, "delivery_and_intonation", ["emotion", "intensity", "pace", "pitch_contour", "volume_projection"]);
  const compiled = [
    sentence("Voice identity", {
      age: option(identity.age_group, "age_group", ["young adult", "middle-aged", "elderly"]),
      gender: option(identity.gender, "gender", ["male", "female", "neutral"]),
      timbre: words(identity.timbre, "timbre", 100),
      accent: words(identity.accent, "accent", 100),
    }),
    sentence("Delivery", {
      emotion: words(delivery.emotion, "emotion", 100),
      intensity: option(delivery.intensity, "intensity", ["subtle", "moderate", "intense"]),
      pace: option(delivery.pace, "pace", ["very slow", "slow", "conversational", "brisk", "rapid"]),
      "pitch contour": words(delivery.pitch_contour, "pitch_contour", 100),
      "volume projection": option(delivery.volume_projection, "volume_projection", ["whispered", "soft", "normal", "projected", "shouting"]),
    }),
  ].filter(Boolean).join(" ");
  const direction = typeof raw.direction === "string" && !raw.direction.trim() && raw.direction.length <= SPEECH_DIRECTION_LIMIT && compiled ? undefined : words(raw.direction, "direction", SPEECH_DIRECTION_LIMIT);
  const instruction = compiled || direction;
  if (!instruction) throw new VoiceDesignError("Describe the voice identity or delivery.");

  const tuning = fields(raw.generation_tuning, "generation_tuning", ["seed", "temperature", "top_p", "top_k", "repetition_penalty", "max_new_tokens"]);
  const output = fields(raw.output, "output", ["sample_rate"]);
  const rate = output.sample_rate === undefined ? 24000 : output.sample_rate;
  if (rate !== 24000 && rate !== 48000) throw new VoiceDesignError("sample_rate must be 24000 or 48000.");
  if (tuning.top_p === 0) throw new VoiceDesignError("top_p must be greater than zero.");
  const generationTuning = Object.fromEntries(Object.entries({
    temperature: numeric(tuning.temperature, "temperature", 0.1, 2),
    top_p: numeric(tuning.top_p, "top_p", 0, 1),
    top_k: numeric(tuning.top_k, "top_k", 0, 200, true),
    repetition_penalty: numeric(tuning.repetition_penalty, "repetition_penalty", 0.5, 2),
    max_new_tokens: numeric(tuning.max_new_tokens, "max_new_tokens", 1, 2048, true) ?? 384,
  }).filter((entry): entry is [string, number] => typeof entry[1] === "number"));

  const character = fields(raw.persist_as_character, "persist_as_character", ["enabled", "name", "emotion_tag"]);
  if (character.enabled !== undefined && character.enabled !== false) {
    throw new VoiceDesignError("Saving a character voice is not available.");
  }
  words(character.name, "name", 100);
  option(character.emotion_tag, "emotion_tag", ["neutral", "angry", "sad", "urgent"]);

  return {
    settings: { mode: "design", compiled_instruct: instruction, language: option(raw.language, "language", LANGUAGES) ?? "English",
      generation_tuning: generationTuning, sample_rate: rate },
    requestedSeed: numeric(tuning.seed, "seed", -1, 2 ** 32 - 1, true) ?? -1,
  };
}
