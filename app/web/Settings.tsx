import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Plus, Server, ShieldCheck, Terminal, Trash2 } from "lucide-react";
import { useState, type ReactNode, type SyntheticEvent } from "react";
import {
  ApiError,
  createToken,
  fetchSettings,
  fetchTokens,
  revokeToken,
  saveSettings,
  type Health,
  type Settings as SettingsData,
} from "./api.ts";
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

function ComfyConfigForm({ settings, onUnauthorised }: { settings: SettingsData; onUnauthorised: () => void }): ReactNode {
  const qc = useQueryClient();
  const [comfyuiUrl, setComfyuiUrl] = useState(settings.comfyuiUrl);
  const [comfyInputDir, setComfyInputDir] = useState(settings.comfyInputDir);
  const [comfyOutputDir, setComfyOutputDir] = useState(settings.comfyOutputDir);
  const [retentionDays, setRetentionDays] = useState(String(settings.retentionDays));
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const dirty =
    comfyuiUrl.trim() !== settings.comfyuiUrl ||
    comfyInputDir.trim() !== settings.comfyInputDir ||
    comfyOutputDir.trim() !== settings.comfyOutputDir ||
    Number(retentionDays) !== settings.retentionDays;

  const update = useMutation({
    mutationFn: () =>
      saveSettings({
        comfyuiUrl: comfyuiUrl.trim(),
        comfyInputDir: comfyInputDir.trim(),
        comfyOutputDir: comfyOutputDir.trim(),
        retentionDays: Number.parseInt(retentionDays, 10),
      }),
    onSuccess: (next) => {
      qc.setQueryData(["settings"], next);
      void qc.invalidateQueries({ queryKey: ["health"] });
      setSavedNote("Settings saved — ComfyUI connection updated.");
    },
    onError: (err) => {
      setSavedNote(null);
      if (err instanceof ApiError && err.status === 401) onUnauthorised();
    },
  });

  const onSubmit = (e: SyntheticEvent): void => {
    e.preventDefault();
    setSavedNote(null);
    update.mutate();
  };

  return (
    <form onSubmit={onSubmit} className="grid gap-4 p-4 sm:p-5">
      <div className="grid gap-1.5">
        <label className="text-sm font-semibold" htmlFor="cfg-comfy-url">ComfyUI server URL</label>
        <Input
          id="cfg-comfy-url"
          type="url"
          spellCheck={false}
          value={comfyuiUrl}
          onChange={(e) => { setComfyuiUrl(e.target.value); setSavedNote(null); }}
          disabled={!settings.configWritable || update.isPending}
          placeholder="http://127.0.0.1:8188"
          required
        />
        <p className="text-xs text-muted-foreground">
          Local ComfyUI Desktop defaults to <code className="mono">http://127.0.0.1:8188</code>. Changes reconnect live.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <label className="text-sm font-semibold" htmlFor="cfg-comfy-input">ComfyUI input folder</label>
          <Input
            id="cfg-comfy-input"
            spellCheck={false}
            value={comfyInputDir}
            onChange={(e) => { setComfyInputDir(e.target.value); setSavedNote(null); }}
            disabled={!settings.configWritable || update.isPending}
            required
          />
        </div>
        <div className="grid gap-1.5">
          <label className="text-sm font-semibold" htmlFor="cfg-comfy-output">ComfyUI output folder</label>
          <Input
            id="cfg-comfy-output"
            spellCheck={false}
            value={comfyOutputDir}
            onChange={(e) => { setComfyOutputDir(e.target.value); setSavedNote(null); }}
            disabled={!settings.configWritable || update.isPending}
            required
          />
        </div>
      </div>

      <div className="grid gap-1.5 sm:max-w-xs">
        <label className="text-sm font-semibold" htmlFor="cfg-retention">Verified batch retention (days)</label>
        <Input
          id="cfg-retention"
          type="number"
          min={1}
          max={3650}
          value={retentionDays}
          onChange={(e) => { setRetentionDays(e.target.value); setSavedNote(null); }}
          disabled={!settings.configWritable || update.isPending}
          required
        />
      </div>

      {update.error && <ErrorText>{update.error instanceof Error ? update.error.message : "Could not save settings."}</ErrorText>}
      {savedNote && (
        <p role="status" className="text-sm text-[var(--vh-tint-ok)]">
          {savedNote}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <dl className="settings-meta">
          <div>
            <dt>Listen</dt>
            <dd className="mono">{settings.listen}</dd>
          </div>
          <div>
            <dt>Data folder</dt>
            <dd className="mono">{settings.dataDir}</dd>
          </div>
          {settings.configPath && (
            <div>
              <dt>Config file</dt>
              <dd className="mono">{settings.configPath}</dd>
            </div>
          )}
        </dl>
        {settings.configWritable && (
          <Button type="submit" variant="primary" disabled={!dirty || update.isPending}>
            {update.isPending ? "Saving…" : "Save settings"}
          </Button>
        )}
      </div>
    </form>
  );
}

export function SettingsPage({ health, onUnauthorised }: { health: Health | undefined; onUnauthorised: () => void }): ReactNode {
  const qc = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: async ({ signal }) => {
      try {
        return await fetchSettings(signal);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) onUnauthorised();
        throw e;
      }
    },
  });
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

  const settings = settingsQuery.data;
  const tokens = tokensQuery.data ?? [];
  const origin = window.location.origin;
  const comfyState = health?.comfyui ?? "offline";
  const comfyBadge = comfyState === "reachable" ? "done" : comfyState === "incompatible" ? undefined : "failed";
  const comfyLabel =
    comfyState === "reachable"
      ? `Connected${health?.comfyuiVersion ? ` · v${health.comfyuiVersion}` : ""}`
      : comfyState === "incompatible"
        ? `Incompatible${health?.comfyuiVersion ? ` (${health.comfyuiVersion})` : ""}`
        : "Offline";

  const sampleToken = freshToken?.token ?? "<YOUR_API_TOKEN>";
  const curlSnippet = `curl -H "Authorization: Bearer ${sampleToken}" "${origin}/api/jobs"`;
  const psSnippet = `$headers = @{ Authorization = "Bearer ${sampleToken}" }\nInvoke-RestMethod -Uri "${origin}/api/jobs" -Headers $headers`;

  return (
    <section data-screen="settings" className="grid w-full max-w-4xl gap-5">
      <div className="settings-overview" aria-label="System overview">
        <div className="settings-stat">
          <span className="settings-stat-label">ComfyUI</span>
          <div className="flex items-center gap-2">
            <span className="connection-dot" data-state={comfyState} aria-hidden="true" />
            <span data-badge={comfyBadge}>{comfyLabel}</span>
          </div>
        </div>
        <div className="settings-stat">
          <span className="settings-stat-label">Authentication</span>
          <strong className="flex items-center gap-1.5 text-sm">
            <ShieldCheck size={15} className="text-primary" aria-hidden="true" />
            {settings?.authMode === "workos" ? "WorkOS + Bearer tokens" : "Access token + Bearer tokens"}
          </strong>
        </div>
        <div className="settings-stat">
          <span className="settings-stat-label">Voice worker</span>
          <span data-badge={health?.speech ? "done" : undefined}>{health?.speech ? "Ready" : "Not connected"}</span>
        </div>
        <div className="settings-stat">
          <span className="settings-stat-label">Build</span>
          <strong className="mono text-sm">
            {settings ? `${settings.version} (${settings.commit.slice(0, 7)})` : "Loading…"}
          </strong>
        </div>
      </div>

      {/* Agent API Tokens */}
      <Card className="overflow-hidden">
        <div className="panel-heading">
          <div className="flex items-start gap-2.5">
            <KeyRound size={17} className="mt-0.5 flex-none text-primary" aria-hidden="true" />
            <div>
              <h2 id="tokens-heading">Agent &amp; API tokens</h2>
              <p className="text-xs text-muted-foreground">
                Issue dedicated Bearer tokens for AI agents, scripts, and <code className="mono">download-batch.py</code>.
              </p>
            </div>
          </div>
          {settings && settings.staticApiTokenCount > 0 && (
            <span data-badge="">{`+${String(settings.staticApiTokenCount)} static env/config`}</span>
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
                placeholder="e.g. Antigravity Agent, Blender script"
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
            <div className="token-reveal" role="status" aria-live="polite">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="text-sm text-[var(--vh-tint-ok)]">{`Token created for "${freshToken.name}"`}</strong>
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
              No managed API tokens yet. Generate one above so agents can authenticate with{" "}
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

      {/* ComfyUI & Storage Settings */}
      <Card className="overflow-hidden">
        <div className="panel-heading">
          <div className="flex items-start gap-2.5">
            <Server size={17} className="mt-0.5 flex-none text-primary" aria-hidden="true" />
            <div>
              <h2 id="comfy-settings-heading">ComfyUI &amp; storage</h2>
              <p className="text-xs text-muted-foreground">
                Connection URL, shared folders, and verified-batch cleanup window.
              </p>
            </div>
          </div>
          {settings && (
            <span data-badge={settings.configWritable ? "done" : undefined}>
              {settings.configWritable ? "Editable" : "Read-only config"}
            </span>
          )}
        </div>

        {settingsQuery.isPending ? (
          <p className="p-4 text-sm text-muted-foreground">Loading settings…</p>
        ) : settingsQuery.error || !settings ? (
          <div className="p-4"><ErrorText>Could not load settings.</ErrorText></div>
        ) : (
          <ComfyConfigForm
            key={`${settings.comfyuiUrl}|${settings.comfyInputDir}|${settings.comfyOutputDir}|${String(settings.retentionDays)}`}
            settings={settings}
            onUnauthorised={onUnauthorised}
          />
        )}
      </Card>

      {/* Quick Agent Connect */}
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
        </div>
        <div className="grid gap-3 p-4 sm:p-5">
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-muted-foreground">curl</span>
              <CopyButton value={curlSnippet} label="Copy" />
            </div>
            <pre className="code-snippet mono">{curlSnippet}</pre>
          </div>
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-muted-foreground">PowerShell</span>
              <CopyButton value={psSnippet} label="Copy" />
            </div>
            <pre className="code-snippet mono">{psSnippet}</pre>
          </div>
        </div>
      </Card>
    </section>
  );
}
