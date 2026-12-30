import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { assetDir, removeComfyFiles } from "./files.ts";
import { jobWithBatch, type JobRow } from "./jobs.ts";
import type { Store } from "./store.ts";

interface BatchRow {
  media: "model" | "speech";
  delete_at: number | null;
  receipt_version: number;
  purging: number;
}

export function readBatch(store: Store, id: string): BatchRow | null {
  return store.db.query<BatchRow, [string]>("SELECT media, delete_at, receipt_version, purging FROM batches WHERE id = ?").get(id);
}

export function jobsInBatch(store: Store, id: string): JobRow[] {
  return store.db.query<JobRow, [string]>(`${jobWithBatch} WHERE j.batch_id = ? ORDER BY j.position`).all(id);
}

export function batchRevision(batch: BatchRow, jobs: JobRow[]): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([batch.receipt_version, jobs.map((job) => [job.id, job.state, job.attempts, job.finished_at])]))
    .digest("hex");
}

export function settled(jobs: JobRow[]): boolean {
  return jobs.some((job) => job.state === "done") && jobs.every((job) => job.state !== "pending" && job.state !== "submitted");
}

const active = new WeakMap<Store, Map<string, number>>();

export function batchDownloadActive(store: Store, id: string): boolean {
  return active.get(store)?.has(id) ?? false;
}

export function holdBatchFiles(store: Store, batchIds: string[]): () => void {
  const counts = active.get(store) ?? new Map<string, number>();
  active.set(store, counts);
  const ids = [...new Set(batchIds)];
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const id of ids) {
      const remaining = (counts.get(id) ?? 0) - 1;
      if (remaining === 0) counts.delete(id);
      else counts.set(id, remaining);
    }
  };
}

export function downloadStream(store: Store, batchIds: string[], stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const release = holdBatchFiles(store, batchIds);
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          release();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason: unknown) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

export function sweepExpiredBatches(store: Store, config: Config, now: number): void {
  const due = store.db.query<{ id: string }, [number]>("SELECT id FROM batches WHERE delete_at <= ? AND media = 'model'").all(now);
  for (const { id } of due) {
    const claim = store.db.run("UPDATE batches SET purging = 1 WHERE id = ? AND delete_at <= ? AND media = 'model'", [id, now]);
    if (!claim.changes || batchDownloadActive(store, id)) continue;
    try {
      for (const job of jobsInBatch(store, id)) {
        rmSync(assetDir(config, job.id), { recursive: true, force: true });
        removeComfyFiles(config, job.id);
      }
      rmSync(join(config.dataDir, "uploads", id), { recursive: true, force: true });
      store.db.transaction(() => {
        store.db.run("INSERT INTO retired_batches (id) VALUES (?)", [id]);
        store.db.run("DELETE FROM jobs WHERE batch_id = ?", [id]);
        store.db.run("DELETE FROM batches WHERE id = ?", [id]);
      }).immediate();
    } catch (error) {
      console.error(`✗ Failed: batch cleanup ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
