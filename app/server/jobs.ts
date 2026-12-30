// Job rows, their API view, listing, cancel requests and retries.
import type { Config } from "./config.ts";
import type { VoiceDesignSettings } from "./voice-design.ts";
import { readVoiceWaveMetadata } from "./voice-wave.ts";
import type { Store } from "./store.ts";
import { SPEECH_QUEUE_LIMIT } from "../pipeline/speech.ts";

export type JobState = "pending" | "submitted" | "done" | "failed" | "cancelled";

export interface JobRow {
  id: string;
  batch_id: string;
  position: number;
  kind: "prompt" | "image";
  prompt: string | null;
  upload_name: string | null;
  upload_ext: string | null;
  engine: "trellis" | "hunyuan" | "qwen3-voice-design";
  media?: "model" | "speech";
  speech_direction?: string | null;
  speech_revision?: string | null;
  speech_lines?: number | null;
  speech_takes?: number | null;
  speech_design?: string | null;
  shared_style: string | null;
  queued_at: number | null;
  faces: number;
  tex: number | null;
  style: number;
  seed: number;
  state: JobState;
  prompt_id: string | null;
  posted_at: number | null;
  attempts: number;
  losses: number;
  server_errors: number;
  cancel_requested: number;
  fixture: number;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  batch_delete_at?: number | null;
}

/** Queue information for a submitted job, from the tracker's latest /queue snapshot. */
export interface QueueInfo {
  running: boolean;
  position: number | null;
}

export interface JobView {
  id: string;
  batchId: string;
  batchDeleteAt: string | null;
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
  startedAt: number | null;
  queuedAt: number;
  sharedStyle: string | null;
  sourceReady: boolean;
  finishedAt: number | null;
  direction?: string;
  modelRevision?: string;
  speechLine?: number;
  speechTake?: number;
  speechLines?: number;
  mode?: "design";
  compiled_instruct?: string;
  language?: string;
  generation_tuning?: Record<string, number>;
  checkpoint_revision?: string;
  sample_rate?: number | null;
  duration_sec?: number | null;
}

export const jobWithBatch = `SELECT j.*, b.delete_at AS batch_delete_at,
  CASE WHEN j.media = 'speech' THEN json_extract(b.presets, '$.speech.lines') END AS speech_lines,
  CASE WHEN j.media = 'speech' THEN json_extract(b.presets, '$.speech.takes') END AS speech_takes,
  CASE WHEN j.media = 'speech' THEN json_extract(b.presets, '$.speech.design') END AS speech_design
  FROM jobs j JOIN batches b ON b.id = j.batch_id`;

export function speechPosition(row: JobRow): { speechLine: number; speechTake: number; speechLines: number } {
  const takes = row.speech_takes;
  return {
    speechLine: takes ? Math.floor(row.position / takes) + 1 : 1,
    speechTake: (takes ? row.position % takes : row.position) + 1,
    speechLines: row.speech_lines ?? 1,
  };
}

export function speechDesign(row: JobRow): VoiceDesignSettings | null {
  return row.speech_design ? JSON.parse(row.speech_design) as VoiceDesignSettings : null;
}

export function jobView(row: JobRow, queue: QueueInfo | null, sourceReady: boolean, config: Config): JobView {
  const design = speechDesign(row);
  const wave = design && row.state === "done" ? readVoiceWaveMetadata(config, row.id) : null;
  return {
    id: row.id,
    batchId: row.batch_id,
    batchDeleteAt: row.batch_delete_at == null ? null : new Date(row.batch_delete_at).toISOString(),
    position: row.position,
    kind: row.kind,
    prompt: row.prompt,
    upload: row.upload_name,
    engine: row.engine,
    faces: row.faces,
    tex: row.tex,
    style: row.style === 1,
    seed: row.seed,
    state: row.state,
    running: queue?.running ?? false,
    queuePosition: queue?.position ?? null,
    error: row.error,
    createdAt: row.created_at,
    queuedAt: row.queued_at ?? row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...(row.media === "speech" ? { direction: design?.compiled_instruct ?? row.speech_direction ?? "", modelRevision: row.speech_revision ?? "", ...speechPosition(row) } : {}),
    ...(design ? {
      ...design, checkpoint_revision: row.speech_revision ?? "", sample_rate: wave?.sample_rate ?? null, duration_sec: wave?.duration_sec ?? null,
    } : {}),
    sharedStyle: row.shared_style,
    sourceReady,
  };
}

export type QueueLookup = (promptId: string | null) => QueueInfo | null;

export function listJobs(store: Store, config: Config, filter: { state?: string | null; batch?: string | null; media?: "model" | "speech" }, queue: QueueLookup, ready: (row: JobRow) => boolean = () => false): JobView[] {
  const where = ["b.purging = 0", "j.media = ?"];
  const args: string[] = [filter.media ?? "model"];
  if (filter.state) {
    where.push("j.state = ?");
    args.push(filter.state);
  }
  if (filter.batch) {
    where.push("j.batch_id = ?");
    args.push(filter.batch);
  }
  const sql = `${jobWithBatch} WHERE ${where.join(" AND ")}
    ORDER BY b.created_at DESC, b.id DESC, j.position ASC`;
  return (store.db.query(sql).all(...args) as JobRow[]).map((r) => jobView(r, r.state === "submitted" ? queue(r.prompt_id) : null, ready(r), config));
}

export function unfinishedJobs(store: Store, media: "model" | "speech"): number {
  return (store.db.query("SELECT COUNT(*) AS n FROM jobs WHERE media = ? AND state IN ('pending', 'submitted')").get(media) as { n: number }).n;
}

export function getJob(store: Store, id: string): JobRow | null {
  return store.db.query(`${jobWithBatch} WHERE j.id = ? AND b.purging = 0`).get(id) as JobRow | null;
}

export type ActionResult = { ok: true } | { ok: false; status: number; error: string };

export function requestCancel(store: Store, id: string): ActionResult {
  const job = getJob(store, id);
  if (!job) return { ok: false, status: 404, error: "No such job." };
  const res = store.db.run("UPDATE jobs SET cancel_requested = 1 WHERE id = ? AND state IN ('pending', 'submitted')", [id]);
  return res.changes === 1 ? { ok: true } : { ok: false, status: 409, error: "Only waiting, queued or generating jobs can be cancelled." };
}

export function retryJob(store: Store, config: Config, id: string, now: number = Date.now()): ActionResult {
  return store.db.transaction((): ActionResult => {
    const job = getJob(store, id);
    if (!job) return { ok: false, status: 404, error: "No such job." };
    if (job.batch_delete_at != null) return { ok: false, status: 409, error: "Cancel scheduled batch deletion before retrying." };
    if (job.state !== "failed" && job.state !== "cancelled") return { ok: false, status: 409, error: "Only failed or cancelled jobs can be retried." };
    if (job.engine === "hunyuan") return { ok: false, status: 400, error: "Hunyuan3D is no longer available; use TRELLIS.2." };
    const media = job.media ?? "model";
    const limit = media === "speech" ? SPEECH_QUEUE_LIMIT : config.limits.unfinishedJobs;
    if (unfinishedJobs(store, media) >= limit) {
      return { ok: false, status: 409, error: `There can be at most ${String(limit)} unfinished jobs; wait for some to finish before retrying.` };
    }
    store.db.run(
      `UPDATE jobs SET state = 'pending', prompt_id = NULL, posted_at = NULL, losses = 0, server_errors = 0, cancel_requested = 0,
        started_at = NULL, finished_at = NULL, error = NULL, attempts = attempts + 1, queued_at = ? WHERE id = ? AND state = ?`,
      [now, id, job.state],
    );
    return { ok: true };
  }).immediate();
}
