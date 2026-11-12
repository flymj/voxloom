import { act } from "react";
import type { HTMLButtonElement as HButton, HTMLTextAreaElement as HTextArea } from "happy-dom";

import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import type { SessionAgent, WorkbenchSessionTeam, WorkbenchStoredMessage } from "../../src/channels/workbench/client/transport/types.ts";
import type { WorkbenchPushEvent } from "../../src/channels/workbench/model.ts";
import { mockFetch, type FetchCall, type FetchHandler, type useClientDom } from "./workbench-client-app.tsx";
import { directAgent, sessionOf, threadOf } from "./workbench-client-fixtures.ts";

type App = ReturnType<typeof useClientDom>;

/** Anything that takes events: happy-dom nodes are not the DOM lib's types. */
export interface Dispatcher {
  dispatchEvent(event: never): boolean;
}

export interface KeyInit {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** Dispatches a keydown on `target` and returns it, so a test can read `defaultPrevented`. */
export function keyDown(app: App, target: Dispatcher, init: KeyInit): { defaultPrevented: boolean } {
  const event = new (app.dom().window.KeyboardEvent)("keydown", { bubbles: true, cancelable: true, ...init });
  // happy-dom ignores keyCode and isComposing in the init dictionary.
  for (const name of ["keyCode", "isComposing"] as const) {
    if (init[name] !== undefined) Object.defineProperty(event, name, { value: init[name] });
  }
  act(() => { target.dispatchEvent(event as never); });
  return event;
}

export function composition(app: App, target: Dispatcher, type: "compositionstart" | "compositionend"): void {
  act(() => { target.dispatchEvent(new (app.dom().window.CompositionEvent)(type, { bubbles: true }) as never); });
}

/**
 * What a user, or the IME bundle's fallback inserter, does to a field: the prototype's value setter (not the element's
 * own, which React's value tracking watches) followed by a bubbling `input` event.
 */
export function nativeInput(app: App, textarea: HTextArea, value: string, caret = value.length): void {
  const setter = Object.getOwnPropertyDescriptor(app.dom().window.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(textarea, value);
  textarea.setSelectionRange(caret, caret);
  act(() => { textarea.dispatchEvent(new (app.dom().window.InputEvent)("input", { bubbles: true })); });
}

export interface OpenOptions {
  agents?: SessionAgent[];
  teams?: WorkbenchSessionTeam[];
  open?: string;
  team?: string | null;
  messages?: WorkbenchStoredMessage[];
  /** Answers the message POST; the default accepts it with inbox id `in-1`. */
  post?: (call: FetchCall) => Response | Promise<Response>;
}

/** A signed-in app with one conversation open; the live endpoints hang so only what a test does changes the store. */
export async function openComposer(app: App, options: OpenOptions = {}) {
  const agents = options.agents ?? [directAgent("a", "甲"), directAgent("b", "乙")];
  const openId = options.open ?? agents[0]!.agentId;
  const handler: FetchHandler = (call) => {
    if (call.path.includes("/conversations/") && call.method === "GET") return new Promise<Response>(() => {});
    if (call.path.endsWith("/messages") && call.method === "POST") return options.post ? options.post(call) : Response.json({ inboxId: "in-1", duplicate: false, transportEventId: "t" }, { status: 202 });
    if (call.path.endsWith("/session")) return Response.json(sessionOf(agents, { teams: options.teams ?? [] }));
    if (call.path.endsWith("/threads")) {
      const id = (call.body as { agentId: string }).agentId;
      const entry = agents.find((agent) => agent.agentId === id)!;
      return Response.json(threadOf(id, { conversationId: entry.conversationId, messages: id === openId ? options.messages ?? [] : [] }));
    }
    return Response.json({}, { status: 404 });
  };
  const recorded = mockFetch(handler);
  const runtime = await app.mount(recorded.fetch);
  await act(async () => { await openAgent(runtime.context, openId, options.team ?? null); });
  await app.settle();
  const document = app.dom().document;
  return {
    ...runtime,
    calls: recorded.calls,
    posts: () => recorded.calls.filter((call) => call.path.endsWith("/messages") && call.method === "POST"),
    textarea: () => document.querySelector("textarea") as unknown as HTextArea,
    sendButton: () => document.querySelector('form[data-web-ime-anchor] button[type="submit"]') as unknown as HButton,
    event: (conversationId: string, e: Record<string, unknown>) => act(() => runtime.store.dispatch({ type: "conversation/event", conversationId, event: { conversationId, ...e } as WorkbenchPushEvent, now: Date.now() })),
  };
}
