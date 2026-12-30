// AC-25: the page's controls come from shadcn/ui components on Tailwind CSS v4, themed with the Studio palette.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const css = readFileSync(join(ROOT, "app/web/styles.css"), "utf8");

test("the shadcn components the page uses exist", () => {
  for (const c of ["button", "badge", "card", "dialog", "input", "textarea", "toggle-group", "switch", "checkbox", "progress", "collapsible"]) {
    expect(existsSync(join(ROOT, "app/web/components/ui", `${c}.tsx`)), c).toBe(true);
  }
});

test("Vite builds Tailwind CSS v4 through @tailwindcss/vite", () => {
  expect(readFileSync(join(ROOT, "vite.config.ts"), "utf8")).toContain("@tailwindcss/vite");
  expect(css).toContain('@import "tailwindcss"');
});

test("shadcn uses the Studio canvas, panel and accent tokens", () => {
  expect(css).toContain("--background: #101216;");
  expect(css).toContain("--card: #171a20;");
  expect(css).toContain("--primary: #78abff;");
  expect(css).toContain("--ring: var(--primary);");
});
