import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { signedModelPath } from "./arlink.ts";
import { makeCookieValue } from "./auth.ts";
import { createServer } from "./http.ts";
import { TEST_TOKEN, testDirs } from "./testkit.ts";

const redirectUri = "https://studio.example.com/api/auth/workos/callback";
const allowedEmails = ["owner@example.com", "friend@example.com"];

test("WorkOS mode accepts only verified, allowlisted users and rejects legacy credentials", async () => {
  const dirs = testDirs({
    workos: {
      clientId: "client_fixture",
      redirectUri,
      sessionSecret: "z".repeat(43),
      allowedEmails,
    },
  });
  let exchanges = 0;
  let identity: unknown;
  let challenge = "";
  const server = createServer(dirs.config, {
    workosFetch: (url, init) => {
      exchanges++;
      expect(url).toBe("https://api.workos.com/user_management/authenticate");
      expect(init.method).toBe("POST");
      if (typeof init.body !== "string") throw new Error("Missing WorkOS request body");
      const body = JSON.parse(init.body) as Record<string, string>;
      expect(body).toMatchObject({ client_id: "client_fixture", code: "fixture-code", grant_type: "authorization_code" });
      expect(createHash("sha256").update(body.code_verifier ?? "").digest("base64url")).toBe(challenge);
      return Promise.resolve(Response.json({ user: identity }));
    },
  });
  const request = (path: string, init?: RequestInit): Promise<Response> =>
    fetch(new URL(path, server.url), { redirect: "manual", ...init });
  try {
    expect(await (await request("/api/session")).json()).toEqual({ signedIn: false, method: "workos" });
    expect((await request("/api/session", { method: "POST", body: JSON.stringify({ token: TEST_TOKEN }) })).status).toBe(405);
    expect((await request("/api/jobs", { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).status).toBe(401);
    const old = makeCookieValue(TEST_TOKEN, Math.floor(Date.now() / 1000));
    expect((await request("/api/jobs", { headers: { cookie: `session=${old}` } })).status).toBe(401);
    const oldArLink = signedModelPath(TEST_TOKEN, "85cf98c8-12b6-48f4-96b8-320a3f9435a2", Date.now());
    expect((await request(oldArLink)).status).toBe(401);

    const begin = async (): Promise<{ cookie: string; state: string }> => {
      const login = await request("/api/auth/workos/login?returnTo=%2F%3Ftab%3Dlibrary");
      const auth = new URL(login.headers.get("location") ?? "");
      expect(auth.origin + auth.pathname).toBe("https://api.workos.com/user_management/authorize");
      expect(auth.searchParams.get("redirect_uri")).toBe(redirectUri);
      expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
      challenge = auth.searchParams.get("code_challenge") ?? "";
      expect(challenge).toBeTruthy();
      const cookie = login.headers.get("set-cookie") ?? "";
      expect(cookie).toContain("HttpOnly; Secure; SameSite=Lax");
      return { cookie: cookie.split(";")[0] ?? "", state: auth.searchParams.get("state") ?? "" };
    };
    const callback = (state: string, cookie: string): Promise<Response> =>
      request(`/api/auth/workos/callback?code=fixture-code&state=${state}`, { headers: { cookie } });

    const attempt = await begin();
    expect((await callback("wrong-state", attempt.cookie)).headers.get("location")).toBe("/?sign-in=failed");
    expect((await callback(attempt.state, "")).headers.get("location")).toBe("/?sign-in=failed");
    expect(exchanges).toBe(0);

    for (identity of [{ email: allowedEmails[0], email_verified: false }, { email: "other@example.com", email_verified: true }]) {
      const flow = await begin();
      const denied = await callback(flow.state, flow.cookie);
      expect(denied.headers.get("location")).toBe("/?sign-in=failed");
      expect(denied.headers.getSetCookie().some((cookie) => cookie.startsWith("session="))).toBe(false);
    }

    for (const email of allowedEmails) {
      identity = { email: email.toUpperCase(), email_verified: true };
      const flow = await begin();
      const signedIn = await callback(flow.state, flow.cookie);
      expect(signedIn.headers.get("location")).toBe("/?tab=library");
      const session = signedIn.headers.getSetCookie().find((cookie) => cookie.startsWith("session=")) ?? "";
      expect(session).toContain("HttpOnly; Secure; SameSite=Strict");
      expect((await request("/api/jobs", { headers: { cookie: session.split(";")[0] ?? "" } })).status).toBe(200);
    }
    expect(exchanges).toBe(4);
  } finally {
    await server.stop();
    dirs.cleanup();
  }
});

test("WorkOS mode advertises Bearer auth on 401 and accepts dedicated API tokens while still rejecting the legacy token", async () => {
  const apiToken = "k".repeat(43);
  const dirs = testDirs({
    apiTokens: [apiToken],
    workos: {
      clientId: "client_fixture",
      redirectUri,
      sessionSecret: "z".repeat(43),
      allowedEmails,
    },
  });
  const server = createServer(dirs.config, { tracker: false });
  const request = (path: string, init?: RequestInit): Promise<Response> =>
    fetch(new URL(path, server.url), { redirect: "manual", ...init });
  try {
    const unauth = await request("/api/jobs");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe('Bearer realm="Asset Studio"');
    expect(((await unauth.json()) as { error: string }).error).toContain("Authorization: Bearer");

    // Legacy config.token is still refused in WorkOS mode
    const legacy = await request("/api/jobs", { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    expect(legacy.status).toBe(401);
    expect(legacy.headers.get("www-authenticate")).toBe('Bearer realm="Asset Studio"');

    // Dedicated API token succeeds for agent API calls (case-insensitive Bearer scheme)
    expect((await request("/api/jobs", { headers: { authorization: `Bearer ${apiToken}` } })).status).toBe(200);
    expect((await request("/api/jobs", { headers: { authorization: `bearer ${apiToken}` } })).status).toBe(200);

    // Browser token sign-in remains disabled in WorkOS mode
    expect((await request("/api/session", { method: "POST", body: JSON.stringify({ token: apiToken }) })).status).toBe(405);
  } finally {
    await server.stop();
    dirs.cleanup();
  }
});
