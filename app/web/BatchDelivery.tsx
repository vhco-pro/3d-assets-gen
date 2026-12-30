import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { batchDownloadParts, cancelBatchDeletion, fetchBatchFile, startVerifiedTransfer, submitBatchChecksums, type BatchFile } from "./api.ts";
import { ErrorText } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";

interface DirectoryPicker {
  showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
}

export function BatchDelivery({ id, deleteAt }: { id: string; deleteAt: string | null }): ReactNode {
  const qc = useQueryClient();
  const [parts, setParts] = useState<BatchFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const picker = window as Window & DirectoryPicker;
  const canVerify = window.isSecureContext && typeof picker.showDirectoryPicker === "function";

  async function perform(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : "The batch could not be saved.");
      }
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  async function save(): Promise<void> {
    const picked = await picker.showDirectoryPicker?.({ mode: "readwrite" });
    if (!picked) return;
    setProgress("Preparing verification…");
    const [{ createSHA256 }, transfer] = await Promise.all([import("hash-wasm"), startVerifiedTransfer(id)]);
    const directory = await picked.getDirectoryHandle(`asset-studio-${id.slice(0, 8)}-${transfer.id}`, { create: true });
    const files: { name: string; sha256: string }[] = [];
    for (const [index, file] of transfer.files.entries()) {
      setProgress(`Saving and verifying ${String(index + 1)} of ${String(transfer.files.length)} files…`);
      const handle = await directory.getFileHandle(file.name, { create: true });
      const writable = await handle.createWritable();
      let incoming: ReadableStream<Uint8Array>;
      try {
        incoming = await fetchBatchFile(file.url);
      } catch (error) {
        await writable.abort(error);
        throw error;
      }
      await incoming.pipeTo(writable);
      const saved = await handle.getFile();
      const hash = await createSHA256();
      const reader = saved.stream().getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          hash.update(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      files.push({ name: file.name, sha256: hash.digest("hex") });
    }
    await submitBatchChecksums(id, transfer.id, files);
    await qc.invalidateQueries({ queryKey: ["jobs"] });
  }

  return (
    <div className="grid gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {canVerify && !deleteAt && (
          <Button type="button" size="sm" disabled={busy} onClick={() => { void perform(save); }}>Save batch and verify</Button>
        )}
        <Button type="button" size="sm" disabled={busy} onClick={() => { void perform(async () => { setParts(await batchDownloadParts(id)); }); }}>
          {canVerify && !deleteAt ? "Download without verification" : "Download batch"}
        </Button>
        {deleteAt && (
          <>
            <span role="status">Server copies scheduled for deletion <time dateTime={deleteAt}>{new Date(deleteAt).toLocaleString()}</time>.</span>
            <Button type="button" size="sm" disabled={busy} onClick={() => {
              void perform(async () => {
                await cancelBatchDeletion(id);
                setParts([]);
                await qc.invalidateQueries({ queryKey: ["jobs"] });
              });
            }}>Cancel scheduled deletion</Button>
          </>
        )}
      </div>
      {!deleteAt && <p className="text-muted-foreground">{canVerify
        ? "Server copies are scheduled for deletion after all saved files pass verification."
        : "This browser cannot verify saved files. Downloading leaves the server copies available."}</p>}
      {progress && <p role="status">{progress}</p>}
      {error && <ErrorText>{error}</ErrorText>}
      {parts.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {parts.map(({ name, url }) => <li key={url}><Button asChild size="sm"><a href={url} download={name}>{name}</a></Button></li>)}
        </ul>
      )}
    </div>
  );
}
