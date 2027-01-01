// HTTP server: routing, authentication and the JSON API. The page and its assets are served by `static.ts`.
import type { Server } from "bun";
import { SPEECH_REVISION } from "../pipeline/speech.ts";
import { signedModelPath, verifySignedModel } from "./arlink.ts";
import { downloadAsset, speechAudio } from "./assets.ts";
import { clientAddress, defaultTrustedPeers, FailureLimiter, makeCookieValue, readCookie, sameSecret, SESSION_COOKIE, sessionCookieHeader, verifyCookieValue } from "./auth.ts";
import { createBatch } from "./batches.ts";
import type { Config } from "./config.ts";
import { completeAsset } from "./files.ts";
import { getJob, jobView, listJobs, requestCancel, retryJob, type JobRow, type QueueInfo } from "./jobs.ts";
import { buildSettingsView, updateSettings } from "./settings.ts";
import { openStore, type Store } from "./store.ts";
import { createTokenStore, TokenStoreError } from "./tokens.ts";
import { APP_COMMIT, APP_VERSION } from "./version.ts";
import { finishWorkOS, startWorkOS, WORKOS_CALLBACK, WORKOS_LOGIN, workosSessionKey, type WorkOSFetch } from "./workos.ts";
import { createReporter } from "../cli/report.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MiB = 1024 * 1024;

export type ComfyState = "reachable" | "offline" | "incompatible";

/** What the HTTP layer needs from the tracker. */
export interface TrackerView {
  health(): { comfyui: ComfyState; version: string | null };
  speechReady?(): boolean;
  structuredSpeechReady?(): boolean;
  queueInfo(promptId: string | null): QueueInfo | null;
  /** A small source image for an unfinished job, or null when there is none yet (Design > HTTP API). */
  sourcePreview(job: JobRow): string | null;
  stop(): Promise<void>;
}

export interface ExtraRoutes {
  /** Handles authenticated /api routes the core does not know; returns null when it does not match. */
  api?(req: Request, url: URL, store: Store): Promise<Response | null> | Response | null;
  /** Handles non-/api paths (the page). */
  page?(req: Request, url: URL): Promise<Response> | Response;
}

export interface ServerOptions {
  now?: () => number;
  workosFetch?: WorkOSFetch;
  trustedPeers?: Set<string>;
  /** Single-use loopback launch code that exchanges for a session cookie and redirects to `/`. */
  localLaunchCode?: string;
  /** Lifetime of localLaunchCode in milliseconds (default 2 minutes). */
  localLaunchTtlMs?: number;
  /** Path to the active config.yaml file, when editable from the Settings UI/API. */
  configPath?: string;
  /** Called after PATCH /api/settings writes updated config values. */
  onConfigUpdate?: (config: Config) => void;
  /** false: no tracker (tests of the HTTP layer). A factory: build one around the store. */
  tracker?: false | ((store: Store) => TrackerView);
  routes?: ExtraRoutes;
  /** Where operational log lines go; the default writes them to standard output. */
  log?: (line: string) => void;
}

export interface RunningServer {
  url: string;
  store: Store;
  tracker: TrackerView | null;
  stop(): Promise<void>;
}

function err(status: number, message: string, headers?: Record<string, string>): Response {
  return Response.json({ error: message }, { status, ...(headers ? { headers } : {}) });
}

function readBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1] ?? null;
}

export function createServer(config: Config, opts: ServerOptions = {}): RunningServer {
  const now = opts.now ?? Date.now;
  const workos = config.workos;
  const sessionKey = workos ? workosSessionKey(workos) : config.token;
  const modelKey = workos?.sessionSecret ?? config.token;
  const bearerTokens: readonly string[] = workos
    ? [...(config.apiTokens ?? [])]
    : [...new Set([config.token, ...(config.apiTokens ?? [])])];
  const signInMessage = workos
    ? (bearerTokens.length > 0
      ? "Sign in with WorkOS or send an Authorization: Bearer <token> header."
      : "Sign in with WorkOS, or configure ASSET_STUDIO_API_TOKENS to authenticate API clients with Authorization: Bearer <token>.")
    : "Sign in with the access token or send an Authorization: Bearer <token> header.";
  const store = openStore(config.dataDir);
  const tokenStore = createTokenStore(config.dataDir, now);
  const trusted = opts.trustedPeers ?? defaultTrustedPeers();
  const limiter = new FailureLimiter(now);
  const tracker = opts.tracker ? opts.tracker(store) : null;
  const log = opts.log ?? ((line: string): void => { createReporter().step(line); });
  let launchCodeRemaining: string | null = opts.localLaunchCode ?? null;
  const launchCodeExpiresAt = now() + (opts.localLaunchTtlMs ?? 120_000);
  const queueInfo = (id: string | null): QueueInfo | null => tracker?.queueInfo(id) ?? null;
  const previewOf = (row: JobRow): string | null => (row.state === "pending" || row.state === "submitted" ? (tracker?.sourcePreview(row) ?? null) : null);

  function hasSession(req: Request): boolean {
    const cookie = readCookie(req, SESSION_COOKIE);
    return cookie !== null && verifyCookieValue(sessionKey, cookie, now());
  }

  function authorised(req: Request): boolean {
    const bearer = readBearerToken(req);
    if (bearer !== null) {
      let matched = false;
      for (const candidate of bearerTokens) {
        if (sameSecret(bearer, candidate)) matched = true;
      }
      if (matched || tokenStore.verify(bearer)) return true;
    }
    return hasSession(req);
  }

  function unauthorised(message: string): Response {
    return err(401, message, { "www-authenticate": 'Bearer realm="Asset Studio"' });
  }

  function presentedCredentials(req: Request): boolean {
    return req.headers.has("authorization") || readCookie(req, SESSION_COOKIE) !== null;
  }

  async function handle(req: Request, peer: string): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      return opts.routes?.page ? opts.routes.page(req, url) : new Response("Not found", { status: 404 });
    }
    const client = clientAddress(peer, req.headers.get("x-forwarded-for"), trusted);
    const failed = (): Response => {
      if (limiter.overLimit(client)) return err(429, "Too many failed sign-in attempts; wait a minute.");
      limiter.record(client);
      return unauthorised(signInMessage);
    };

    if (path === "/api/health" && req.method === "GET") {
      const h = tracker?.health() ?? { comfyui: "offline" as const, version: null };
      const speech = tracker?.speechReady?.() ?? false;
      const structuredSpeech = tracker?.structuredSpeechReady?.() ?? false;
      return Response.json({
        version: APP_VERSION, commit: APP_COMMIT, comfyui: h.comfyui, comfyuiVersion: h.version, speech,
        speechModes: speech ? ["design"] : [],
        speechCheckpoints: structuredSpeech ? { design: SPEECH_REVISION } : {},
        structuredSpeech,
      });
    }
    if (path === "/api/session" && req.method === "GET") {
      // Lets the page learn whether its cookie is valid without a failing call. It looks at the cookie
      // alone (a bearer token here could be used to test tokens) and never counts as a failure.
      return Response.json(workos ? { signedIn: hasSession(req), method: "workos" } : { signedIn: hasSession(req) },
        { headers: { "cache-control": "no-store" } });
    }
    if (workos && req.method === "GET") {
      if (path === WORKOS_LOGIN) return startWorkOS(workos, url);
      if (path === WORKOS_CALLBACK) return finishWorkOS(req, url, workos, sessionKey, now, opts.workosFetch ?? fetch);
    }
    if (path === "/api/auth/local-launch" && req.method === "GET" && !workos && opts.localLaunchCode !== undefined) {
      const code = url.searchParams.get("code") ?? "";
      const isLoopback = client === "127.0.0.1" || client === "::1";
      if (!isLoopback || launchCodeRemaining === null || now() > launchCodeExpiresAt || !sameSecret(code, launchCodeRemaining)) {
        return err(403, "Launch link is invalid or has expired.");
      }
      launchCodeRemaining = null;
      const value = makeCookieValue(config.token, Math.floor(now() / 1000));
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "cache-control": "no-store",
          "set-cookie": sessionCookieHeader(value),
        },
      });
    }
    if (path === "/api/session" && req.method === "POST") {
      if (workos) return err(405, "Sign in with WorkOS.");
      let token: unknown;
      try {
        token = ((await req.json()) as { token?: unknown }).token;
      } catch {
        token = undefined;
      }
      if (typeof token !== "string" || !sameSecret(token, config.token)) return failed();
      const value = makeCookieValue(config.token, Math.floor(now() / 1000));
      return new Response(null, { status: 204, headers: { "set-cookie": sessionCookieHeader(value) } });
    }
    // A signed GLB link (Scene Viewer cannot send the cookie): served without a session when the signature
    // holds; a wrong or expired one counts as a failed authentication.
    const glbMatch = /^\/api\/assets\/([^/]+)\/model\.glb$/.exec(path);
    if (glbMatch && req.method === "GET" && (url.searchParams.has("exp") || url.searchParams.has("sig"))) {
      const id = glbMatch[1] ?? "";
      if (!UUID.test(id) || !verifySignedModel(modelKey, id, url.searchParams.get("exp") ?? "", url.searchParams.get("sig") ?? "", now())) return failed();
      const res = downloadAsset(store, config, id, "model.glb");
      if (res.ok) {
        res.headers.set("cache-control", "private, no-store");
        log(`signed GLB ${id} for ${client} (${req.headers.get("user-agent") ?? "no user agent"})`);
      }
      return res;
    }
    if (!authorised(req)) {
      return presentedCredentials(req) ? failed() : unauthorised(signInMessage);
    }

    if (path === "/api/settings" && req.method === "GET") {
      return Response.json(buildSettingsView(config, opts.configPath), { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/settings" && req.method === "PATCH") {
      return updateSettings(req, config, opts.configPath, opts.onConfigUpdate);
    }
    if (path === "/api/tokens" && req.method === "GET") {
      return Response.json({ tokens: tokenStore.list() }, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/api/tokens" && req.method === "POST") {
      let rawName: unknown;
      try {
        rawName = ((await req.json()) as { name?: unknown }).name;
      } catch {
        return err(400, "Request body must be valid JSON.");
      }
      if (typeof rawName !== "string") return err(422, "name must be a string.");
      try {
        const created = tokenStore.create(rawName);
        return Response.json(created, { status: 201, headers: { "cache-control": "no-store" } });
      } catch (e) {
        if (e instanceof TokenStoreError) return err(e.status, e.message);
        throw e;
      }
    }
    const tokenMatch = /^\/api\/tokens\/([^/]+)$/.exec(path);
    if (tokenMatch && req.method === "DELETE") {
      const id = tokenMatch[1] ?? "";
      if (!UUID.test(id)) return err(404, "No such API token.");
      return tokenStore.revoke(id) ? new Response(null, { status: 204 }) : err(404, "No such API token.");
    }

    if (path === "/api/batches" && req.method === "POST") return createBatch(req, { store, config, now, speechReady: tracker?.speechReady?.() ?? false, structuredSpeechReady: tracker?.structuredSpeechReady?.() ?? false });
    if (path === "/api/jobs" && req.method === "GET") {
      const media = url.searchParams.get("media") === "speech" ? "speech" : "model";
      return Response.json({ jobs: listJobs(store, config, { state: url.searchParams.get("state"), batch: url.searchParams.get("batch"), media }, queueInfo, (r) => previewOf(r) !== null) });
    }
    const audioMatch = /^\/api\/assets\/([^/]+)\/audio\.wav$/.exec(path);
    if (audioMatch && req.method === "GET") {
      const id = audioMatch[1] ?? "";
      if (!UUID.test(id)) return err(404, "No such voice take.");
      return speechAudio(store, config, id, req.headers.get("range"), url.searchParams.has("download"));
    }
    const previewMatch = /^\/api\/jobs\/([^/]+)\/source-preview$/.exec(path);
    if (previewMatch && req.method === "GET") {
      const id = previewMatch[1] ?? "";
      const job = UUID.test(id) ? getJob(store, id) : null;
      const file = job ? previewOf(job) : null;
      if (!file) return err(404, "No source image yet.");
      const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
      const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
      return new Response(Bun.file(file), { headers: { "content-type": type, "cache-control": "private, max-age=60" } });
    }
    const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(cancel|retry))?$/.exec(path);
    if (jobMatch) {
      const id = jobMatch[1] ?? "";
      const action = jobMatch[2];
      if (!UUID.test(id)) return err(404, "No such job.");
      if (!action && req.method === "GET") {
        const job = getJob(store, id);
        return job ? Response.json({ job: jobView(job, job.state === "submitted" ? queueInfo(job.prompt_id) : null, previewOf(job) !== null, config) }) : err(404, "No such job.");
      }
      if (action && req.method === "POST") {
        const result = action === "cancel" ? requestCancel(store, id) : retryJob(store, config, id, now());
        return result.ok ? new Response(null, { status: 202 }) : err(result.status, result.error);
      }
    }
    const arMatch = /^\/api\/assets\/([^/]+)\/ar-link$/.exec(path);
    if (arMatch && req.method === "GET") {
      const id = arMatch[1] ?? "";
      const job = UUID.test(id) ? getJob(store, id) : null;
      if (!job || job.state !== "done" || !completeAsset(config, id)) return err(404, "No such asset.");
      return Response.json({ url: signedModelPath(modelKey, id, now()) }, { headers: { "cache-control": "no-store" } });
    }
    const extra = await opts.routes?.api?.(req, url, store);
    if (extra) return extra;
    return err(404, "Not found.");
  }

  const [host, portText] = splitListen(config.listen);
  const server: Server<undefined> = Bun.serve({
    hostname: host,
    port: Number(portText),
    maxRequestBodySize: 256 * MiB,
    idleTimeout: 120,
    fetch: (req, srv) => handle(req, srv.requestIP(req)?.address ?? "0.0.0.0"),
  });
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${String(server.port)}`,
    store,
    tracker,
    stop: async () => {
      await tracker?.stop();
      await server.stop(true);
      store.close();
    },
  };
}

function splitListen(listen: string): [string, string] {
  const i = listen.lastIndexOf(":");
  return [listen.slice(0, i), listen.slice(i + 1)];
}
