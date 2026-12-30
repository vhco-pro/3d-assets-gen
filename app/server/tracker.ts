// The tracker: one loop that does all work against ComfyUI's API. Each tick reads ComfyUI's version, then
// handles cancel requests, submits pending jobs, reconciles submitted jobs against the queue and history,
// and times out long runs. The rules are in the feature document's Design; tracker.test.ts holds them.
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { combineGraph, type JobGraphInput } from "../pipeline/combine.ts";
import { isUltra } from "../pipeline/presets.ts";
import { ComfyError, type ComfyClient, type HistoryEntry, type QueueSnapshot } from "./comfy.ts";
import type { Config } from "./config.ts";
import { assetDir, completeAsset, MIME, removeComfyFiles, speechAsset, uploadPath } from "./files.ts";
import { SPEECH_COMFY_LIMIT, SPEECH_NODE, SPEECH_REVISION, STRUCTURED_SPEECH_PROTOCOL } from "../pipeline/speech.ts";
import { deleteJob } from "./assets.ts";
import { sweepExpiredBatches } from "./retention.ts";
import type { ComfyState, TrackerView } from "./http.ts";
import { jobWithBatch, speechDesign, type JobRow, type QueueInfo } from "./jobs.ts";
import { measureVoiceWave, VOICE_METADATA_FILE } from "./voice-wave.ts";
import type { Store } from "./store.ts";

export const MIN_COMFY_VERSION = [0, 46, 2] as const;
export const POST_WINDOW_MS = 30_000;
export const RUN_TIMEOUT_MS = 15 * 60_000;
/** Ultra jobs take about 10.5 minutes on win-main, so they get twice the usual run limit. */
export const ULTRA_RUN_TIMEOUT_MS = 30 * 60_000;
const SPEECH_TIMEOUT_MS = 5 * 60_000;
const MAX_LOSSES = 3;
const MAX_SERVER_ERRORS = 3;
const TICK_MS = 2000;
const SWEEP_MS = 10 * 60_000;

export interface Faults {
  afterFirstFile?(): void;
  afterRename?(): void;
  afterDone?(): void;
}

export interface TrackerOptions {
  store: Store;
  config: Config;
  comfy: ComfyClient;
  now?: () => number;
  faults?: Faults;
  /** Called once when a job becomes done, only when its update changed the row (asset-studio-mobile, Notifications). */
  onDone?: (job: JobRow) => void;
}

export function compatible(version: string | null): boolean {
  if (!version) return false;
  const parts = version.split(/[.+-]/).slice(0, 3).map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < 3; i++) {
    const have = parts[i] ?? 0;
    const want = MIN_COMFY_VERSION[i] ?? 0;
    if (Number.isNaN(have)) return false;
    if (have !== want) return have > want;
  }
  return true;
}

class OutputsMissing extends Error {}

export class Tracker implements TrackerView {
  private readonly store: Store;
  private readonly config: Config;
  private readonly comfy: ComfyClient;
  private readonly now: () => number;
  private readonly faults: Faults;
  private readonly onDone: ((job: JobRow) => void) | undefined;
  private state: ComfyState = "offline";
  private version: string | null = null;
  private voiceProtocol = 0;
  private voiceProbeAt = Number.NEGATIVE_INFINITY;
  private snapshot: QueueSnapshot | null = null;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(opts: TrackerOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.comfy = opts.comfy;
    this.now = opts.now ?? Date.now;
    this.faults = opts.faults ?? {};
    this.onDone = opts.onDone;
  }

  health(): { comfyui: ComfyState; version: string | null } {
    return { comfyui: this.state, version: this.version };
  }

  speechReady(): boolean {
    return this.state === "reachable" && this.voiceProtocol > 0;
  }

  structuredSpeechReady(): boolean {
    return this.state === "reachable" && this.voiceProtocol === STRUCTURED_SPEECH_PROTOCOL;
  }

  /**
   * A small source image for an unfinished job: an image job's upload, or the 256-pixel thumbnail a prompt
   * job's graph writes, counted ready once its size held on two consecutive ticks (never half written).
   */
  sourcePreview(job: JobRow): string | null {
    if (job.media === "speech") return null;
    if (job.state !== "pending" && job.state !== "submitted") return null;
    if (job.kind === "image") {
      const upload = uploadPath(this.config, job);
      return existsSync(upload) ? upload : null;
    }
    const seen = this.thumbs.get(job.id);
    return seen && seen.stable && seen.attempt === job.prompt_id ? seen.path : null;
  }

  private readonly thumbs = new Map<string, { attempt: string; path: string; size: number; stable: boolean }>();

  /** Records each running prompt job's thumbnail size; called on every tick. */
  private watchThumbnails(): void {
    const live = new Set<string>();
    for (const job of this.jobs("state = 'submitted' AND j.media = 'model' AND j.kind = 'prompt' AND prompt_id IS NOT NULL")) {
      live.add(job.id);
      const dir = join(this.config.comfyOutputDir, job.id, job.prompt_id ?? "");
      const name = existsSync(dir) ? readdirSync(dir).filter((n) => /^thumb_\d+_\.png$/.test(n)).sort()[0] : undefined;
      if (!name) {
        this.thumbs.delete(job.id);
        continue;
      }
      const path = join(dir, name);
      const size = statSync(path).size;
      const before = this.thumbs.get(job.id);
      const stable = before?.attempt === job.prompt_id && before.path === path && before.size === size && size > 0;
      this.thumbs.set(job.id, { attempt: job.prompt_id ?? "", path, size, stable });
    }
    for (const id of this.thumbs.keys()) if (!live.has(id)) this.thumbs.delete(id);
  }

  queueInfo(promptId: string | null): QueueInfo | null {
    if (!promptId || !this.snapshot) return null;
    if (this.snapshot.running.includes(promptId)) return { running: true, position: null };
    const i = this.snapshot.pending.indexOf(promptId);
    return i >= 0 ? { running: false, position: i + 1 } : null;
  }

  start(): void {
    this.sweep({ atStart: true });
    this.timer = setInterval(() => {
      if (this.inFlight) return;
      this.inFlight = this.tick()
        .catch((e: unknown) => {
          console.error(`✗ Failed: tracker tick: ${e instanceof Error ? e.message : String(e)}`);
        })
        .finally(() => {
          this.inFlight = null;
        });
    }, TICK_MS);
    this.sweepTimer = setInterval(() => {
      if (this.inFlight) sweepExpiredBatches(this.store, this.config, this.now());
      else this.sweep();
    }, SWEEP_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = null;
    this.sweepTimer = null;
    await this.inFlight;
  }

  // ---- one tick -------------------------------------------------------------------------------------

  async tick(): Promise<void> {
    if (this.state === "offline" && this.now() < this.nextAttemptAt) return;
    let version: string | null;
    try {
      version = await this.comfy.version();
    } catch (e) {
      if (e instanceof ComfyError && e.kind !== "rejected") {
        this.wentOffline();
        return;
      }
      throw e;
    }
    this.backoffMs = 0;
    this.version = version;
    if (!compatible(version)) {
      this.state = "incompatible";
      return;
    }
    this.state = "reachable";
    try {
      this.snapshot = await this.comfy.queue();
      if (this.now() >= this.voiceProbeAt) {
        this.voiceProbeAt = this.now() + 10_000;
        this.voiceProtocol = await this.comfy.voiceProtocol(SPEECH_NODE).catch((error: unknown) => {
          if (error instanceof ComfyError) return 0;
          throw error;
        });
      }
      this.flagHunyuan();
      await this.handleCancels();
      this.removeHunyuan();
      await this.submitPending();
      this.snapshot = await this.comfy.queue();
      await this.reconcile();
      this.watchThumbnails();
      await this.timeouts();
    } catch (e) {
      if (e instanceof ComfyError && e.kind === "unreachable") {
        this.wentOffline();
        return;
      }
      throw e;
    }
  }

  private wentOffline(): void {
    this.state = "offline";
    this.voiceProtocol = 0;
    this.voiceProbeAt = Number.NEGATIVE_INFINITY;
    this.backoffMs = Math.min(this.backoffMs ? this.backoffMs * 2 : TICK_MS, 60_000);
    this.nextAttemptAt = this.now() + this.backoffMs;
  }

  private jobs(where: string, ...args: (string | number)[]): JobRow[] {
    return this.store.db.query(`${jobWithBatch} WHERE ${where} ORDER BY j.created_at, j.position`).all(...args) as JobRow[];
  }

  private inQueue(promptId: string): boolean {
    return !!this.snapshot && (this.snapshot.running.includes(promptId) || this.snapshot.pending.includes(promptId));
  }

  private update(id: string, expectState: string, set: string, args: (string | number | null)[] = []): boolean {
    return this.store.db.run(`UPDATE jobs SET ${set} WHERE id = ? AND state = ?`, [...args, id, expectState]).changes === 1;
  }

  private markCancelled(job: JobRow): void {
    this.update(job.id, job.state, "state = 'cancelled', cancel_requested = 0, finished_at = ?", [this.now()]);
  }

  private markFailed(job: JobRow, message: string): void {
    this.update(job.id, job.state, "state = 'failed', cancel_requested = 0, error = ?, finished_at = ?", [message, this.now()]);
  }

  /** A finished attempt's outcome: collect a success, record an error. Returns false when not finished. */
  private async settle(job: JobRow, entry: HistoryEntry | null): Promise<boolean> {
    if (!entry) return false;
    if (entry.status === "success") {
      try {
        await this.collect(job, entry);
      } catch (e) {
        if (e instanceof OutputsMissing) this.lose(job);
        else throw e;
      }
    } else {
      this.markFailed(job, entry.message ?? "ComfyUI reported an error.");
    }
    return true;
  }

  // Step 1: cancel requests.
  private async handleCancels(): Promise<void> {
    for (const job of this.jobs("cancel_requested = 1 AND state IN ('pending', 'submitted')")) {
      if (job.state === "pending" && !job.prompt_id) {
        this.markCancelled(job);
        continue;
      }
      const promptId = job.prompt_id ?? "";
      const entry = await this.comfy.history(promptId);
      if (await this.settle(job, entry)) continue;
      const known = this.inQueue(promptId);
      if (job.state === "pending" && !known && job.posted_at !== null && this.now() - job.posted_at < POST_WINDOW_MS) continue;
      let cancelled: boolean;
      try {
        cancelled = await this.comfy.cancel(promptId);
      } catch (e) {
        if (e instanceof ComfyError && e.kind !== "unreachable") continue;
        throw e;
      }
      if (cancelled || !known) {
        this.markCancelled(job);
        continue;
      }
      if (!(await this.settle(job, await this.comfy.history(promptId)))) this.markCancelled(job);
    }
  }

  // Step 2: submission.
  // Hunyuan3D removal (Design, Restart, upgrade and rollback): unfinished Hunyuan3D jobs get the cancel flag
  // before step 1 handles cancels, and finished ones go through the delete path before step 2 submits.
  private flagHunyuan(): void {
    this.store.db.run("UPDATE jobs SET cancel_requested = 1 WHERE engine = 'hunyuan' AND state IN ('pending', 'submitted') AND cancel_requested = 0");
  }

  private removeHunyuan(): void {
    for (const job of this.jobs("engine = 'hunyuan' AND state IN ('done', 'failed', 'cancelled')")) {
      void deleteJob(this.store, this.config, job.id);
    }
  }

  private async submitPending(): Promise<void> {
    let submittedSpeech = this.store.db.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM jobs WHERE media = 'speech' AND state = 'submitted'",
    ).get()?.count ?? 0;
    for (const row of this.jobs("state = 'pending' AND cancel_requested = 0 AND (engine = 'trellis' OR j.media = 'speech')")) {
      const speech = row.media === "speech";
      if (speech && !this.speechReady()) continue;
      if (row.speech_design && !this.structuredSpeechReady()) continue;
      if (speech && !row.prompt_id && submittedSpeech >= SPEECH_COMFY_LIMIT) continue;
      let job = row;
      if (!job.prompt_id) {
        const attempt = crypto.randomUUID();
        if (!this.update(job.id, "pending", "prompt_id = ?, posted_at = NULL", [attempt])) continue;
        job = { ...job, prompt_id: attempt, posted_at: null };
      }
      const promptId = job.prompt_id ?? "";
      if (this.inQueue(promptId) || (await this.comfy.history(promptId))) {
        if (this.update(job.id, "pending", "state = 'submitted'") && speech) submittedSpeech += 1;
        continue;
      }
      if (speech && submittedSpeech >= SPEECH_COMFY_LIMIT) continue;
      if (job.posted_at !== null && this.now() - job.posted_at < POST_WINDOW_MS) continue;
      try {
        if (job.kind === "image") {
          await this.comfy.upload(uploadPath(this.config, job), `${job.id}.${job.upload_ext ?? "png"}`, MIME[job.upload_ext ?? "png"] ?? "image/png");
        }
        if (speech) this.prepareSpeech(job);
        if (!this.update(job.id, "pending", "posted_at = ?", [this.now()])) continue;
        await this.comfy.postPrompt(this.graphFor(job), promptId);
        if (this.update(job.id, "pending", "state = 'submitted', server_errors = 0") && speech) submittedSpeech += 1;
      } catch (e) {
        if (!(e instanceof ComfyError)) throw e;
        if (e.kind === "unreachable") return;
        if (e.kind === "rejected") {
          this.markFailed(job, e.message);
          continue;
        }
        const errors = job.server_errors + 1;
        if (errors >= MAX_SERVER_ERRORS) this.markFailed(job, e.message);
        else this.update(job.id, "pending", "server_errors = ?, posted_at = NULL", [errors]);
      }
    }
  }

  private graphFor(job: JobRow): Record<string, unknown> {
    if (job.media === "speech") {
      const protocol = job.speech_design ? { protocol: STRUCTURED_SPEECH_PROTOCOL } : {};
      return { "1": { class_type: SPEECH_NODE, inputs: { job_id: job.id, attempt_id: job.prompt_id, ...protocol } } };
    }
    const common = { seed: job.seed, faces: job.faces, tex: job.tex ?? 2048 };
    const input: JobGraphInput = job.kind === "prompt"
      ? { ...common, kind: "prompt", prompt: job.prompt ?? "", style: job.style === 1, sharedStyle: job.shared_style }
      : { ...common, kind: "image", upload: `asset-studio/${job.id}.${job.upload_ext ?? "png"}` };
    return combineGraph(input, `asset-studio/${job.id}/${job.prompt_id ?? ""}`);
  }

  private prepareSpeech(job: JobRow): void {
    const design = speechDesign(job);
    // Keep the structured envelope separate so a rolled-back app cannot reuse it as a legacy request.
    const file = join(this.config.comfyInputDir, `${job.id}.${design ? "voice2" : "json"}`);
    const stage = `${file}.tmp`;
    try {
      mkdirSync(this.config.comfyInputDir, { recursive: true });
      const envelope = design ? { protocol: STRUCTURED_SPEECH_PROTOCOL, design } : { direction: job.speech_direction };
      writeFileSync(stage, JSON.stringify({
        ...envelope, text: job.prompt, seed: job.seed, revision: job.speech_revision ?? SPEECH_REVISION,
      }), { mode: 0o600 });
      renameSync(stage, file);
    } catch {
      throw new ComfyError("rejected", "Asset Studio could not stage this voice take.");
    }
  }

  // Step 3 to 5: reconciliation.
  private async reconcile(): Promise<void> {
    for (const job of this.jobs("state = 'submitted'")) {
      const promptId = job.prompt_id ?? "";
      if (this.snapshot?.running.includes(promptId) && job.started_at === null) {
        this.update(job.id, "submitted", "started_at = ?", [this.now()]);
      }
      if (await this.settle(job, await this.comfy.history(promptId))) continue;
      if (this.inQueue(promptId)) continue;
      this.lose(job);
    }
  }

  private lose(job: JobRow): void {
    const losses = job.losses + 1;
    if (losses >= MAX_LOSSES) {
      this.update(job.id, job.state, "state = 'failed', losses = ?, error = ?, finished_at = ?", [losses, `ComfyUI lost this job ${String(losses)} times.`, this.now()]);
      return;
    }
    this.update(job.id, job.state,
      // A resubmission is a new attempt, so its queued time restarts like a retry's.
      "state = 'pending', prompt_id = NULL, posted_at = NULL, started_at = NULL, finished_at = NULL, error = NULL, server_errors = 0, losses = ?, queued_at = ?",
      [losses, this.now()]);
  }

  // Step 6: timeouts.
  private async timeouts(): Promise<void> {
    const cutoff = this.now() - SPEECH_TIMEOUT_MS;
    for (const job of this.jobs("state = 'submitted' AND fixture = 0 AND started_at IS NOT NULL AND started_at < ?", cutoff)) {
      const limit = job.media === "speech" ? SPEECH_TIMEOUT_MS : isUltra(job.faces, job.tex) ? ULTRA_RUN_TIMEOUT_MS : RUN_TIMEOUT_MS;
      if ((job.started_at ?? 0) >= this.now() - limit) continue;
      const message = `Stopped after running longer than ${String(limit / 60_000)} minutes.`;
      const promptId = job.prompt_id ?? "";
      let cancelled: boolean;
      try {
        cancelled = await this.comfy.cancel(promptId);
      } catch (e) {
        if (e instanceof ComfyError && e.kind !== "unreachable") continue;
        throw e;
      }
      if (cancelled) {
        this.markFailed(job, message);
        continue;
      }
      if (!(await this.settle(job, await this.comfy.history(promptId)))) this.markFailed(job, message);
    }
  }

  // ---- collection -----------------------------------------------------------------------------------

  private async collect(job: JobRow, entry: HistoryEntry): Promise<void> {
    const finalDir = assetDir(this.config, job.id);
    const speech = job.media === "speech";
    const design = speechDesign(job);
    const completeWave = speech && existsSync(speechAsset(this.config, job.id))
      && (!design || existsSync(join(finalDir, VOICE_METADATA_FILE)));
    if (speech ? !completeWave : !completeAsset(this.config, job.id)) {
      rmSync(finalDir, { recursive: true, force: true });
      const assets = join(this.config.dataDir, "assets");
      mkdirSync(assets, { recursive: true });
      for (const name of readdirSync(assets)) {
        if (name.startsWith(`.collect-${job.id}-`)) rmSync(join(assets, name), { recursive: true, force: true });
      }
      const attempt = job.prompt_id ?? "";
      const work = join(assets, `.collect-${job.id}-${attempt}`);
      mkdirSync(work, { recursive: true });
      const jobFolder = `asset-studio/${job.id}`;
      const glb = entry.files.find((f) => f.filename.endsWith(".glb") && f.subfolder === jobFolder);
      const thumb = entry.files.find((f) => f.subfolder === `${jobFolder}/${attempt}` && f.filename.startsWith("thumb"));
      const source = entry.files.find((f) => f.subfolder === jobFolder && f.filename.startsWith(attempt) && f.filename.endsWith(".png"));
      const audio = entry.files.find((f) => f.subfolder === jobFolder && f.filename === `${attempt}.wav` && f.type === "output");
      const wanted: [string, (typeof entry.files)[number] | undefined][] = speech ? [["audio.wav", audio]] : [["model.glb", glb], ["thumb.png", thumb]];
      if (!speech && job.kind === "prompt") wanted.push(["source.png", source]);
      let first = true;
      for (const [name, file] of wanted) {
        if (!file) throw new OutputsMissing(`ComfyUI history has no ${name} for ${job.id}`);
        const bytes = await this.comfy.view(file);
        if (!bytes || (speech && !speechWave(bytes))) throw new OutputsMissing(`ComfyUI no longer has a complete ${name}`);
        writeFileSync(join(work, name), bytes);
        if (design) {
          const metadata = measureVoiceWave(bytes);
          if (!metadata || metadata.sample_rate !== design.sample_rate) {
            throw new OutputsMissing("ComfyUI returned a WAV that does not match the requested sample rate or PCM format.");
          }
          writeFileSync(join(work, VOICE_METADATA_FILE), JSON.stringify(metadata), { mode: 0o600 });
        }
        if (first) {
          first = false;
          this.faults.afterFirstFile?.();
        }
      }
      if (job.kind === "image") copyFileSync(uploadPath(this.config, job), join(work, `source.${job.upload_ext ?? "png"}`));
      renameSync(work, finalDir);
      this.faults.afterRename?.();
    }
    if (this.update(job.id, job.state, "state = 'done', cancel_requested = 0, error = NULL, finished_at = ?", [this.now()]) && !speech) this.onDone?.(job);
    this.faults.afterDone?.();
    removeComfyFiles(this.config, job.id);
  }

  // ---- sweep ----------------------------------------------------------------------------------------

  /** Removes leftovers: the app's files in ComfyUI's folders, orphaned uploads, staging and collection directories. */
  sweep(opts: { atStart?: boolean } = {}): void {
    sweepExpiredBatches(this.store, this.config, this.now());
    const stateOf = this.store.db.prepare("SELECT state, prompt_id FROM jobs WHERE id = ?");
    const removable = (jobId: string): boolean => {
      const row = stateOf.get(jobId) as { state: string; prompt_id: string | null } | null;
      if (!row || row.state === "done") return true;
      if (row.state === "failed" || row.state === "cancelled") return !!this.snapshot && !this.inQueue(row.prompt_id ?? "");
      return false;
    };
    if (existsSync(this.config.comfyOutputDir)) {
      for (const name of readdirSync(this.config.comfyOutputDir)) {
        if (removable(name)) rmSync(join(this.config.comfyOutputDir, name), { recursive: true, force: true });
      }
    }
    if (existsSync(this.config.comfyInputDir)) {
      for (const name of readdirSync(this.config.comfyInputDir)) {
        const jobId = name.replace(/\.[^.]+$/, "");
        if (removable(jobId)) rmSync(join(this.config.comfyInputDir, name), { force: true });
      }
    }
    const uploads = join(this.config.dataDir, "uploads");
    if (existsSync(uploads)) {
      this.store.db.transaction(() => {
        const hasBatch = this.store.db.prepare("SELECT 1 FROM batches WHERE id = ?");
        for (const name of readdirSync(uploads)) {
          if (!hasBatch.get(name)) rmSync(join(uploads, name), { recursive: true, force: true });
        }
      }).immediate();
    }
    const staging = join(this.config.dataDir, "staging");
    if (existsSync(staging)) {
      const cutoff = Date.now() - 3600_000;
      for (const name of readdirSync(staging)) {
        const path = join(staging, name);
        if (opts.atStart || statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
      }
    }
    const assets = join(this.config.dataDir, "assets");
    if (existsSync(assets)) {
      for (const name of readdirSync(assets)) {
        if (name.startsWith(".collect-")) rmSync(join(assets, name), { recursive: true, force: true });
      }
    }
  }
}

function speechWave(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder();
  return bytes.length > 44 && decoder.decode(bytes.subarray(0, 4)) === "RIFF" && decoder.decode(bytes.subarray(8, 12)) === "WAVE";
}
