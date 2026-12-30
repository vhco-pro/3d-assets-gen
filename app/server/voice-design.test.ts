import { expect, test } from "bun:test";
import { compileVoiceDesign, sanitizeDialogue, speechSeed } from "./voice-design.ts";

test("structured instructions have fixed field order, explicit language and known defaults", () => {
  const request = {
    kind: "speech", text: "Hello.", takes: 2, language: "jApAnEsE",
    voice_identity: { accent: "soft Japanese", timbre: "warm baritone", gender: "male" },
    delivery_and_intonation: { pace: "slow", volume_projection: "soft", emotion: "suspicious" },
    generation_tuning: { seed: 4294967295, top_p: 1, max_new_tokens: 2048 },
    output: { sample_rate: 48000 },
  };
  expect(compileVoiceDesign(request)).toEqual({
    settings: {
      mode: "design", language: "Japanese",
      compiled_instruct: "Voice identity: gender male; timbre warm baritone; accent soft Japanese. Delivery: emotion suspicious; pace slow; volume projection soft.",
      generation_tuning: { top_p: 1, max_new_tokens: 2048 },
      sample_rate: 48000,
    },
    requestedSeed: 4294967295,
  });
  expect(speechSeed(4294967295, 1)).toBe(0);
  expect(compileVoiceDesign({ text: "Hello.", language: "English", direction: "Hold the pause." }).settings.compiled_instruct).toBe("Hold the pause.");
  expect(sanitizeDialogue("Come (quietly [now]) with me. [breath]")).toBe("Come with me.");
  expect(sanitizeDialogue("(sighs) [breath]")).toBe("");
  expect(sanitizeDialogue("Hello,  again.")).toBe("Hello,  again.");
});

test("rejects malformed, unsupported and out-of-range controls", () => {
  for (const fields of [
    { mode: "clone" }, { language: "Auto" }, { output: { sample_rate: 44100 } },
    { voice_identity: { speaker: "Ryan" } }, { voice_identity: { arbitrary: "x" } },
    { generation_tuning: { top_p: 0 } }, { generation_tuning: { seed: 4294967296 } },
    { generation_tuning: { top_k: 50.5 } }, { generation_tuning: { max_new_tokens: 2049 } },
    { persist_as_character: { enabled: true } }, { voice_identity: null },
  ]) {
    expect(() => compileVoiceDesign({ text: "Hello.", direction: "Quiet.", ...fields })).toThrow();
  }
});
