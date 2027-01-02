import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, Terminal, Trash2 } from "lucide-react";
import { useState, type ReactNode, type SyntheticEvent } from "react";
import { ApiError, createToken, fetchTokens, revokeToken } from "./api.ts";
import { ErrorText } from "./common.tsx";
import { Button } from "./components/ui/button.tsx";
import { Card } from "./components/ui/card.tsx";
import { Input } from "./components/ui/input.tsx";

function formatIsoDate(iso: string | null): string {
  if (!iso) return "Never used";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function CopyButton({ value, label, copiedLabel = "Copied" }: { value: string; label: string; copiedLabel?: string }): ReactNode {
  const [copied, setCopied] = useState(false);
  const onCopy = (): void => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => { setCopied(false); }, 2000);
    });
  };
  return (
    <Button type="button" size="sm" onClick={onCopy}>
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span>{copied ? copiedLabel : label}</span>
    </Button>
  );
}

export function TokensPage({ onUnauthorised }: { onUnauthorised: () => void }): ReactNode {
  const qc = useQueryClient();
  const tokensQuery = useQuery({
    queryKey: ["tokens"],
    queryFn: async ({ signal }) => {
      try {
        return await fetchTokens(signal);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) onUnauthorised();
        throw e;
      }
    },
  });

  const [tokenName, setTokenName] = useState("");
  const [freshToken, setFreshToken] = useState<{ token: string; name: string } | null>(null);

  const create = useMutation({
    mutationFn: (name: string) => createToken(name),
    onSuccess: (res) => {
      setFreshToken({ token: res.token, name: res.record.name });
      setTokenName("");
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) onUnauthorised();
    },
  });

  const revoke = useMutation({
    mutationFn: (id: string) => revokeToken(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 401) onUnauthorised();
    },
  });

  const onCreateToken = (e: SyntheticEvent): void => {
    e.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) return;
    create.mutate(trimmed);
  };

  const data = tokensQuery.data;
  const tokens = data?.tokens ?? [];
  const sampleToken = freshToken?.token ?? "<YOUR_API_TOKEN>";
  const curlSnippet = `curl -H "Authorization: Bearer ${sampleToken}" "${window.location.origin}/api/jobs"`;

  return (
    <section data-screen="tokens" className="grid w-full max-w-3xl gap-5">
      <Card className="overflow-hidden">
        <div className="panel-heading">
          <div className="flex items-start gap-2.5">
            <KeyRound size={17} className="mt-0.5 flex-none text-primary" aria-hidden="true" />
            <div>
              <h2 id="tokens-heading">Agent &amp; API tokens</h2>
              <p className="text-xs text-muted-foreground">
                Issue dedicated Bearer tokens for agents, scripts, and <code className="mono">scripts/download-batch.py</code>.
              </p>
            </div>
          </div>
          {data && (
            <span data-badge="">
              {data.authMode === "workos" ? "WorkOS + Bearer" : "Access token + Bearer"}
              {data.staticCount > 0 ? ` · +${String(data.staticCount)} static` : ""}
            </span>
          )}
        </div>

        <div className="grid gap-4 p-4 sm:p-5">
          <form onSubmit={onCreateToken} className="flex flex-wrap items-end gap-2.5">
            <div className="grid min-w-52 flex-1 gap-1.5">
              <label className="text-sm font-semibold" htmlFor="new-token-name">New token label</label>
              <Input
                id="new-token-name"
                value={tokenName}
                onChange={(e) => { setTokenName(e.target.value); }}
                placeholder="e.g. Batch downloader, CI agent"
                maxLength={60}
                required
              />
            </div>
            <Button type="submit" variant="primary" disabled={create.isPending || tokenName.trim().length === 0}>
              <Plus size={16} aria-hidden="true" />
              <span>{create.isPending ? "Generating…" : "Generate token"}</span>
            </Button>
          </form>

          {create.error && <ErrorText>{create.error instanceof Error ? create.error.message : "Could not generate token."}</ErrorText>}
          {revoke.error && <ErrorText>{revoke.error instanceof Error ? revoke.error.message : "Could not revoke token."}</ErrorText>}

          {freshToken && (
            <div className="token-reveal" role="status" aria-live="polite" data-badge="done">
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <strong className="text-sm">{`Token created for "${freshToken.name}"`}</strong>
                <div className="flex flex-wrap gap-2">
                  <CopyButton value={freshToken.token} label="Copy token" />
                  <Button type="button" variant="ghost" size="sm" onClick={() => { setFreshToken(null); }}>Dismiss</Button>
                </div>
              </div>
              <code className="token-secret mono">{freshToken.token}</code>
              <p className="text-xs text-muted-foreground">
                Copy this secret now — only its SHA-256 hash is stored, so it will not be shown again.
              </p>
            </div>
          )}

          {tokensQuery.isPending ? (
            <p className="text-sm text-muted-foreground">Loading tokens…</p>
          ) : tokensQuery.error ? (
            <ErrorText>Could not load API tokens.</ErrorText>
          ) : tokens.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
              No managed API tokens yet. Generate one above to authenticate API calls with{" "}
              <code className="mono">Authorization: Bearer &lt;token&gt;</code>.
            </div>
          ) : (
            <ul className="grid gap-2">
              {tokens.map((t) => (
                <li key={t.id} className="token-row">
                  <div className="grid min-w-0 gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="truncate text-sm">{t.name}</strong>
                      <code className="mono rounded bg-background px-1.5 py-0.5 text-xs text-muted-foreground">{`${t.prefix}…`}</code>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {`Created ${formatIsoDate(t.createdAt)} · Last used: ${formatIsoDate(t.lastUsedAt)}`}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={revoke.isPending}
                    onClick={() => { revoke.mutate(t.id); }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>Revoke</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="panel-heading">
          <div className="flex items-start gap-2.5">
            <Terminal size={17} className="mt-0.5 flex-none text-primary" aria-hidden="true" />
            <div>
              <h2>Connect an agent</h2>
              <p className="text-xs text-muted-foreground">
                Unauthenticated API calls respond <code className="mono">401</code> with{" "}
                <code className="mono">WWW-Authenticate: Bearer</code>.
              </p>
            </div>
          </div>
          <CopyButton value={curlSnippet} label="Copy" />
        </div>
        <div className="p-4 sm:p-5">
          <pre className="code-snippet mono">{curlSnippet}</pre>
        </div>
      </Card>
    </section>
  );
}
