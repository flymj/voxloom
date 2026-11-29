import { act } from "react";

import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import type { SessionAgent, SessionResponse } from "../../src/channels/workbench/client/transport/types.ts";
import { click } from "./workbench-dom.ts";
import { mockFetch, type FetchCall, type HElement, type useClientDom } from "./workbench-client-app.tsx";
import { directAgent, sessionOf, threadOf } from "./workbench-client-fixtures.ts";

type App = ReturnType<typeof useClientDom>;

/** Answers a call, or returns undefined to let the next route (and finally the defaults) answer it. */
export type Route = (call: FetchCall) => Response | Promise<Response> | undefined;

export interface PanelOptions {
  agents?: SessionAgent[];
  session?: Partial<SessionResponse>;
  open?: string;
  team?: string | null;
  routes?: Route[];
  url?: string;
  /** The OpenedThread fields for the conversation that is opened. */
  thread?: Record<string, unknown>;
}

/** A signed-in app with one conversation open. Live reads (`/conversations/…` GET) hang unless a route answers them. */
export async function openPanels(app: App, options: PanelOptions = {}) {
  const agents = options.agents ?? [directAgent("a", "甲"), directAgent("b", "乙")];
  const openId = options.open ?? agents[0]!.agentId;
  let sessionBody = sessionOf(agents, options.session);
  const recorded = mockFetch((call) => {
    for (const route of options.routes ?? []) {
      const answered = route(call);
      if (answered !== undefined) return answered;
    }
    if (call.path.includes("/conversations/") && call.method === "GET") return new Promise<Response>(() => {});
    if (call.path.endsWith("/session")) return Response.json(sessionBody);
    if (call.path.endsWith("/threads")) {
      const id = (call.body as { agentId: string }).agentId;
      const entry = agents.find((agent) => agent.agentId === id);
      return Response.json(threadOf(id, { ...(entry ? { conversationId: entry.conversationId } : {}), ...(entry && "members" in entry ? { members: entry.members } : {}), ...options.thread }));
    }
    return Response.json({}, { status: 404 });
  });
  const runtime = await app.mount(recorded.fetch, options.url === undefined ? {} : { url: options.url });
  await act(async () => { await openAgent(runtime.context, openId, options.team ?? null); });
  await app.settle();
  const document = app.dom().document;
  const $ = (selector: string) => document.querySelector(selector) as HElement | null;
  const $$ = (selector: string) => [...document.querySelectorAll(selector)] as HElement[];
  return {
    ...runtime,
    calls: recorded.calls,
    setSession: (next: SessionResponse) => { sessionBody = next; },
    $,
    $$,
    /** The first element matching `selector` whose text is exactly `text`. */
    byText: (selector: string, text: string) => $$(selector).find((node) => node.textContent?.trim() === text) ?? null,
    press: (target: HElement, key: string) => act(() => { target.dispatchEvent(new (app.dom().window.KeyboardEvent)("keydown", { key, bubbles: true, cancelable: true })); }),
    /** A click for a handler that only changes local state: flushed by act alone, with no wait for the network. For long runs of clicks. */
    tap: (target: HElement) => { act(() => click(app.dom(), target)); },
    click: async (target: HElement | null) => {
      if (target === null) throw new Error("nothing to click");
      act(() => click(app.dom(), target));
      await app.settle();
    },
    /** Calls whose path ends with `suffix`. */
    to: (suffix: string, method?: string) => recorded.calls.filter((call) => call.path.endsWith(suffix) && (method === undefined || call.method === method)),
  };
}

export type Panels = Awaited<ReturnType<typeof openPanels>>;

/** Gives the header's actions a layout: the slot is `slot` px wide and every action button `button` px. */
export function stubHeaderLayout(app: App, slot: { width: number }, button = 100): () => void {
  const proto = app.dom().window.HTMLElement.prototype as unknown as Record<string, unknown>;
  const saved = { clientWidth: Object.getOwnPropertyDescriptor(proto, "clientWidth"), rect: proto["getBoundingClientRect"] };
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get(this: HElement) { return this.getAttribute("role") === "group" && this.getAttribute("aria-label") === "会话操作" ? slot.width : 0; },
  });
  proto["getBoundingClientRect"] = function (this: HElement) {
    const width = this.hasAttribute("data-action-key") ? button : 0;
    return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) };
  };
  return () => {
    if (saved.clientWidth) Object.defineProperty(proto, "clientWidth", saved.clientWidth);
    else delete proto["clientWidth"];
    proto["getBoundingClientRect"] = saved.rect;
  };
}

/** What a user does to a controlled field: the prototype's value setter (React watches the element's own), then an `input` event. */
export function fill(app: App, field: HElement, value: string): void {
  const view = app.dom().window as unknown as Record<string, { prototype: object }>;
  const kind = field.tagName === "TEXTAREA" ? "HTMLTextAreaElement" : field.tagName === "SELECT" ? "HTMLSelectElement" : "HTMLInputElement";
  Object.getOwnPropertyDescriptor(view[kind]!.prototype, "value")!.set!.call(field, value);
  act(() => { field.dispatchEvent(new (app.dom().window.Event)(field.tagName === "SELECT" ? "change" : "input", { bubbles: true })); });
}

/** The focused element, typed loosely so a test can compare it with whatever node it holds. */
export function focused(app: App): unknown {
  return app.dom().document.activeElement;
}

/** Two form submissions in one act, before React commits any button changes. */
export async function submitTwice(app: App, form: HElement): Promise<void> {
  act(() => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      form.dispatchEvent(new (app.dom().window.Event)("submit", { bubbles: true, cancelable: true }));
    }
  });
  await app.settle();
}
