import { expect, shared, test, uniquePrompt } from "./fixtures.ts";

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
