// POST /api/batches: validation, streamed uploads, idempotent batch IDs and the transactional insert.
import busboy from "busboy";
import { createHash, randomInt } from "node:crypto";
import { createWriteStream, mkdirSync, renameSync, rmSync, type WriteStream } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { DETAILS, MAX_PROMPT_CHARS, MAX_SEED, MAX_SHARED_STYLE_CHARS, MAX_VARIANTS, planJobs, TEXTURES, ULTRA_MESSAGE, validPairing, type Presets } from "../pipeline/presets.ts";
import type { Config } from "./config.ts";
import { jobView, jobWithBatch, unfinishedJobs, type JobRow } from "./jobs.ts";
import { compileVoiceDesign, hasVoiceDesignControls, sanitizeDialogue, speechSeed, VoiceDesignError } from "./voice-design.ts";
import type { Store } from "./store.ts";
import { SPEECH_DIRECTION_LIMIT, SPEECH_ENGINE, SPEECH_MAX_LINES, SPEECH_MAX_TAKES, SPEECH_QUEUE_LIMIT, SPEECH_REVISION, SPEECH_TEXT_LIMIT } from "../pipeline/speech.ts";

const MiB = 1024 * 1024;
export const JSON_BATCH_LIMIT = MiB;
export const MAX_IMAGE_BYTES = 20 * MiB;
export { MAX_PROMPT_CHARS };
export const HUNYUAN_GONE = "Hunyuan3D is no longer available; use TRELLIS.2.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface BatchContext {
  store: Store;
  config: Config;
  now: () => number;
  speechReady?: boolean;
  structuredSpeechReady?: boolean;
  /** Test-only kill point, inside the transaction after the uploads rename and before the commit. */
  faults?: { afterRename?: () => void };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};

type ImageExt = "png" | "jpg" | "webp";
function sniff(head: Uint8Array): ImageExt | null {
  const b = (i: number): number => head[i] ?? -1;
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return "png";
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "jpg";
  if (b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 && b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50) return "webp";
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parsePresets(raw: unknown): Presets {
  if (!isRecord(raw)) return fail(400, "presets are missing.");
  // A page loaded before the upgrade may still send an engine; only TRELLIS.2 remains.
  if (raw.engine !== undefined && raw.engine !== "trellis") return fail(400, HUNYUAN_GONE);
  const faces = raw.faces;
  if (typeof faces !== "number" || !(DETAILS as readonly number[]).includes(faces)) return fail(400, "detail must be 5000, 10000, 20000 or 30000 triangles.");
  const tex = raw.tex;
  if (typeof tex !== "number" || !(TEXTURES as readonly number[]).includes(tex)) return fail(400, "texture must be 1024, 2048 or 4096.");
  if (!validPairing(faces, tex)) return fail(400, ULTRA_MESSAGE);
  const variants = raw.variants;
  if (typeof variants !== "number" || !Number.isInteger(variants) || variants < 1 || variants > MAX_VARIANTS) {
    return fail(400, `variants must be between 1 and ${String(MAX_VARIANTS)}.`);
  }
  const style = raw.style;
  if (typeof style !== "boolean") return fail(400, "game-asset style must be on or off.");
  const seed = raw.seed;
  if (seed !== null && (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > MAX_SEED)) {
    return fail(400, `seed must be empty or a whole number from 0 to ${String(MAX_SEED)}.`);
  }
  // Null, absent and empty after trimming all mean no Shared style.
  const rawShared = raw.sharedStyle;
  if (rawShared !== undefined && rawShared !== null && typeof rawShared !== "string") return fail(400, "Shared style must be text.");
  const shared = typeof rawShared === "string" ? rawShared.trim() : "";
  if (shared.length > MAX_SHARED_STYLE_CHARS) return fail(400, `Shared style can be at most ${String(MAX_SHARED_STYLE_CHARS)} characters.`);
  return { faces: faces as Presets["faces"], tex: tex as Presets["tex"], variants, style, seed: seed, sharedStyle: shared === "" ? null : shared };
}

/**
 * The batch content hash keeps v0.1.0's canonical encoding (the engine first, then the presets in the same
 * key order), so a request replayed across the upgrade still matches; a Shared style is added only when set.
 */
function canonicalHash(kind: "prompt" | "image", presets: Presets, items: string[]): string {
  const encoded: Record<string, unknown> = { engine: "trellis", faces: presets.faces, tex: presets.tex, variants: presets.variants, style: presets.style, seed: presets.seed };
  if (presets.sharedStyle !== null) encoded.sharedStyle = presets.sharedStyle;
  return createHash("sha256").update(JSON.stringify({ kind, presets: encoded, items })).digest("hex");
}

async function readLimited(req: Request, limit: number): Promise<string> {
  const body = req.body as ReadableStream<Uint8Array> | null;
  const reader = body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      fail(413, "A prompt batch can be at most 1 MiB.");
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

interface ParsedImage {
  name: string;
  ext: ImageExt;
  sha256: string;
}

/** Streams a multipart image batch to `stagingDir` (or only hashes it when `stagingDir` is null). */
async function parseMultipart(req: Request, stagingDir: string | null, totalLimit: number): Promise<{ presets: unknown; images: ParsedImage[] }> {
  const body = req.body;
  if (!body) fail(400, "Add at least one prompt or image.");
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  if (stagingDir) mkdirSync(stagingDir, { recursive: true });
  return new Promise((resolve, reject) => {
    let presets: unknown = undefined;
    let total = 0;
    let failed: HttpError | null = null;
    const images: ParsedImage[] = [];
    const writes: Promise<void>[] = [];
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers, limits: { fileSize: MAX_IMAGE_BYTES + 1, files: 1000, fields: 10, fieldSize: 64 * 1024 } });
    } catch {
      reject(new HttpError(400, "The batch must be JSON prompts or multipart images."));
      return;
    }
    const source = Readable.fromWeb(body as unknown as NodeWebReadableStream);
    const abort = (err: HttpError): void => {
      if (failed) return;
      failed = err;
      source.unpipe(bb);
      source.destroy();
      reject(err);
    };
    bb.on("field", (name, value) => {
      if (name === "presets") {
        try {
          presets = JSON.parse(value) as unknown;
        } catch {
          abort(new HttpError(400, "presets must be JSON."));
        }
      }
    });
    bb.on("file", (field, stream, info) => {
      if (failed || field !== "images") {
        stream.resume();
        return;
      }
      const index = images.length;
      const name = basename(info.filename || `image-${String(index)}`);
      const hash = createHash("sha256");
      let head = new Uint8Array(0);
      let ext: ImageExt | null = null;
      let out: WriteStream | null = null;
      const entry: ParsedImage = { name, ext: "png", sha256: "" };
      images.push(entry);
      stream.on("data", (chunk: Buffer) => {
        if (failed) return;
        total += chunk.length;
        if (total > totalLimit) {
          abort(new HttpError(413, `The images in a batch can add up to at most ${String(Math.floor(totalLimit / MiB))} MiB.`));
          return;
        }
        if (ext === null) {
          const merged = new Uint8Array(head.length + chunk.length);
          merged.set(head);
          merged.set(chunk, head.length);
          head = merged;
          if (head.length < 12) return;
          ext = sniff(head);
          if (!ext) {
            abort(new HttpError(400, `${name} is not a PNG, JPEG or WebP image.`));
            return;
          }
          entry.ext = ext;
          hash.update(head);
          if (stagingDir) {
            out = createWriteStream(join(stagingDir, `${String(index)}.${ext}`));
            out.write(head);
          }
          return;
        }
        hash.update(chunk);
        if (out && !out.write(chunk)) {
          // Respect the disk: pause the upload until the file has drained, so memory stays flat.
          stream.pause();
          out.once("drain", () => stream.resume());
        }
      });
      stream.on("limit", () => {
        abort(new HttpError(400, `${name} is larger than 20 MiB.`));
      });
      writes.push(new Promise<void>((done) => {
        stream.on("end", () => {
          if (!failed && ext === null) abort(new HttpError(400, `${name} is not a PNG, JPEG or WebP image.`));
          entry.sha256 = hash.digest("hex");
          if (out) out.end(() => { done(); });
          else done();
        });
      }));
    });
    bb.on("error", () => {
      abort(new HttpError(400, "The upload could not be read."));
    });
    bb.on("close", () => {
      if (failed) return;
      void Promise.all(writes).then(() => {
        if (!failed) resolve({ presets, images });
      });
    });
    source.on("error", () => {
      abort(new HttpError(400, "The upload was interrupted."));
    });
    source.pipe(bb);
  });
}

function existingBatch(store: Store, id: string): { hash: string } | null {
  return store.db.query("SELECT hash FROM batches WHERE id = ?").get(id) as { hash: string } | null;
}

function batchJobs(store: Store, config: Config, id: string): ReturnType<typeof jobView>[] {
  const rows = store.db.query(`${jobWithBatch} WHERE j.batch_id = ? ORDER BY j.position`).all(id) as JobRow[];
  return rows.map((r) => jobView(r, null, false, config));
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function createSpeechBatch(id: string, raw: Record<string, unknown>, ctx: BatchContext): Response {
  const { text, direction, takes } = raw;
  const legacy = raw.lines === undefined;
  const structured = hasVoiceDesignControls(raw);
  if (structured && !legacy && "text" in raw) return fail(422, "Send text or lines, not both.");
  const lines: unknown[] = legacy ? [text] : Array.isArray(raw.lines) ? raw.lines as unknown[] : [];
  if (lines.length === 0 || !lines.every((line): line is string => (
    typeof line === "string" && line.trim().length > 0 && line.length <= SPEECH_TEXT_LIMIT && (legacy || !/[\r\n]/.test(line))
  ))) {
    return fail(400, `Enter dialogue of up to ${String(SPEECH_TEXT_LIMIT)} characters per line.`);
  }
  if (!structured && (typeof direction !== "string" || !direction.trim() || direction.length > SPEECH_DIRECTION_LIMIT)) {
    return fail(400, `Describe the voice in up to ${String(SPEECH_DIRECTION_LIMIT)} characters.`);
  }
  if (typeof takes !== "number" || !Number.isInteger(takes) || takes < 1 || takes > SPEECH_MAX_TAKES) {
    return fail(400, `Choose 1 to ${String(SPEECH_MAX_TAKES)} takes.`);
  }
  const total = lines.length * takes;
  if (lines.length > SPEECH_MAX_LINES) fail(400, `Enter up to ${String(SPEECH_MAX_LINES)} dialogue lines per batch.`);
  const controls = structured ? compileVoiceDesign(raw) : null;
  const spoken = controls ? lines.map(sanitizeDialogue) : lines;
  if (spoken.some((line) => !line)) return fail(422, "Every dialogue line needs spoken text.");
  const { store } = ctx;
  const request = controls
    ? ["speech-design-v1", spoken, takes, controls]
    : ["speech", legacy ? text : lines, direction, takes];
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  // An older app can stage a retry after rollback. Its worker rejects a null legacy direction before inference.
  const legacyDirection = controls ? null : String(direction);
  return store.db.transaction((): Response => {
    const previous = existingBatch(store, id);
    if (previous) {
      if (previous.hash !== hash) fail(409, `Batch ID ${id} was already used for different content.`);
      return json(200, { batch: { id, jobs: batchJobs(store, ctx.config, id) } });
    }
    if (!ctx.speechReady) fail(503, "Speech generation is currently unavailable.");
    if (controls && !ctx.structuredSpeechReady) fail(503, "The speech worker does not support structured VoiceDesign yet.");
    if (unfinishedJobs(store, "speech") + total > SPEECH_QUEUE_LIMIT) fail(409, "Wait for some voice takes to finish before adding more.");
    const now = ctx.now();
    const seed = controls ? (controls.requestedSeed === -1 ? randomInt(2 ** 32) : controls.requestedSeed) : randomInt(MAX_SEED + 1 - total);
    const presets = JSON.stringify({ speech: { lines: lines.length, takes, design: controls?.settings } });
    store.db.run("INSERT INTO batches (id, kind, presets, hash, created_at, media) VALUES (?, 'prompt', ?, ?, ?, 'speech')", [id, presets, hash, now]);
    const insert = store.db.prepare(`INSERT INTO jobs
      (id, batch_id, position, kind, prompt, engine, faces, style, seed, state, created_at, queued_at, media, speech_direction, speech_revision)
      VALUES (?, ?, ?, 'prompt', ?, ?, 0, 0, ?, 'pending', ?, ?, 'speech', ?, ?)`);
    spoken.forEach((line, index) => {
      for (let take = 0; take < takes; take++) {
        const position = index * takes + take;
        insert.run(crypto.randomUUID(), id, position, line, SPEECH_ENGINE, speechSeed(seed, position), now, now, legacyDirection, SPEECH_REVISION);
      }
    });
    return json(201, { batch: { id, jobs: batchJobs(store, ctx.config, id) } });
  }).immediate();
}

export async function createBatch(req: Request, ctx: BatchContext): Promise<Response> {
  const id = req.headers.get("x-batch-id") ?? "";
  if (!UUID.test(id)) return json(400, { error: "X-Batch-Id must be a lowercase UUID batch ID." });
  const { store, config } = ctx;
  const unavailable = store.db.query("SELECT 1 FROM retired_batches WHERE id = ? UNION ALL SELECT 1 FROM batches WHERE id = ? AND purging = 1");
  if (unavailable.get(id, id)) return json(409, { error: "This batch has expired. Use a new batch ID to generate again." });
  const type = req.headers.get("content-type") ?? "";
  const length = Number(req.headers.get("content-length") ?? "0");
  let stagingDir: string | null = null;
  try {
    let kind: "prompt" | "image";
    let presets: Presets;
    let items: string[];
    let images: ParsedImage[] = [];
    if (type.includes("application/json")) {
      if (length > JSON_BATCH_LIMIT) fail(413, "A prompt batch can be at most 1 MiB.");
      let raw: unknown;
      try {
        raw = JSON.parse(await readLimited(req, JSON_BATCH_LIMIT)) as unknown;
      } catch (e) {
        if (e instanceof HttpError) throw e;
        return fail(400, "The batch is not valid JSON.");
      }
      if (isRecord(raw) && raw.kind === "speech") return createSpeechBatch(id, raw, ctx);
      if (!isRecord(raw) || raw.kind !== "prompt" || !Array.isArray(raw.prompts)) return fail(400, "A JSON batch needs kind \"prompt\" and a prompts list.");
      presets = parsePresets(raw.presets);
      kind = "prompt";
      items = raw.prompts.map((p) => (typeof p === "string" ? p.trim() : "")).filter((p) => p.length > 0);
      if (items.length === 0) fail(400, "Add at least one prompt or image.");
      items.forEach((p, i) => {
        if (p.length > MAX_PROMPT_CHARS) fail(400, `Prompt ${String(i + 1)} is longer than ${String(MAX_PROMPT_CHARS)} characters.`);
      });
    } else if (type.includes("multipart/form-data")) {
      if (length > config.limits.batchImageBytes + MiB) {
        fail(413, `The images in a batch can add up to at most ${String(Math.floor(config.limits.batchImageBytes / MiB))} MiB.`);
      }
      kind = "image";
      if (!existingBatch(store, id)) stagingDir = join(config.dataDir, "staging", `${id}-${crypto.randomUUID()}`);
      const parsed = await parseMultipart(req, stagingDir, config.limits.batchImageBytes);
      presets = parsePresets(parsed.presets);
      if (presets.sharedStyle !== null) fail(400, "Shared style applies to prompts only.");
      images = parsed.images;
      if (images.length === 0) fail(400, "Add at least one prompt or image.");
      items = images.map((im) => `${im.name}\u0000${im.sha256}`);
    } else {
      return fail(400, "The batch must be JSON prompts or multipart images.");
    }
    const hash = canonicalHash(kind, presets, items);
    const before = existingBatch(store, id);
    if (before) {
      return before.hash === hash ? json(200, { batch: { id, jobs: batchJobs(store, ctx.config, id) } }) : fail(409, `Batch ID ${id} was already used for different content.`);
    }
    const planned = planJobs(items.length, presets, kind);
    if (planned.length > config.limits.batchJobs) {
      fail(400, `A batch can hold at most ${String(config.limits.batchJobs)} jobs; this one has ${String(planned.length)}.`);
    }
    const now = ctx.now();
    const uploadsDir = join(config.dataDir, "uploads", id);
    const insert = store.db.transaction((): Response => {
      if (unavailable.get(id, id)) return fail(409, "This batch has expired. Use a new batch ID to generate again.");
      const again = existingBatch(store, id);
      if (again) {
        return again.hash === hash ? json(200, { batch: { id, jobs: batchJobs(store, ctx.config, id) } }) : fail(409, `Batch ID ${id} was already used for different content.`);
      }
      const unfinished = unfinishedJobs(store, "model");
      if (unfinished + planned.length > config.limits.unfinishedJobs) {
        fail(409, `There can be at most ${String(config.limits.unfinishedJobs)} unfinished jobs; this batch would make ${String(unfinished + planned.length)}.`);
      }
      store.db.run("INSERT INTO batches (id, kind, presets, hash, created_at) VALUES (?, ?, ?, ?, ?)", [id, kind, JSON.stringify(presets), hash, now]);
      const stmt = store.db.prepare(`INSERT INTO jobs (id, batch_id, position, kind, prompt, upload_name, upload_ext, engine, faces, tex, style, seed, state, created_at, shared_style, queued_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`);
      for (const job of planned) {
        const image = kind === "image" ? images[job.line] : undefined;
        stmt.run(
          crypto.randomUUID(), id, job.position, kind,
          kind === "prompt" ? (items[job.line] ?? "") : null,
          image?.name ?? null, image?.ext ?? null,
          "trellis", presets.faces, presets.tex, presets.style ? 1 : 0, job.seed, now,
          kind === "prompt" ? presets.sharedStyle : null, now,
        );
      }
      if (stagingDir) {
        mkdirSync(join(config.dataDir, "uploads"), { recursive: true });
        renameSync(stagingDir, uploadsDir);
        stagingDir = null;
        ctx.faults?.afterRename?.();
      }
      return json(201, { batch: { id, jobs: batchJobs(store, ctx.config, id) } });
    });
    return insert.immediate();
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    if (e instanceof VoiceDesignError) return json(422, { error: e.message });
    throw e;
  } finally {
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
  }
}
