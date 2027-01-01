import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectComfyDirs, ensureDesktopConfig, localUrlForListen } from "./desktop.ts";
import { createServer } from "./http.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desktop-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("ensureDesktopConfig creates a valid config.yaml with a 43+ char token and directories", () => {
  const localAppData = join(dir, "LocalAppData");
  const home = join(dir, "Home");
  const first = ensureDesktopConfig({ env: { LOCALAPPDATA: localAppData }, home, platform: "win32" });
  expect(first.created).toBe(true);
  expect(first.comfyDetected).toBe(false);
  expect(first.configPath).toBe(join(localAppData, "AssetStudio", "config.yaml"));
  expect(first.config.listen).toBe("127.0.0.1:8790");
  expect(first.config.comfyuiUrl).toBe("http://127.0.0.1:8188");
  expect(first.config.token.length).toBeGreaterThanOrEqual(43);
  expect(existsSync(first.config.dataDir)).toBe(true);
  expect(existsSync(first.config.comfyInputDir)).toBe(true);
  expect(existsSync(first.config.comfyOutputDir)).toBe(true);

  const second = ensureDesktopConfig({ env: { LOCALAPPDATA: localAppData }, home, platform: "win32" });
  expect(second.created).toBe(false);
  expect(second.config.token).toBe(first.config.token);
});

test("detectComfyDirs prefers ComfyUI Desktop shared folders when present", () => {
  const localAppData = join(dir, "LocalAppData");
  const home = join(dir, "Home");
  const shared = join(localAppData, "Comfy-Desktop", "ComfyUI-Shared");
  mkdirSync(join(shared, "input"), { recursive: true });
  mkdirSync(join(shared, "output"), { recursive: true });

  const detected = detectComfyDirs(join(localAppData, "AssetStudio"), { LOCALAPPDATA: localAppData }, home, "win32");
  expect(detected.detected).toBe(true);
  expect(detected.inputDir).toBe(join(shared, "input"));
  expect(detected.outputDir).toBe(join(shared, "output"));
});

test("localUrlForListen maps wildcard hosts to loopback", () => {
  expect(localUrlForListen("0.0.0.0:8790")).toBe("http://127.0.0.1:8790");
  expect(localUrlForListen("127.0.0.1:9001")).toBe("http://127.0.0.1:9001");
});

test("local-launch code signs in once on loopback and rejects reuse or wrong codes", async () => {
  const res = ensureDesktopConfig({ configPath: join(dir, "config.yaml") });
  const srv = createServer(
    { ...res.config, listen: "127.0.0.1:0" },
    { localLaunchCode: "one-time-launch-secret-12345" },
  );
  try {
    const bad = await fetch(`${srv.url}/api/auth/local-launch?code=wrong`, { redirect: "manual" });
    expect(bad.status).toBe(403);

    const ok = await fetch(`${srv.url}/api/auth/local-launch?code=one-time-launch-secret-12345`, { redirect: "manual" });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/");
    const cookie = ok.headers.get("set-cookie");
    expect(cookie).toContain("session=");

    // Cookie grants access to /api/session
    const sessionPair = (cookie ?? "").split(";")[0] ?? "";
    const session = await fetch(`${srv.url}/api/session`, { headers: { cookie: sessionPair } });
    expect(await session.json()).toEqual({ signedIn: true });

    // Reuse is refused
    const replay = await fetch(`${srv.url}/api/auth/local-launch?code=one-time-launch-secret-12345`, { redirect: "manual" });
    expect(replay.status).toBe(403);
  } finally {
    await srv.stop();
  }
});
