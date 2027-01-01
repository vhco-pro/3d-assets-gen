import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDesktopConfig } from "./desktop.ts";
import { createServer, type RunningServer } from "./http.ts";
import { TEST_TOKEN, testDirs, type TestDirs } from "./testkit.ts";

let dirs: TestDirs;
let srv: RunningServer;
let tmpDir: string;

beforeEach(() => {
  dirs = testDirs();
  tmpDir = mkdtempSync(join(tmpdir(), "settings-"));
});
afterEach(async () => {
  await srv.stop();
  dirs.cleanup();
  rmSync(tmpDir, { recursive: true, force: true });
});

test("managed API tokens can be created, used as Bearer credentials in WorkOS mode, and revoked", async () => {
  const workosDirs = testDirs({
    workos: {
      clientId: "client_fixture",
      redirectUri: "https://studio.example.com/api/auth/workos/callback",
      sessionSecret: "z".repeat(43),
      allowedEmails: ["owner@example.com"],
    },
  });
  const seedApiToken = "s".repeat(43);
  workosDirs.config.apiTokens = [seedApiToken];
  srv = createServer(workosDirs.config, { tracker: false });
  const auth = { authorization: `Bearer ${seedApiToken}` };
  try {
    expect((await fetch(`${srv.url}/api/tokens`)).status).toBe(401);

    const createdRes = await fetch(`${srv.url}/api/tokens`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "Antigravity Agent" }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { token: string; record: { id: string; name: string; prefix: string; lastUsedAt: string | null } };
    expect(created.token.startsWith("ast_")).toBe(true);
    expect(created.record.name).toBe("Antigravity Agent");
    expect(created.record.lastUsedAt).toBeNull();

    // Managed token authenticates API requests in WorkOS mode
    const jobsRes = await fetch(`${srv.url}/api/jobs`, { headers: { authorization: `Bearer ${created.token}` } });
    expect(jobsRes.status).toBe(200);

    // Listing shows metadata + updated lastUsedAt, never the secret or hash
    const listRes = await fetch(`${srv.url}/api/tokens`, { headers: auth });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { tokens: { id: string; lastUsedAt: string | null; hash?: string }[] };
    expect(list.tokens).toHaveLength(1);
    expect(list.tokens[0]?.lastUsedAt).not.toBeNull();
    expect(list.tokens[0]?.hash).toBeUndefined();

    // Revoking immediately stops Bearer auth
    const delRes = await fetch(`${srv.url}/api/tokens/${created.record.id}`, { method: "DELETE", headers: auth });
    expect(delRes.status).toBe(204);
    const afterRevoke = await fetch(`${srv.url}/api/jobs`, { headers: { authorization: `Bearer ${created.token}` } });
    expect(afterRevoke.status).toBe(401);
  } finally {
    await srv.stop();
    workosDirs.cleanup();
  }
});

test("GET and PATCH /api/settings read, validate and persist editable config.yaml", async () => {
  const desktop = ensureDesktopConfig({ configPath: join(tmpDir, "config.yaml") });
  let updatedUrl = "";
  srv = createServer(
    { ...desktop.config, listen: "127.0.0.1:0" },
    {
      tracker: false,
      configPath: desktop.configPath,
      onConfigUpdate: (next) => { updatedUrl = next.comfyuiUrl; },
    },
  );
  const auth = { authorization: `Bearer ${desktop.config.token}` };

  const getRes = await fetch(`${srv.url}/api/settings`, { headers: auth });
  expect(getRes.status).toBe(200);
  const initial = (await getRes.json()) as { configWritable: boolean; comfyuiUrl: string; retentionDays: number };
  expect(initial.configWritable).toBe(true);
  expect(initial.comfyuiUrl).toBe("http://127.0.0.1:8188");

  const badRes = await fetch(`${srv.url}/api/settings`, {
    method: "PATCH",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ comfyuiUrl: "ftp://invalid" }),
  });
  expect(badRes.status).toBe(422);

  const newInput = join(tmpDir, "custom-in");
  const newOutput = join(tmpDir, "custom-out");
  const patchRes = await fetch(`${srv.url}/api/settings`, {
    method: "PATCH",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      comfyuiUrl: "http://127.0.0.1:9188/",
      comfyInputDir: newInput,
      comfyOutputDir: newOutput,
      retentionDays: 14,
    }),
  });
  expect(patchRes.status).toBe(200);
  expect(updatedUrl).toBe("http://127.0.0.1:9188");
  const savedYaml = readFileSync(desktop.configPath, "utf8");
  expect(savedYaml).toContain("http://127.0.0.1:9188");
  expect(savedYaml).toContain("retention_days: 14");

  // Unwritable/unset configPath refuses PATCH with 403
  writeFileSync(join(tmpDir, "dummy"), "x");
  const roSrv = createServer(dirs.config, { tracker: false });
  try {
    const roRes = await fetch(`${roSrv.url}/api/settings`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ retentionDays: 10 }),
    });
    expect(roRes.status).toBe(403);
  } finally {
    await roSrv.stop();
  }
});
