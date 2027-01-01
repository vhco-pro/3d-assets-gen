// Authenticated settings read/update route for the Settings GUI and API clients.
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import type { Config } from "./config.ts";
import { APP_COMMIT, APP_VERSION } from "./version.ts";

export interface SettingsView {
  version: string;
  commit: string;
  platform: NodeJS.Platform;
  authMode: "workos" | "token";
  listen: string;
  comfyuiUrl: string;
  comfyInputDir: string;
  comfyOutputDir: string;
  dataDir: string;
  retentionDays: number;
  configPath: string | null;
  configWritable: boolean;
  staticApiTokenCount: number;
}

function isWritable(path: string | undefined): boolean {
  if (!path) return false;
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function buildSettingsView(config: Config, configPath?: string): SettingsView {
  return {
    version: APP_VERSION,
    commit: APP_COMMIT,
    platform: process.platform,
    authMode: config.workos ? "workos" : "token",
    listen: config.listen,
    comfyuiUrl: config.comfyuiUrl,
    comfyInputDir: config.comfyInputDir,
    comfyOutputDir: config.comfyOutputDir,
    dataDir: config.dataDir,
    retentionDays: config.retentionDays,
    configPath: configPath ?? null,
    configWritable: isWritable(configPath),
    staticApiTokenCount: config.apiTokens?.length ?? 0,
  };
}

export async function updateSettings(
  req: Request,
  config: Config,
  configPath: string | undefined,
  onUpdate?: (config: Config) => void,
): Promise<Response> {
  if (!configPath || !isWritable(configPath)) {
    return Response.json(
      { error: "Settings are read-only in this deployment. Edit config.yaml on the host and restart Asset Studio." },
      { status: 403 },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(body)) return Response.json({ error: "Request body must be a JSON object." }, { status: 422 });

  const nextUrl = body.comfyuiUrl !== undefined ? body.comfyuiUrl : config.comfyuiUrl;
  const nextInput = body.comfyInputDir !== undefined ? body.comfyInputDir : config.comfyInputDir;
  const nextOutput = body.comfyOutputDir !== undefined ? body.comfyOutputDir : config.comfyOutputDir;
  const nextRetention = body.retentionDays !== undefined ? body.retentionDays : config.retentionDays;

  if (typeof nextUrl !== "string" || nextUrl.trim().length === 0) {
    return Response.json({ error: "comfyuiUrl must be a non-empty http:// or https:// URL." }, { status: 422 });
  }
  const parsedUrl = URL.parse(nextUrl.trim());
  if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
    return Response.json({ error: "comfyuiUrl must be a valid http:// or https:// URL." }, { status: 422 });
  }
  const cleanUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname.replace(/\/+$/, "")}`;

  if (typeof nextInput !== "string" || nextInput.trim().length === 0) {
    return Response.json({ error: "comfyInputDir must be a non-empty folder path." }, { status: 422 });
  }
  if (typeof nextOutput !== "string" || nextOutput.trim().length === 0) {
    return Response.json({ error: "comfyOutputDir must be a non-empty folder path." }, { status: 422 });
  }
  if (typeof nextRetention !== "number" || !Number.isSafeInteger(nextRetention) || nextRetention < 1 || nextRetention > 3650) {
    return Response.json({ error: "retentionDays must be a whole number between 1 and 3650." }, { status: 422 });
  }

  let doc: Record<string, unknown>;
  try {
    const raw: unknown = parse(readFileSync(configPath, "utf8"), { strict: true, uniqueKeys: true });
    if (!isRecord(raw)) throw new Error("config.yaml must be a mapping");
    doc = { ...raw };
  } catch (e) {
    return Response.json({ error: `Could not read ${configPath}: ${e instanceof Error ? e.message : String(e)}` }, { status: 500 });
  }

  doc.comfyui_url = cleanUrl;
  doc.comfy_input_dir = nextInput.trim();
  doc.comfy_output_dir = nextOutput.trim();
  doc.retention_days = nextRetention;

  try {
    mkdirSync(nextInput.trim(), { recursive: true });
    mkdirSync(nextOutput.trim(), { recursive: true });
    writeFileSync(configPath, stringify(doc), { encoding: "utf8" });
  } catch (e) {
    return Response.json({ error: `Could not save settings: ${e instanceof Error ? e.message : String(e)}` }, { status: 500 });
  }

  config.comfyuiUrl = cleanUrl;
  config.comfyInputDir = nextInput.trim();
  config.comfyOutputDir = nextOutput.trim();
  config.retentionDays = nextRetention;
  onUpdate?.(config);

  return Response.json(buildSettingsView(config, configPath), { headers: { "cache-control": "no-store" } });
}
