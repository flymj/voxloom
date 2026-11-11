import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { checkWorkbenchClientBundle } from "../../scripts/build-workbench-client.ts";
import { WORKBENCH_APP_CSS, WORKBENCH_APP_JS } from "../../src/channels/workbench/client/generated.ts";

const projectRoot = resolve(import.meta.dir, "../..");

describe("workbench client bundle", () => {
  test("generated bundle matches a fresh build", async () => {
    await checkWorkbenchClientBundle(projectRoot);
  }, 60_000);

  test("JS is non-empty, CSP-safe and carries no absolute paths", () => {
    expect(WORKBENCH_APP_JS.length).toBeGreaterThan(10_000);
    expect(WORKBENCH_APP_JS).not.toMatch(/new Function|\beval\s*\(|sourceMappingURL/);
    expect(WORKBENCH_APP_JS).not.toContain(projectRoot);
    expect(WORKBENCH_APP_JS).not.toContain("/workspace/");
  });

  test("CSS has the design tokens and skins, and loads nothing itself", () => {
    expect(WORKBENCH_APP_CSS).toContain("--color-app");
    for (const skin of ["midnight", "daylight"]) expect(WORKBENCH_APP_CSS).toMatch(new RegExp(`\\[data-skin=["']?${skin}["']?\\]`));
    expect(WORKBENCH_APP_CSS).not.toMatch(/@import|@font-face/);
    expect(WORKBENCH_APP_CSS).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
    expect(WORKBENCH_APP_CSS).not.toContain(projectRoot);
  });

  test("no upstream brand, analytics or computer-feature strings", () => {
    for (const text of [WORKBENCH_APP_JS, WORKBENCH_APP_CSS]) {
      expect(text).not.toMatch(/openmausbot|mausbot/i);
      expect(text).not.toMatch(/posthog/i);
      expect(text).not.toMatch(/novnc/i);
      expect(text).not.toContain("computer-glow");
    }
  });
});
