import { statSync } from "node:fs";
import { baseName } from "./assets.ts";
import type { Config } from "./config.ts";
import { completeAsset, speechAsset } from "./files.ts";
import { batchRevision, holdBatchFiles, jobsInBatch, readBatch, settled } from "./retention.ts";
import { speechPosition, type JobRow } from "./jobs.ts";
import type { Store } from "./store.ts";

const DAY_MS = 86_400_000;
const REPLAY_MS = 10 * 60_000;

interface Transfer {
  batchId: string;
  revision: string;
  expires: number;
  checksums: Map<string, string>;
}

function conflict(error: string): Response {
  return Response.json({ error }, { status: 409 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function deliveryFiles(config: Config, job: JobRow): { name: string; url: string; path: string }[] {
  if (job.media === "speech") {
    const path = speechAsset(config, job.id);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return [];
    const { speechLine, speechTake } = speechPosition(job);
    return [{
      name: `line-${String(speechLine).padStart(3, "0")}-take-${String(speechTake)}.wav`,
      url: `/api/assets/${job.id}/audio.wav`,
      path,
    }];
  }

  const asset = completeAsset(config, job.id);
  if (!asset) return [];
  const name = baseName(job);
  const extension = asset.source.slice(asset.source.lastIndexOf("."));
  return [
    { name: `${name}.glb`, url: `/api/assets/${job.id}/model.glb`, path: asset.glb },
    { name: `${name}${extension}`, url: `/api/assets/${job.id}/source`, path: asset.source },
  ];
}

export function batchDelivery(config: Config, now: () => number) {
  const transfers = new Map<string, Transfer>();
  let preparing = 0;

  return async (req: Request, store: Store, batchId: string, action: string): Promise<Response | null> => {
    const batch = readBatch(store, batchId);
    if (!batch || batch.purging) return Response.json({ error: "No such batch." }, { status: 404 });

    if (batch.media === "model" && action === "receipt" && req.method === "DELETE") {
      const cancelled = store.db.run("UPDATE batches SET verified_at = NULL, delete_at = NULL, receipt_version = receipt_version + 1 WHERE id = ? AND purging = 0 AND delete_at IS NOT NULL", [batchId]);
      if (readBatch(store, batchId)?.purging) return conflict("Batch cleanup has already started.");
      if (cancelled.changes) {
        for (const [id, transfer] of transfers) {
          if (transfer.batchId === batchId) transfers.delete(id);
        }
      }
      return new Response(null, { status: 204 });
    }

    for (const [id, transfer] of transfers) {
      if (transfer.expires <= now()) transfers.delete(id);
    }
    if (action === "transfer" && req.method === "POST") {
      const jobs = jobsInBatch(store, batchId);
      if (!settled(jobs)) return conflict("Wait until the batch finishes before saving it.");
      if (preparing >= 4 || transfers.size + preparing >= 128) {
        return Response.json({ error: "Verified downloads are busy. Try again shortly." }, { status: 503 });
      }
      const revision = batchRevision(batch, jobs);
      const release = holdBatchFiles(store, [batchId]);
      preparing++;
      try {
        const files: { name: string; url: string }[] = [];
        const checksums = new Map<string, string>();
        for (const job of jobs.filter((job) => job.state === "done")) {
          const entries = deliveryFiles(config, job);
          if (!entries.length) return conflict("An asset is missing. The batch cannot be verified.");
          for (const entry of entries) {
            // Reserve a distinct filename even if two jobs share the same short ID prefix.
            const filename = checksums.has(entry.name) ? `${job.id}${entry.name.slice(entry.name.lastIndexOf("."))}` : entry.name;
            const hash = new Bun.CryptoHasher("sha256");
            for await (const chunk of Bun.file(entry.path).stream()) hash.update(chunk);
            checksums.set(filename, hash.digest("hex"));
            files.push({ name: filename, url: entry.url });
          }
        }
        const current = readBatch(store, batchId);
        if (!current || current.media !== batch.media || current.purging || revision !== batchRevision(current, jobsInBatch(store, batchId))) {
          return conflict("The batch changed. Start the download again.");
        }
        const id = crypto.randomUUID();
        transfers.set(id, { batchId, revision, expires: now() + DAY_MS, checksums });
        return Response.json({ id, files }, { headers: { "cache-control": "no-store" } });
      } finally {
        preparing--;
        release();
      }
    }

    if (action === "receipt" && req.method === "POST") {
      const body: unknown = await req.json().catch(() => null);
      if (!isRecord(body) || typeof body.id !== "string" || !Array.isArray(body.files)) {
        return Response.json({ error: "Send the transfer ID and saved file checksums." }, { status: 422 });
      }
      const transfer = transfers.get(body.id);
      if (!transfer || transfer.batchId !== batchId || transfer.expires <= now()) {
        return conflict("The verification session expired. Start the download again.");
      }
      const reported = new Map<string, string>();
      for (const file of body.files as unknown[]) {
        if (!isRecord(file) || typeof file.name !== "string" || typeof file.sha256 !== "string") {
          return Response.json({ error: "Every saved file needs a name and a SHA-256 checksum." }, { status: 422 });
        }
        reported.set(file.name, file.sha256);
      }
      if (body.files.length !== transfer.checksums.size || [...transfer.checksums].some(([name, hash]) => reported.get(name) !== hash)) {
        return conflict("Saved files could not be verified. Keep the server copy and download the batch again.");
      }
      const receipt = store.db.transaction(() => {
        const current = readBatch(store, batchId);
        const jobs = jobsInBatch(store, batchId);
        if (!current || current.media !== batch.media || current.purging || !settled(jobs) || transfer.revision !== batchRevision(current, jobs)) {
          return conflict("The batch changed. Start the download again.");
        }
        const time = now();
        if (current.media === "speech") {
          store.db.run("UPDATE batches SET verified_at = ? WHERE id = ?", [time, batchId]);
          return Response.json({ verified: true, deleteAt: null });
        }
        const deleteAt = current.delete_at ?? time + config.retentionDays * DAY_MS;
        if (current.delete_at === null) store.db.run("UPDATE batches SET verified_at = ?, delete_at = ? WHERE id = ?", [time, deleteAt, batchId]);
        return Response.json({ deleteAt: new Date(deleteAt).toISOString() });
      }).immediate();
      if (receipt.ok) transfer.expires = Math.min(transfer.expires, now() + REPLAY_MS);
      return receipt;
    }
    return null;
  };
}
