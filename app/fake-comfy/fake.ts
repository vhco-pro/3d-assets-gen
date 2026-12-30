// Deterministic stand-in for the ComfyUI HTTP API that Asset Studio uses. It runs one prompt at a time,
// writes small but valid output files under its output folder, and exposes controls for the failure modes
// the tests need: delays, rejections, server errors, restarts that drop the queue, lost outputs and
// version changes. Tests drive it in-process; the Playwright harness drives it through /_control.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { solidPng, texturedGlb } from "./assets.ts";
import { SPEECH_NODE, SPEECH_REVISION } from "../pipeline/speech.ts";

export interface FakeOptions {
  outputDir: string;
  inputDir: string;
  /** Data directory of the app, for fixture prompt lookup. */
  dataDir?: string;
  version?: string;
  runMs?: number;
}

interface QueueItem {
  number: number;
  id: string;
  prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  extra: Record<string, unknown>;
}

interface HistoryEntry {
  prompt: [number, string, unknown, Record<string, unknown>, string[]];
  outputs: Record<string, Record<string, { filename: string; subfolder: string; type: string }[]>>;
  status: { status_str: "success" | "error"; completed: boolean; messages: [string, Record<string, unknown>][] };
}

export interface CallRecord {
  method: string;
  path: string;
  body?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FakeComfy {
  version: string;
  runMs: number;
  calls: CallRecord[] = [];
  private running: (QueueItem & { done: Promise<void>; cancel: () => void }) | null = null;
  private pending: QueueItem[] = [];
  private history = new Map<string, HistoryEntry>();
  private counter = 0;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private port = 0;
  /** Prompt IDs whose /prompt calls answer 500. */
  serverErrorFor = new Set<string>();
  /** Next /prompt answers 400 with this message. */
  rejectNext: string | null = null;
  /** Next /upload/image answers 400 with this message. */
  rejectNextUpload: string | null = null;
  /** Prompt IDs that fail during execution with this message. */
  failWith = new Map<string, string>();
  /** Delay the HTTP answer to /prompt by this many ms; the prompt is queued after `acceptAfterMs`. */
  promptAnswerDelayMs = 0;
  acceptAfterMs = 0;
  /** While set, /prompt calls wait unanswered and nothing is queued, so jobs stay Waiting (`hold-accept`). */
  acceptHeld = false;
  /** Hold prompts running until released (for timeout and cancel tests). */
  holdRunning = false;
  /** Prompt IDs that finish successfully at the moment a cancel arrives, so the cancel answers false. */
  finishOnCancel = new Set<string>();
  /** When set, per-job cancel calls answer with this HTTP status instead of acting. */
  cancelStatus: number | null = null;
  /** Prompts whose graph text contains one of these strings stay running until released. */
  holdMatching = new Set<string>();
  /** Prompts whose graph text contains one of these strings fail during execution. */
  failMatching = new Set<string>();
  /** Report output subfolders the way ComfyUI on Windows does: backslashes, plus an empty camera_info entry. */
  windowsPaths = false;
  speechAvailable = true;
  speechProtocol = 2;

  constructor(private opts: FakeOptions) {
    this.version = opts.version ?? "0.46.2";
    this.runMs = opts.runMs ?? 50;
    mkdirSync(opts.outputDir, { recursive: true });
    mkdirSync(opts.inputDir, { recursive: true });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  start(port = 0, hostname = "127.0.0.1"): void {
    this.server = Bun.serve({ port, hostname, fetch: (req) => this.handle(req) });
    this.port = this.server.port ?? 0;
  }

  /** Stop answering, keeping state; `start(samePort)` resumes. */
  stop(): void {
    void this.server?.stop(true);
    this.server = null;
  }

  get listeningPort(): number {
    return this.port;
  }

  /** Simulate a ComfyUI restart: queue and history are gone. */
  restart(): void {
    this.running?.cancel();
    this.running = null;
    this.pending = [];
    this.history.clear();
  }

  /** Remove the output files of a finished prompt (they "can no longer be fetched"). */
  dropOutputs(id: string): void {
    const entry = this.history.get(id);
    if (!entry) return;
    for (const node of Object.values(entry.outputs)) {
      for (const files of Object.values(node)) {
        for (const f of files) rmSync(join(this.opts.outputDir, f.subfolder, f.filename), { force: true });
      }
    }
  }

  release(): void {
    this.holdRunning = false;
  }

  promptCalls(): CallRecord[] {
    return this.calls.filter((c) => c.path === "/prompt" && c.method === "POST");
  }

  private fixtureIds(): string[] {
    const dataDir = this.opts.dataDir;
    if (!dataDir) return [];
    const path = join(dataDir, "asset-studio.sqlite");
    if (!existsSync(path)) return [];
    try {
      const db = new Database(path, { readonly: true });
      try {
        const rows = db.query("SELECT prompt_id FROM jobs WHERE fixture = 1 AND state = 'submitted' AND prompt_id IS NOT NULL ORDER BY created_at, position").all() as { prompt_id: string }[];
        return rows.map((r) => r.prompt_id);
      } finally {
        db.close();
      }
    } catch {
      return [];
    }
  }

  private queueSnapshot(): { queue_running: unknown[]; queue_pending: unknown[] } {
    const fixtures = this.fixtureIds();
    const row = (q: QueueItem): unknown[] => [q.number, q.id, q.prompt, q.extra, []];
    const running: unknown[] = this.running ? [row(this.running)] : [];
    const pending: unknown[] = this.pending.map(row);
    fixtures.forEach((id, i) => {
      const item = [1_000_000 + i, id, {}, {}, []];
      if (i === 0 && running.length === 0) running.push(item);
      else pending.push(item);
    });
    return { queue_running: running, queue_pending: pending };
  }

  private enqueue(item: QueueItem): void {
    this.pending.push(item);
    this.pump();
  }

  private pump(): void {
    if (this.running) return;
    const next = this.pending.shift();
    if (!next) return;
    let cancelled = false;
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.running = {
      ...next,
      done,
      cancel: () => {
        cancelled = true;
        finish();
      },
    };
    const run = async (): Promise<void> => {
      this.writeEarlyThumbnail(next);
      await Bun.sleep(this.runMs);
      const text = JSON.stringify(next.prompt);
      const held = (): boolean => [...this.holdMatching].some((m) => text.includes(m));
      while ((this.holdRunning || held()) && !cancelled) await Bun.sleep(20);
      const failMatch = [...this.failMatching].some((m) => text.includes(m));
      if (!cancelled && this.running?.id === next.id) {
        this.complete(next, this.failWith.get(next.id) ?? (failMatch ? "Fixture failure for a matching prompt" : null), false);
      }
      finish();
      if (this.running?.id === next.id) this.running = null;
      this.pump();
    };
    void run();
  }

  /** Like real ComfyUI, the source thumbnail lands early, while the mesh stages are still running. */
  private writeEarlyThumbnail(item: QueueItem): void {
    for (const node of Object.values(item.prompt)) {
      const raw = node.inputs.filename_prefix;
      const prefix = typeof raw === "string" ? raw : "";
      if (node.class_type !== "SaveImage" || !prefix.endsWith("/thumb")) continue;
      const path = join(this.opts.outputDir, dirname(prefix), "thumb_00000_.png");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, solidPng(64, 64, [90, 140, 200]));
    }
  }

  private complete(item: QueueItem, error: string | null, interrupted: boolean): void {
    const outputs: HistoryEntry["outputs"] = {};
    if (!error && !interrupted) {
      for (const [nodeId, node] of Object.entries(item.prompt)) {
        if (node.class_type === SPEECH_NODE) {
          const subfolder = `asset-studio/${String(node.inputs.job_id)}`;
          const filename = `${String(node.inputs.attempt_id)}.wav`;
          const extension = this.speechProtocol === 2 && node.inputs.protocol === 2 ? "voice2" : "json";
          const requestFile = join(this.opts.inputDir, "asset-studio", `${String(node.inputs.job_id)}.${extension}`);
          let rate = 24000;
          try {
            const request = JSON.parse(readFileSync(requestFile, "utf8")) as {
              protocol?: number; design?: { sample_rate?: number }; direction?: string;
            };
            const structured = extension === "voice2" && request.protocol === 2 && request.design;
            if (!structured && typeof request.direction !== "string") {
              error = "The speech worker could not finish this take.";
              break;
            }
            if (structured) rate = structured.sample_rate ?? rate;
          } catch (failure) {
            // The browser harness runs the app as another UID. Legacy takes have a fixed sample rate.
            if (extension !== "json" || (failure as NodeJS.ErrnoException).code !== "EACCES") {
              error = "The speech worker could not load its request.";
              break;
            }
          }
          mkdirSync(join(this.opts.outputDir, subfolder), { recursive: true });
          writeFileSync(join(this.opts.outputDir, subfolder, filename), silentWave(rate));
          outputs[nodeId] = { audio: [{ filename, subfolder, type: "output" }] };
          continue;
        }
        if (node.class_type !== "SaveImage" && node.class_type !== "SaveGLB") continue;
        const prefix = String(node.inputs.filename_prefix);
        const subfolder = dirname(prefix) === "." ? "" : dirname(prefix);
        const base = prefix.slice(subfolder ? subfolder.length + 1 : 0);
        this.counter += 1;
        const ext = node.class_type === "SaveGLB" ? "glb" : "png";
        const filename = `${base}_${String(this.counter).padStart(5, "0")}_.${ext}`;
        const path = join(this.opts.outputDir, subfolder, filename);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, ext === "glb" ? texturedGlb() : solidPng(64, 64, [90, 140, 200]));
        const reported = this.windowsPaths ? subfolder.replaceAll("/", "\\") : subfolder;
        outputs[nodeId] = { [ext === "glb" ? "3d" : "images"]: [{ filename, subfolder: reported, type: "output" }] };
        if (this.windowsPaths && ext === "glb") outputs[nodeId].camera_info = [{ filename: "", subfolder: "", type: "output" }];
      }
    }
    const messages: HistoryEntry["status"]["messages"] = [];
    if (error) messages.push(["execution_error", { prompt_id: item.id, exception_message: error }]);
    if (interrupted) messages.push(["execution_interrupted", { prompt_id: item.id }]);
    this.history.set(item.id, {
      prompt: [item.number, item.id, item.prompt, item.extra, []],
      outputs,
      status: { status_str: error || interrupted ? "error" : "success", completed: !error && !interrupted, messages },
    });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    let body: unknown;
    if (req.method === "POST" && req.headers.get("content-type")?.includes("application/json")) {
      body = await req.json().catch(() => undefined);
    }
    this.calls.push({ method: req.method, path, body });

    if (path === "/asset-studio-fake") return Response.json({ fake: true });
    if (path === `/object_info/${SPEECH_NODE}`) return Response.json(this.speechAvailable ? { [SPEECH_NODE]: {} } : {});
    if (path === "/asset-studio/voice-ready") return Response.json(this.speechProtocol === 1 ? { ready: this.speechAvailable }
      : { ready: this.speechAvailable, protocol: this.speechProtocol, revision: SPEECH_REVISION });
    if (path === "/system_stats") {
      return Response.json({
        system: { os: "fake", comfyui_version: this.version },
        devices: [{ name: "fake", type: "cuda", vram_total: 16e9, vram_free: 8e9 }],
      });
    }
    if (path === "/queue" && req.method === "GET") return Response.json(this.queueSnapshot());
    if (path.startsWith("/history/")) {
      const id = path.slice("/history/".length);
      const entry = this.history.get(id);
      return Response.json(entry ? { [id]: entry } : {});
    }
    if (path === "/prompt" && req.method === "POST") return this.postPrompt(body);
    if (path === "/interrupt") return new Response(null, { status: 200 });
    const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(path);
    if (cancel && req.method === "POST") {
      if (this.cancelStatus !== null) return new Response("cancel failed", { status: this.cancelStatus });
      return Response.json({ cancelled: this.cancel(cancel[1] ?? "") });
    }
    if (path === "/upload/image" && req.method === "POST") return this.upload(req);
    if (path === "/view") {
      const sub = (url.searchParams.get("subfolder") ?? "").replaceAll("\\", "/");
      const file = Bun.file(join(this.opts.outputDir, sub, url.searchParams.get("filename") ?? ""));
      return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
    }
    if (path === "/_control" && req.method === "POST") return this.control(body);
    return new Response("not found", { status: 404 });
  }

  private async postPrompt(body: unknown): Promise<Response> {
    const b = body as { prompt?: QueueItem["prompt"]; prompt_id?: string; client_id?: string } | undefined;
    const id = b?.prompt_id ?? crypto.randomUUID();
    if (!UUID.test(id)) {
      return Response.json({ error: { type: "invalid_prompt_id", message: "prompt_id must be a valid UUID" }, node_errors: {} }, { status: 400 });
    }
    if (this.rejectNext) {
      const message = this.rejectNext;
      this.rejectNext = null;
      return Response.json({ error: { type: "prompt_outputs_failed_validation", message }, node_errors: { "1": { errors: [message] } } }, { status: 400 });
    }
    if (this.serverErrorFor.has(id)) return new Response("internal error", { status: 500 });
    while (this.acceptHeld) await Bun.sleep(20);
    const item: QueueItem = { number: ++this.counter, id, prompt: b?.prompt ?? {}, extra: { client_id: b?.client_id } };
    if (this.acceptAfterMs > 0) {
      const after = this.acceptAfterMs;
      setTimeout(() => {
        this.enqueue(item);
      }, after);
    } else {
      this.enqueue(item);
    }
    if (this.promptAnswerDelayMs > 0) await Bun.sleep(this.promptAnswerDelayMs);
    return Response.json({ prompt_id: id, number: item.number, node_errors: {} });
  }

  private cancel(id: string): boolean {
    if (this.finishOnCancel.has(id)) {
      this.finishOnCancel.delete(id);
      const item = this.running?.id === id ? this.running : this.pending.find((p) => p.id === id);
      if (item) {
        this.pending = this.pending.filter((p) => p.id !== id);
        if (this.running?.id === id) {
          this.running.cancel();
          this.running = null;
        }
        this.complete(item, null, false);
        this.pump();
      }
      return false;
    }
    if (this.running?.id === id) {
      const item = this.running;
      this.running.cancel();
      this.complete(item, null, true);
      this.running = null;
      this.pump();
      return true;
    }
    const idx = this.pending.findIndex((p) => p.id === id);
    if (idx >= 0) {
      this.pending.splice(idx, 1);
      return true;
    }
    return false;
  }

  private async upload(req: Request): Promise<Response> {
    if (this.rejectNextUpload) {
      const message = this.rejectNextUpload;
      this.rejectNextUpload = null;
      return Response.json({ error: message }, { status: 400 });
    }
    // The fake only receives uploads from the app under test, so buffering the form is acceptable here.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const form = await req.formData();
    const file = form.get("image");
    if (!(file instanceof Blob)) return new Response("no image", { status: 400 });
    const sub = form.get("subfolder");
    const subfolder = typeof sub === "string" ? sub : "";
    const name = file instanceof File ? file.name : "upload.png";
    const path = join(this.opts.inputDir, subfolder, name);
    mkdirSync(dirname(path), { recursive: true });
    await Bun.write(path, file);
    return Response.json({ name, subfolder, type: "input" });
  }

  private control(body: unknown): Response {
    const b = (body ?? {}) as { action?: string; version?: string; message?: string; id?: string; value?: string };
    switch (b.action) {
      case "version":
        this.version = b.version ?? this.version;
        break;
      case "restart":
        this.restart();
        break;
      case "reject-next":
        this.rejectNext = b.message ?? "rejected";
        break;
      case "hold":
        this.holdRunning = true;
        break;
      case "release":
        this.release();
        break;
      case "hold-accept":
        this.acceptHeld = true;
        break;
      case "release-accept":
        this.acceptHeld = false;
        break;
      case "hold-matching":
        this.holdMatching.add(b.value ?? "");
        break;
      case "release-matching":
        this.holdMatching.delete(b.value ?? "");
        break;
      case "fail-matching":
        this.failMatching.add(b.value ?? "");
        break;
      default:
        return new Response("unknown action", { status: 400 });
    }
    return Response.json({ ok: true });
  }
}

function silentWave(rate: number): Buffer {
  const bytes = Buffer.alloc(44 + rate * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}
