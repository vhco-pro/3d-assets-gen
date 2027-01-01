import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiTokensFromEnv, ConfigError, loadConfig, workosFromEnv } from "./config.ts";

const TOKEN = "ZGV2LXRva2VuLW5vdC1mb3ItcHJvZHVjdGlvbi0wMDA";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cfg-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
function write(text: string): string {
  const p = join(dir, "config.yaml");
  writeFileSync(p, text);
  return p;
}

test("defaults fill everything but the token", () => {
  const c = loadConfig(write(`token: ${TOKEN}\n`));
  expect(c).toEqual({
    listen: "0.0.0.0:8790",
    comfyuiUrl: "http://host.docker.internal:8188",
    dataDir: "/data",
    comfyInputDir: "/comfy/input",
    comfyOutputDir: "/comfy/output",
    token: TOKEN,
    retentionDays: 7,
    limits: { batchJobs: 25, batchImageBytes: 200 * 1024 * 1024, unfinishedJobs: 100 },
  });
});

test("every key can be set", () => {
  const c = loadConfig(write([
    "listen: 127.0.0.1:9000", "comfyui_url: http://127.0.0.1:8189", "data_dir: /tmp/d",
    "comfy_input_dir: /tmp/i", "comfy_output_dir: /tmp/o", `token: ${TOKEN}`,
    "retention_days: 14", "limits:", "  batch_jobs: 5", "  batch_image_bytes: 1000", "  unfinished_jobs: 7", "",
  ].join("\n")));
  expect(c.retentionDays).toBe(14);
  expect(c.listen).toBe("127.0.0.1:9000");
  expect(c.limits).toEqual({ batchJobs: 5, batchImageBytes: 1000, unfinishedJobs: 7 });
});

test("unknown keys, bad types and short tokens are refused", () => {
  expect(() => loadConfig(write(`token: ${TOKEN}\nextra: 1\n`))).toThrow(ConfigError);
  expect(() => loadConfig(write(`token: ${TOKEN}\nlimits:\n  batch_jobs: lots\n`))).toThrow(ConfigError);
  expect(() => loadConfig(write(`token: ${TOKEN}\nlimits:\n  other: 1\n`))).toThrow(ConfigError);
  expect(() => loadConfig(write("token: dev-token-not-for-production\n"))).toThrow(/43/);
  expect(() => loadConfig(write(`token: "${TOKEN.slice(0, 42)}"\n`))).toThrow(ConfigError);
  expect(() => loadConfig(write("listen: 1\n"))).toThrow(ConfigError);
});

test("WorkOS mode requires a complete configuration and an exact HTTPS callback", () => {
  const env = {
    WORKOS_CLIENT_ID: "client_example",
    WORKOS_REDIRECT_URI: "https://studio.example.com/api/auth/workos/callback",
    WORKOS_SESSION_SECRET: TOKEN,
    WORKOS_ALLOWED_EMAILS: "OWNER@example.com, friend@example.com, owner@example.com",
  };
  expect(workosFromEnv({})).toBeUndefined();
  expect(workosFromEnv(env)?.allowedEmails).toEqual(["owner@example.com", "friend@example.com"]);
  for (const key of Object.keys(env)) expect(() => workosFromEnv({ ...env, [key]: "" })).toThrow(ConfigError);
  for (const uri of ["http://studio.example.com/api/auth/workos/callback", "https://studio.example.com/other",
    "https://user@studio.example.com/api/auth/workos/callback", "https://studio.example.com/api/auth/workos/callback?test=1"]) {
    expect(() => workosFromEnv({ ...env, WORKOS_REDIRECT_URI: uri })).toThrow(ConfigError);
  }
  expect(() => workosFromEnv({ ...env, WORKOS_ALLOWED_EMAILS: "owner@example.com,*@*" })).toThrow(ConfigError);
});

test("api_tokens in config.yaml and ASSET_STUDIO_API_TOKENS validate and deduplicate tokens", () => {
  const apiTokenA = "A".repeat(43);
  const apiTokenB = "B".repeat(43);
  const cfg = loadConfig(write([
    `token: ${TOKEN}`,
    "api_tokens:",
    `  - ${apiTokenA}`,
    `  - ${apiTokenB}`,
    `  - ${apiTokenA}`,
    "",
  ].join("\n")));
  expect(cfg.apiTokens).toEqual([apiTokenA, apiTokenB]);
  expect(() => loadConfig(write(`token: ${TOKEN}\napi_tokens: ${apiTokenA}\n`))).toThrow(ConfigError);
  expect(() => loadConfig(write(`token: ${TOKEN}\napi_tokens:\n  - too-short\n`))).toThrow(ConfigError);

  expect(apiTokensFromEnv({})).toEqual([]);
  expect(apiTokensFromEnv({ ASSET_STUDIO_API_TOKENS: "" })).toEqual([]);
  expect(apiTokensFromEnv({ ASSET_STUDIO_API_TOKENS: ` ${apiTokenA} , ${apiTokenB}, ${apiTokenA} ` })).toEqual([apiTokenA, apiTokenB]);
  expect(() => apiTokensFromEnv({ ASSET_STUDIO_API_TOKENS: `${apiTokenA},short` })).toThrow(ConfigError);
});
