import { Window } from "happy-dom";
import type {
  Document,
  Element,
  HTMLInputElement,
  HTMLTextAreaElement,
} from "happy-dom";

export interface WorkbenchDom {
  window: Window;
  document: Document;
  destroy(): Promise<void>;
}

export interface WorkbenchComposerNodes {
  input: HTMLTextAreaElement;
  send: HTMLInputElement;
}

export function createWorkbenchDom(options: { url?: string } = {}): WorkbenchDom {
  const window = new Window({ url: options.url ?? "http://127.0.0.1/" });
  return {
    window,
    document: window.document,
    async destroy() {
      if (window.closed) return;
      await window.happyDOM.close();
    },
  };
}

export function mountComposer(dom: WorkbenchDom): WorkbenchComposerNodes {
  const { document } = dom;
  document.body.innerHTML = "";
  const form = document.createElement("form");
  const input = document.createElement("textarea");
  input.id = "composer-input";
  const send = document.createElement("input");
  send.type = "submit";
  send.id = "composer-send";
  form.append(input, send);
  document.body.append(form);
  return { input, send };
}

export function typeInto(
  element: HTMLTextAreaElement | HTMLInputElement,
  text: string,
): void {
  element.value = text;
  element.dispatchEvent(new element.ownerDocument.defaultView!.Event("input", { bubbles: true }));
}

export function focusOf(dom: WorkbenchDom): Element | null {
  return dom.document.activeElement;
}

export function pressKey(dom: WorkbenchDom, target: Element, key: string): void {
  const view = dom.window;
  target.dispatchEvent(new view.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  target.dispatchEvent(new view.KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
}

export function click(dom: WorkbenchDom, target: Element): void {
  target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
}

const GLOBAL_NAMES = [
  "window", "document", "navigator", "localStorage", "history", "location", "matchMedia", "getComputedStyle",
  "HTMLElement", "HTMLInputElement", "HTMLFormElement", "HTMLTextAreaElement", "Node", "Element", "Event",
  "MouseEvent", "KeyboardEvent", "InputEvent", "FocusEvent", "CompositionEvent", "FormData", "MutationObserver",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

/** Makes the window's DOM the process globals (what React DOM and the client read) and returns the undo function. */
export function installDomGlobals(dom: WorkbenchDom): () => void {
  const window = dom.window as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const values: Record<string, unknown> = { window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const name of GLOBAL_NAMES) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    let value = name in values ? values[name] : window[name];
    if (typeof value === "function" && !/^[A-Z]/.test(name)) value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return () => {
    for (const name of GLOBAL_NAMES) {
      const original = saved.get(name);
      if (original) Object.defineProperty(globalThis, name, original);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  };
}
