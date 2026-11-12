import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { checkWorkbenchClientBundle } from "../../scripts/build-workbench-client.ts";
import { WORKBENCH_APP_CSS, WORKBENCH_APP_JS } from "../../src/channels/workbench/client/generated.ts";
import { createWorkbenchDom, installDomGlobals } from "../helpers/workbench-dom.ts";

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

  // A bundler fault once left a namespace object referenced but never defined ("Hd is not defined"); the happy-dom tests import the sources,
  // so only running the shipped file shows it. Everything below the top level (React, shiki, the app) is evaluated on load.
  test("the shipped bundle evaluates in a browser-like window without throwing", async () => {
    const dom = createWorkbenchDom();
    const restore = installDomGlobals(dom);
    const realFetch = globalThis.fetch;
    try {
      dom.document.body.innerHTML = '<div id="root"></div>';
      globalThis.fetch = (() => Promise.resolve(new Response("{}", { status: 401 }))) as unknown as typeof fetch;
      expect(() => new Function(WORKBENCH_APP_JS)()).not.toThrow();
      // React renders on its own schedule; the globals stay until the first paint of the app is in the root.
      const root = dom.document.getElementById("root")!;
      for (let attempt = 0; attempt < 80 && root.childNodes.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(root.childNodes.length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 300)); // the signed-out probe answers and the page settles on the login view
    } finally {
      globalThis.fetch = realFetch;
      restore();
      await dom.destroy();
    }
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
