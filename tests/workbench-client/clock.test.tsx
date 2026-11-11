import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";

import { useClock } from "../../src/channels/workbench/client/conversation/use-clock.ts";
import { createWorkbenchDom, installDomGlobals, type WorkbenchDom } from "../helpers/workbench-dom.ts";

let dom: WorkbenchDom;
let undo: () => void;
beforeAll(() => { dom = createWorkbenchDom(); undo = installDomGlobals(dom); });
afterAll(async () => { undo(); await dom.destroy(); });

function Reader({ active }: { active: boolean }) {
  useClock(active);
  return null;
}

/** Counts the 1 s intervals created and not yet cleared while `run` executes. */
async function liveIntervals(run: (live: Set<unknown>) => Promise<void> | void): Promise<number> {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  const live = new Set<unknown>();
  globalThis.setInterval = ((fn: () => void, ms?: number) => { const id = real.set(fn, ms); if (ms === 1000) live.add(id); return id; }) as typeof setInterval;
  globalThis.clearInterval = ((id: never) => { live.delete(id); real.clear(id); }) as typeof clearInterval;
  try { await run(live); } finally { globalThis.setInterval = real.set; globalThis.clearInterval = real.clear; }
  for (const id of live) real.clear(id as never);
  return live.size;
}

describe("shared clock", () => {
  for (const strict of [false, true]) {
    test(`one interval for several readers, none after the last unmounts (strict=${strict})`, async () => {
      const remaining = await liveIntervals(async (live) => {
        const host = dom.document.createElement("div");
        dom.document.body.append(host);
        const root = createRoot(host as unknown as HTMLElement);
        const wrap = (node: React.ReactNode) => (strict ? <StrictMode>{node}</StrictMode> : node);
        act(() => root.render(wrap(<><Reader active={false} /></>)));
        expect(live.size).toBe(0);
        act(() => root.render(wrap(<><Reader active /><Reader active /><Reader active={false} /></>)));
        expect(live.size).toBe(1);
        act(() => root.render(wrap(<Reader active />)));
        expect(live.size).toBe(1);
        act(() => root.render(wrap(<Reader active={false} />)));
        expect(live.size).toBe(0);
        act(() => root.render(wrap(<Reader active />)));
        expect(live.size).toBe(1);
        act(() => root.unmount());
        expect(live.size).toBe(0);
      });
      expect(remaining).toBe(0);
    });
  }
});
