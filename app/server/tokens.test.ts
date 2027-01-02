import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCookieValue } from "./auth.ts";
import { createTokenStore } from "./tokens.ts";
import { workosSessionKey } from "./workos.ts";
import { createServer } from "./http.ts";
import { TEST_TOKEN, testDirs } from "./testkit.ts";

function session(key: string): { cookie: string } {
  return { cookie: `session=${makeCookieValue(key, Math.floor(Date.now() / 1000))}` };
}

test("managed API tokens can be created, used as Bearer credentials in WorkOS mode, and revoked", async () => {
  const seedApiToken = "s".repeat(43);
  const dirs = testDirs({
    apiTokens: [seedApiToken],
    workos: {
      clientId: "client_fixture",
      redirectUri: "https://studio.example.com/api/auth/workos/callback",
      sessionSecret: "z".repeat(43),
      allowedEmails: ["owner@example.com"],
    },
  });
  if (!dirs.config.workos) throw new Error("Missing WorkOS fixture");
  const admin = session(workosSessionKey(dirs.config.workos));
  const srv = createServer(dirs.config, { tracker: false });
  const auth = { authorization: `Bearer ${seedApiToken}` };
  try {
    expect((await fetch(`${srv.url}/api/tokens`)).status).toBe(401);

    expect((await fetch(`${srv.url}/api/tokens`, { headers: auth })).status).toBe(403);
    expect((await fetch(`${srv.url}/api/tokens`, {
      method: "POST",
      headers: { ...auth, ...admin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Batch Downloader" }),
    })).status).toBe(403);

    const createdRes = await fetch(`${srv.url}/api/tokens`, {
      method: "POST",
      headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Batch Downloader" }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      token: string;
      record: { id: string; name: string; prefix: string; lastUsedAt: string | null };
    };
    expect(created.token.startsWith("ast_")).toBe(true);
    expect(created.record.name).toBe("Batch Downloader");
    expect(created.record.lastUsedAt).toBeNull();

    // Managed token authenticates API requests in WorkOS mode
    const jobsRes = await fetch(`${srv.url}/api/jobs`, { headers: { authorization: `Bearer ${created.token}` } });
    expect(jobsRes.status).toBe(200);

    // Listing shows metadata + updated lastUsedAt, authMode and staticCount, never the secret or hash
    const listRes = await fetch(`${srv.url}/api/tokens`, { headers: admin });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as {
      authMode: string;
      staticCount: number;
      tokens: { id: string; lastUsedAt: string | null; hash?: string }[];
    };
    expect(list.authMode).toBe("workos");
    expect(list.staticCount).toBe(1);
    expect(list.tokens).toHaveLength(1);
    expect(list.tokens[0]?.lastUsedAt).not.toBeNull();
    expect(list.tokens[0]?.hash).toBeUndefined();

    // Invalid names return 422
    const invalidRes = await fetch(`${srv.url}/api/tokens`, {
      method: "POST",
      headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ name: "   " }),
    });
    expect(invalidRes.status).toBe(422);

    // Revoking immediately stops Bearer auth
    const tokenUrl = `${srv.url}/api/tokens/${created.record.id}`;
    const managed = { authorization: `Bearer ${created.token}` };
    expect((await fetch(tokenUrl, { method: "DELETE", headers: managed })).status).toBe(403);
    const delRes = await fetch(tokenUrl, { method: "DELETE", headers: admin });
    expect(delRes.status).toBe(204);
    const afterRevoke = await fetch(`${srv.url}/api/jobs`, { headers: { authorization: `Bearer ${created.token}` } });
    expect(afterRevoke.status).toBe(401);
    expect((await fetch(`${srv.url}/api/jobs`, {
      headers: { ...managed, ...admin },
    })).status).toBe(401);
  } finally {
    await srv.stop();
    dirs.cleanup();
  }
});

test("managed API tokens also work in token-only mode", async () => {
  const dirs = testDirs();
  const srv = createServer(dirs.config, { tracker: false });
  try {
    const createdRes = await fetch(`${srv.url}/api/tokens`, {
      method: "POST",
      headers: { ...session(TEST_TOKEN), "content-type": "application/json" },
      body: JSON.stringify({ name: "CLI Agent" }),
    });
    expect(createdRes.status).toBe(201);
    const { token } = (await createdRes.json()) as { token: string };
    expect((await fetch(`${srv.url}/api/jobs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  } finally {
    await srv.stop();
    dirs.cleanup();
  }
});

test("failed token writes leave current and persisted credentials unchanged", () => {
  const dirs = testDirs();
  const path = join(dirs.config.dataDir, "api-tokens.json");
  try {
    const store = createTokenStore(dirs.config.dataDir);
    const issued = store.create("Existing");
    const saved = readFileSync(path, "utf8");
    // Make the destination unreplaceable without depending on the test user's permissions.
    renameSync(path, `${path}.saved`);
    mkdirSync(path);

    expect(() => store.create("Unsaved")).toThrow();
    expect(() => store.revoke(issued.record.id)).toThrow();
    expect(store.list().map((entry) => entry.id)).toEqual([issued.record.id]);
    expect(readFileSync(`${path}.saved`, "utf8")).toBe(saved);
  } finally {
    dirs.cleanup();
  }
});

test("an invalid token file is reported before accepting token changes", () => {
  const dirs = testDirs();
  try {
    mkdirSync(dirs.config.dataDir);
    const path = join(dirs.config.dataDir, "api-tokens.json");
    writeFileSync(path, "{");
    expect(() => createTokenStore(dirs.config.dataDir)).toThrow("api-tokens.json");
    expect(readFileSync(path, "utf8")).toBe("{");
  } finally {
    dirs.cleanup();
  }
});
