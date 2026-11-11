import { afterAll, afterEach, beforeAll } from "bun:test";
import { act } from "react";
import type { HTMLElement as HElement, HTMLFormElement as HForm, HTMLInputElement as HInput } from "happy-dom";
import type { Root } from "react-dom/client";

import { App } from "../../src/channels/workbench/client/shell/App.tsx";
import { setLocale } from "../../src/channels/workbench/client/omb/lib/i18n.ts";
import { resetCompositionTracking } from "../../src/channels/workbench/client/composer/ime-guard.ts";
import { createWorkbenchRuntime } from "../../src/channels/workbench/client/state/StoreProvider.tsx";
import { createWorkbenchStore } from "../../src/channels/workbench/client/state/store.ts";
import { createWorkbenchDom, installDomGlobals, type WorkbenchDom } from "./workbench-dom.ts";

export interface FetchCall {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  credentials: RequestCredentials | undefined;
  cache: RequestCache | undefined;
}

export type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

/** A recording fetch; paths are as the client sent them (no base URL). */
export function mockFetch(handler: FetchHandler): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: FetchCall = {
      path: raw,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      credentials: init?.credentials,
      cache: init?.cache,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

export type { HElement, HForm, HInput };
export { ALICE } from "./workbench-client-fixtures.ts";

/** One DOM per test file: installs the globals once and empties the page between tests. */
export function useClientDom(): { dom(): WorkbenchDom; mount(fetchImpl: typeof fetch, options?: { url?: string; locale?: string }): Promise<ReturnType<typeof createWorkbenchRuntime>>; settle(): Promise<void> } {
  let dom: WorkbenchDom;
  let undo: () => void;
  const roots: Root[] = [];
  const runtimes: Array<ReturnType<typeof createWorkbenchRuntime>> = [];
  beforeAll(() => {
    dom = createWorkbenchDom();
    undo = installDomGlobals(dom);
  });
  afterAll(async () => {
    undo();
    await dom.destroy();
  });
  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.live.stop();
    for (const mounted of roots.splice(0)) act(() => mounted.unmount());
    dom.document.body.innerHTML = "";
    dom.window.localStorage.clear();
    dom.window.happyDOM.setURL("http://127.0.0.1/");
    resetCompositionTracking();
    setLocale("zh-CN");
    delete dom.document.documentElement.dataset["skin"];
  });
  const settle = async () => {
    for (let round = 0; round < 4; round += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  return {
    dom: () => dom,
    settle,
    async mount(fetchImpl, options = {}) {
      if (options.url) dom.window.happyDOM.setURL(options.url);
      setLocale(options.locale ?? "zh-CN");
      const { createRoot } = await import("react-dom/client");
      const runtime = createWorkbenchRuntime(createWorkbenchStore(), { fetch: fetchImpl });
      runtimes.push(runtime);
      const host = dom.document.createElement("div");
      host.id = "root";
      dom.document.body.append(host);
      const root = createRoot(host as unknown as HTMLElement);
      roots.push(root);
      act(() => root.render(<App runtime={runtime} />));
      await settle();
      return runtime;
    },
  };
}
