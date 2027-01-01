// Desktop first-run configuration, ComfyUI Desktop detection and browser launch helpers.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { loadConfig, type Config } from "./config.ts";

export interface DetectedComfyDirs {
  inputDir: string;
  outputDir: string;
  detected: boolean;
}

export interface DesktopConfigResult {
  config: Config;
  configPath: string;
  created: boolean;
  comfyDetected: boolean;
}

export function defaultDesktopDir(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir(), platform = process.platform): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return join(localAppData, "AssetStudio");
  }
  return join(home, ".asset-studio");
}

export function detectComfyDirs(
  fallbackRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
  platform = process.platform,
): DetectedComfyDirs {
  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    candidates.push(
      join(localAppData, "Comfy-Desktop", "ComfyUI-Shared"),
      join(home, "Documents", "ComfyUI"),
    );
  }
  for (const base of candidates) {
    const inputDir = join(base, "input");
    const outputDir = join(base, "output");
    if (existsSync(inputDir) && existsSync(outputDir)) {
      return { inputDir, outputDir, detected: true };
    }
  }
  return {
    inputDir: join(fallbackRoot, "comfy", "input"),
    outputDir: join(fallbackRoot, "comfy", "output"),
    detected: false,
  };
}

export function ensureDesktopConfig(opts: {
  configPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  platform?: NodeJS.Platform;
} = {}): DesktopConfigResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const baseDir = opts.configPath ? dirname(opts.configPath) : defaultDesktopDir(env, home, platform);
  const configPath = opts.configPath ?? join(baseDir, "config.yaml");

  let created = false;
  let comfyDetected = false;
  if (!existsSync(configPath)) {
    const comfy = detectComfyDirs(baseDir, env, home, platform);
    comfyDetected = comfy.detected;
    const token = randomBytes(32).toString("base64url");
    const yaml = [
      "# Asset Studio desktop configuration.",
      "# Edit comfyui_url and the comfy_*_dir paths if ComfyUI runs on another port, folder or PC.",
      stringify({
        listen: "127.0.0.1:8790",
        comfyui_url: "http://127.0.0.1:8188",
        data_dir: join(baseDir, "data"),
        comfy_input_dir: comfy.inputDir,
        comfy_output_dir: comfy.outputDir,
        token,
      }),
    ].join("\n");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, yaml, { encoding: "utf8", mode: 0o600 });
    created = true;
  }

  const config = loadConfig(configPath);
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.comfyInputDir, { recursive: true });
  mkdirSync(config.comfyOutputDir, { recursive: true });
  return { config, configPath, created, comfyDetected };
}

export function localUrlForListen(listen: string): string {
  const i = listen.lastIndexOf(":");
  const host = i > 0 ? listen.slice(0, i) : "127.0.0.1";
  const port = i > 0 ? listen.slice(i + 1) : "8790";
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${displayHost}:${port}`;
}

export async function isAlreadyRunning(listen: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const base = localUrlForListen(listen);
  try {
    const res = await fetchImpl(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = (await res.json()) as { comfyui?: unknown };
    return typeof body.comfyui === "string" ? base : null;
  } catch {
    return null;
  }
}

export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  const cmd = platform === "win32"
    ? ["cmd", "/c", "start", "", url]
    : platform === "darwin"
      ? ["open", url]
      : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // Non-fatal: the URL is still printed in the terminal.
  }
}
