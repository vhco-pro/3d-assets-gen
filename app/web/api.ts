// The page's only data boundary: typed calls to /api with explicit error handling.
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type JobState = "pending" | "submitted" | "done" | "failed" | "cancelled";

export interface Job {
  id: string;
  batchId: string;
  batchDeleteAt?: string | null;
  position: number;
  kind: "prompt" | "image";
  prompt: string | null;
  upload: string | null;
  engine: string;
  faces: number;
  tex: number | null;
  style: boolean;
  seed: number;
  state: JobState;
  running: boolean;
  queuePosition: number | null;
  error: string | null;
  createdAt: number;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  sharedStyle: string | null;
  sourceReady: boolean;
  direction?: string;
  speechLine?: number;
  speechTake?: number;
  speechLines?: number;
}

export interface Health {
  version: string;
  commit: string;
  comfyui: "reachable" | "offline" | "incompatible";
  comfyuiVersion: string | null;
  speech?: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    if (isRecord(body) && typeof body.error === "string") return body.error;
  } catch {
    // not JSON
  }
  return `The server answered ${String(res.status)}.`;
}

async function call(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(path, { ...init, credentials: "same-origin", ...(signal ? { signal } : {}) });
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res));
  return res;
}

function parseJob(v: unknown): Job {
  if (!isRecord(v) || typeof v.id !== "string" || typeof v.state !== "string") throw new ApiError(0, "Unexpected job data from the server.");
  return v as unknown as Job;
}

export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const body: unknown = await (await call("/api/health", {}, signal)).json();
  if (!isRecord(body) || typeof body.comfyui !== "string") throw new ApiError(0, "Unexpected health data.");
  return body as unknown as Health;
}

export async function fetchJobs(signal?: AbortSignal, media: "model" | "speech" = "model"): Promise<Job[]> {
  const body: unknown = await (await call(media === "speech" ? "/api/jobs?media=speech" : "/api/jobs", {}, signal)).json();
  if (!isRecord(body) || !Array.isArray(body.jobs)) throw new ApiError(0, "Unexpected job list from the server.");
  return body.jobs.map(parseJob);
}

export async function submitSpeech(batch: { id: string; lines: string[]; direction: string; takes: number }): Promise<void> {
  const { id, ...fields } = batch;
  await call("/api/batches", {
    method: "POST",
    headers: { "content-type": "application/json", "x-batch-id": id },
    body: JSON.stringify({ kind: "speech", ...fields }),
  });
}

export async function downloadVoiceBatch({ id, jobs }: { id: string; jobs: string[] }): Promise<void> {
  const res = await call(`/api/batches/${id}/voice-export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobs }),
  });
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `voice-${id.slice(0, 8)}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

export async function fetchSession(signal?: AbortSignal): Promise<{ signedIn: boolean; workos: boolean }> {
  const body: unknown = await (await call("/api/session", {}, signal)).json();
  if (!isRecord(body) || typeof body.signedIn !== "boolean") throw new ApiError(0, "Unexpected session data.");
  return { signedIn: body.signedIn, workos: body.method === "workos" };
}

export async function signIn(token: string): Promise<void> {
  await call("/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
}

export interface PresetsInput {
  faces: number;
  tex: number;
  sharedStyle?: string | null;
  variants: number;
  style: boolean;
  seed: number | null;
}

export async function submitPrompts(prompts: string[], presets: PresetsInput): Promise<number> {
  const res = await call("/api/batches", {
    method: "POST",
    headers: { "content-type": "application/json", "x-batch-id": crypto.randomUUID() },
    body: JSON.stringify({ kind: "prompt", prompts, presets }),
  });
  return countJobs(await res.json());
}

export async function submitImages(files: File[], presets: PresetsInput): Promise<number> {
  const form = new FormData();
  form.set("presets", JSON.stringify(presets));
  for (const f of files) form.append("images", f, f.name);
  const res = await call("/api/batches", { method: "POST", headers: { "x-batch-id": crypto.randomUUID() }, body: form });
  return countJobs(await res.json());
}

function countJobs(body: unknown): number {
  if (isRecord(body) && isRecord(body.batch) && Array.isArray(body.batch.jobs)) return body.batch.jobs.length;
  return 0;
}

export async function jobAction(id: string, action: "cancel" | "retry"): Promise<void> {
  await call(`/api/jobs/${id}/${action}`, { method: "POST" });
}

export async function deleteJob(id: string): Promise<void> {
  await call(`/api/jobs/${id}`, { method: "DELETE" });
}

export async function startExport(ids: string[]): Promise<string> {
  const res = await call("/api/exports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jobs: ids }) });
  const body: unknown = await res.json();
  if (!isRecord(body) || typeof body.url !== "string") throw new ApiError(0, "Unexpected export answer.");
  return body.url;
}

/** The server's VAPID public key, base64url. */
export async function fetchPushKey(): Promise<string> {
  const body: unknown = await (await call("/api/push/key")).json();
  if (!isRecord(body) || typeof body.publicKey !== "string") throw new ApiError(0, "Unexpected push key answer.");
  return body.publicKey;
}

/** Saves the browser's push subscription on the server (an upsert by endpoint). */
export async function postPushSubscription(subscription: PushSubscriptionJSON): Promise<void> {
  await call("/api/push/subscriptions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(subscription) });
}

export async function deletePushSubscription(endpoint: string): Promise<void> {
  await call("/api/push/subscriptions", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint }) });
}

/** A 15-minute signed path for the asset's GLB that Scene Viewer can fetch without the session cookie. */
export async function fetchArLink(id: string, signal?: AbortSignal): Promise<string> {
  const body: unknown = await (await call(`/api/assets/${id}/ar-link`, {}, signal)).json();
  if (!isRecord(body) || typeof body.url !== "string") throw new ApiError(0, "Unexpected AR link answer.");
  return body.url;
}

export interface BatchFile {
  name: string;
  url: string;
}

function parseBatchFiles(value: unknown): BatchFile[] {
  if (!Array.isArray(value)) throw new ApiError(0, "Unexpected batch file list.");
  return (value as unknown[]).map((file) => {
    if (!isRecord(file) || typeof file.name !== "string" || typeof file.url !== "string") {
      throw new ApiError(0, "Unexpected batch file.");
    }
    return { name: file.name, url: file.url };
  });
}

export async function batchDownloadParts(id: string): Promise<BatchFile[]> {
  const body: unknown = await (await call(`/api/batches/${id}/download`)).json();
  return parseBatchFiles(isRecord(body) ? body.parts : null);
}

export async function startVerifiedTransfer(id: string): Promise<{ id: string; files: BatchFile[] }> {
  const body: unknown = await (await call(`/api/batches/${id}/transfer`, { method: "POST" })).json();
  if (!isRecord(body) || typeof body.id !== "string") throw new ApiError(0, "Unexpected batch verification session.");
  return { id: body.id, files: parseBatchFiles(body.files) };
}

export async function fetchBatchFile(url: string): Promise<ReadableStream<Uint8Array>> {
  const result = await call(url, { cache: "no-store" });
  if (!result.body) throw new ApiError(0, "A batch file could not be downloaded.");
  return result.body;
}

export async function submitBatchChecksums(id: string, transferId: string, files: { name: string; sha256: string }[]): Promise<void> {
  const res = await call(`/api/batches/${id}/receipt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: transferId, files }),
  });
  await res.json();
}

export async function cancelBatchDeletion(id: string): Promise<void> {
  await call(`/api/batches/${id}/receipt`, { method: "DELETE" });
}

export interface Settings {
  version: string;
  commit: string;
  platform: string;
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

export interface SettingsPatch {
  comfyuiUrl: string;
  comfyInputDir: string;
  comfyOutputDir: string;
  retentionDays: number;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function fetchSettings(signal?: AbortSignal): Promise<Settings> {
  const body: unknown = await (await call("/api/settings", { cache: "no-store" }, signal)).json();
  if (!isRecord(body) || typeof body.comfyuiUrl !== "string") throw new ApiError(0, "Unexpected settings response.");
  return body as unknown as Settings;
}

export async function saveSettings(patch: SettingsPatch): Promise<Settings> {
  const body: unknown = await (await call("/api/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })).json();
  if (!isRecord(body) || typeof body.comfyuiUrl !== "string") throw new ApiError(0, "Unexpected settings response.");
  return body as unknown as Settings;
}

export async function fetchTokens(signal?: AbortSignal): Promise<ApiToken[]> {
  const body: unknown = await (await call("/api/tokens", { cache: "no-store" }, signal)).json();
  if (!isRecord(body) || !Array.isArray(body.tokens)) throw new ApiError(0, "Unexpected token list.");
  return body.tokens as ApiToken[];
}

export async function createToken(name: string): Promise<{ token: string; record: ApiToken }> {
  const body: unknown = await (await call("/api/tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  })).json();
  if (!isRecord(body) || typeof body.token !== "string" || !isRecord(body.record)) {
    throw new ApiError(0, "Unexpected token creation response.");
  }
  return body as unknown as { token: string; record: ApiToken };
}

export async function revokeToken(id: string): Promise<void> {
  await call(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
}
