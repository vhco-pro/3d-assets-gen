import { readFileSync } from "node:fs";
import { expect, shared, test, uniquePrompt } from "./fixtures.ts";
import { unzip } from "./zip.ts";

test("Voice accepts a line and direction, then downloads a take @phone @firefox", async ({ page, consoleErrors }) => {
  const { url, token } = shared();
  await page.goto(url);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: "Voice", exact: true }).click();
  const line = uniquePrompt("Stay close to me.");
  await page.getByLabel("What should it say?").fill(line);
  await page.getByLabel("What should it sound like?").fill("A quiet warning with a short breath.");
  await page.getByRole("button", { name: "Generate takes" }).click();
  const group = page.getByRole("heading", { name: line, exact: true }).locator("../..");
  await expect(group.getByRole("link", { name: "Download Take 1 WAV" })).toBeVisible();
  await expect(group.getByRole("link", { name: "Download Take 2 WAV" })).toBeVisible();
  await expect(group.locator("audio[controls]")).toHaveCount(2);
  const download = page.waitForEvent("download");
  await group.getByRole("link", { name: "Download Take 1 WAV" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.wav$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  expect(consoleErrors).toEqual([]);
});

test("Voice batches ZIP contains the selected take for each line @phone @firefox", async ({ page, consoleErrors }, info) => {
  const { url, token } = shared();
  await page.goto(url);
  await page.getByLabel("Access token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: "Voice", exact: true }).click();
  const first = uniquePrompt("Stay close.");
  const second = uniquePrompt("Watch the gate.");
  await page.getByLabel("What should it say?").fill(`${first}\n\n${second}`);
  await page.getByLabel("What should it sound like?").fill("A quiet warning.");
  await page.getByRole("button", { name: "Generate takes" }).click();
  await expect(page.getByRole("heading", { name: `Line 1 · ${first}` })).toBeVisible();
  const phone = await page.evaluate(() => window.innerWidth < 1024);
  await page.getByRole("link", { name: phone ? "Queue" : "Batches", exact: true }).click();

  const batch = page.getByTestId("voice-batch").filter({ hasText: first });
  const firstLine = batch.getByRole("region", { name: `Line 1 · ${first}` });
  const secondLine = batch.getByRole("region", { name: `Line 2 · ${second}` });
  const zip = batch.getByRole("button", { name: "Download WAV ZIP" });
  await expect(zip).toBeDisabled();
  await firstLine.getByRole("radio", { name: "Choose Take 2" }).check();
  await expect(zip).toBeDisabled();
  await secondLine.getByRole("radio", { name: "Choose Take 1" }).check();
  await expect(zip).toBeEnabled();

  const download = page.waitForEvent("download");
  await zip.click();
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/^voice-[a-f0-9]{8}\.zip$/);
  const files = unzip(readFileSync(await saved.path()));
  expect([...files.keys()]).toEqual(["line-001.wav", "line-002.wav", "manifest.json"]);
  const decoder = new TextDecoder();
  for (const name of ["line-001.wav", "line-002.wav"]) {
    expect(decoder.decode(files.get(name)?.slice(0, 12))).toMatch(/^RIFF....WAVE$/s);
  }
  expect(JSON.parse(decoder.decode(files.get("manifest.json")))).toMatchObject({
    lines: [{ line: 1, take: 2, text: first }, { line: 2, take: 1, text: second }],
  });
  const content = batch.getByRole("radio", { name: "Choose Take 2", exact: true }).first();
  await content.focus();
  await expect(content).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  await page.screenshot({ path: info.outputPath("voice-batch.png") });
  expect(consoleErrors).toEqual([]);
});
