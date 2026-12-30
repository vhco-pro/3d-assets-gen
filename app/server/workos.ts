import { createHash, createHmac, randomBytes } from "node:crypto";
import { makeCookieValue, readCookie, sameSecret, sessionCookieHeader } from "./auth.ts";

const WORKOS_URL = "https://api.workos.com/user_management";
const FLOW_COOKIE = "__Host-asset-studio-oauth";
const FLOW_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";
const FLOW_SECONDS = 600;
const NONCE = /^[A-Za-z0-9_-]{43}$/;

export const WORKOS_LOGIN = "/api/auth/workos/login";
export const WORKOS_CALLBACK = "/api/auth/workos/callback";

export interface WorkOSConfig {
  clientId: string;
  redirectUri: string;
  sessionSecret: string;
  allowedEmails: readonly string[];
}

export type WorkOSFetch = (url: string, init: RequestInit) => Promise<Response>;

export function workosSessionKey(config: WorkOSConfig): string {
  const identity = JSON.stringify([config.clientId, [...config.allowedEmails].sort()]);
  return createHmac("sha256", config.sessionSecret).update("asset-studio-workos-session\0").update(identity).digest("base64url");
}

function returnPath(raw: string | null): string {
  // Asset Studio routes are query parameters on the root page.
  return raw?.startsWith("/?") && raw.length <= 1024 && !/[\r\n]/.test(raw) ? raw : "/";
}

function redirect(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export function startWorkOS(config: WorkOSConfig, url: URL): Response {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const destination = returnPath(url.searchParams.get("returnTo"));
  const authorize = new URL(`${WORKOS_URL}/authorize`);
  authorize.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    provider: "authkit",
    response_type: "code",
    screen_hint: "sign-in",
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  const flow = Buffer.from(JSON.stringify([state, verifier, destination])).toString("base64url");
  return redirect(authorize.href, `${FLOW_COOKIE}=${flow}; Max-Age=${String(FLOW_SECONDS)}; ${FLOW_ATTRIBUTES}`);
}

function readFlow(req: Request): [string, string, string] | null {
  const cookie = readCookie(req, FLOW_COOKIE);
  if (!cookie || cookie.length > 1600 || !/^[A-Za-z0-9_-]+$/.test(cookie)) return null;
  try {
    const flow: unknown = JSON.parse(Buffer.from(cookie, "base64url").toString("utf8"));
    if (!Array.isArray(flow) || flow.length !== 3) return null;
    const [state, verifier, destination] = flow as unknown[];
    if (typeof state !== "string" || !NONCE.test(state) || typeof verifier !== "string" || !NONCE.test(verifier) ||
        typeof destination !== "string") return null;
    return [state, verifier, returnPath(destination)];
  } catch {
    return null;
  }
}

export async function finishWorkOS(
  req: Request, url: URL, config: WorkOSConfig, sessionKey: string, now: () => number, exchange: WorkOSFetch,
): Promise<Response> {
  const clearFlow = `${FLOW_COOKIE}=; Max-Age=0; ${FLOW_ATTRIBUTES}`;
  const denied = (): Response => redirect("/?sign-in=failed", clearFlow);
  const flow = readFlow(req);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!flow || !state || !sameSecret(flow[0], state) || !code || url.searchParams.has("error")) return denied();

  try {
    const response = await exchange(`${WORKOS_URL}/authenticate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: config.clientId,
        code,
        code_verifier: flow[1],
        grant_type: "authorization_code",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return denied();
    const result: unknown = await response.json();
    if (typeof result !== "object" || result === null || !("user" in result)) return denied();
    const user = result.user;
    if (typeof user !== "object" || user === null || !("email_verified" in user) || user.email_verified !== true ||
        !("email" in user) || typeof user.email !== "string" || !config.allowedEmails.includes(user.email.toLowerCase())) {
      return denied();
    }
  } catch {
    return denied();
  }

  return redirect(flow[2], clearFlow, sessionCookieHeader(makeCookieValue(sessionKey, Math.floor(now() / 1000))));
}
