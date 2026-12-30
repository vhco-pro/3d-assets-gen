import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { startStack, type Stack } from "./harness.ts";

let stack: Stack;
test.beforeAll(async () => {
  stack = await startStack("batch-delivery", "empty");
});
test.afterAll(async () => {
  await stack.stop();
});

async function generate(page: Page, prompt: string): Promise<void> {
  const submitted = await page.request.post(stack.url + "/api/batches", {
    headers: { authorization: `Bearer ${stack.token}`, "x-batch-id": crypto.randomUUID() },
    data: { kind: "prompt", prompts: [prompt], presets: { faces: 10000, tex: 2048, variants: 1, style: false, seed: null } },
  });
  expect(submitted.status(), await submitted.text()).toBe(201);
  await page.goto(stack.url);
  await page.getByLabel("Access token").fill(stack.token);
  await page.getByRole("button", { name: "Sign in" }).click();
  const queueTab = page.getByRole("link", { name: "Queue", exact: true });
  await expect(queueTab.or(page.getByTestId("queue")).first()).toBeVisible();
  if (await queueTab.isVisible()) await queueTab.click();
  await expect(page.getByTestId("batch").filter({ hasText: prompt })).toContainText("1 of 1 done", { timeout: 60_000 });
}

test("verifies saved files automatically and shows a deadline after reload", async ({ page }) => {
  // The headless browser supplies an actual writable filesystem handle in place of its native folder dialog.
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: () => navigator.storage.getDirectory() });
  });
  await generate(page, "verified batch model");
  const batch = page.getByTestId("batch").filter({ hasText: "verified batch model" });
  const transfer = page.waitForResponse((response) => response.url().endsWith("/transfer"));
  await batch.getByRole("button", { name: "Save batch and verify" }).click();
  const manifest = (await (await transfer).json()) as { id: string; files: { name: string }[] };
  await expect(batch.getByRole("status")).toContainText("scheduled for deletion");
  const saved = await page.evaluate(async ({ id, files }) => {
    const root = await navigator.storage.getDirectory();
    const [job] = (await (await fetch("/api/jobs")).json() as { jobs: { batchId: string }[] }).jobs;
    if (!job) throw new Error("Missing test batch");
    const dir = await root.getDirectoryHandle(`asset-studio-${job.batchId.slice(0, 8)}-${id}`);
    return Promise.all(files.map(async ({ name }) => (await (await dir.getFileHandle(name)).getFile()).size));
  }, manifest);
  expect(saved).toHaveLength(2);
  expect(saved.every((size) => size > 0)).toBe(true);
  await page.reload();
  await expect(batch.getByRole("status")).toContainText("scheduled for deletion");
  await batch.getByRole("button", { name: "Cancel scheduled deletion" }).click();
  await expect(batch.getByRole("button", { name: "Save batch and verify" })).toBeVisible();
});

test("a corrupted filesystem readback leaves the batch unscheduled", async ({ page }) => {
  await page.addInitScript(() => {
    FileSystemFileHandle.prototype.getFile = () => Promise.resolve(new File(["corrupted on disk"], "corrupt"));
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: () => navigator.storage.getDirectory() });
  });
  await generate(page, "corrupted batch model");
  const batch = page.getByTestId("batch").filter({ hasText: "corrupted batch model" });
  await batch.getByRole("button", { name: "Save batch and verify" }).click();
  await expect(batch.getByRole("alert")).toContainText("Saved files could not be verified");
  await expect(batch.getByRole("button", { name: "Cancel scheduled deletion" })).toHaveCount(0);
});

test("an ordinary ZIP download leaves the batch available @firefox @phone", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: undefined });
  });
  await generate(page, "ordinary batch model");
  const batch = page.getByTestId("batch").filter({ hasText: "ordinary batch model" });
  await batch.getByRole("button", { name: "Download batch" }).click();
  const download = page.waitForEvent("download");
  await batch.getByRole("link", { name: /asset-studio-.*\.zip/ }).click();
  expect(await (await download).failure()).toBeNull();
  const response = await page.request.get(stack.url + "/api/jobs", { headers: { authorization: `Bearer ${stack.token}` } });
  const { jobs } = (await response.json()) as { jobs: { prompt: string; batchDeleteAt: string | null }[] };
  expect(jobs.find((job) => job.prompt === "ordinary batch model")?.batchDeleteAt).toBeNull();
});
