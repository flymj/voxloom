import { afterEach, describe, expect, test } from "bun:test";
import type { Element, KeyboardEvent } from "happy-dom";
import {
  click,
  createWorkbenchDom,
  focusOf,
  mountComposer,
  pressKey,
  typeInto,
  type WorkbenchDom,
} from "../helpers/workbench-dom.ts";

const openDoms: WorkbenchDom[] = [];

function openDom(url?: string): WorkbenchDom {
  const dom = createWorkbenchDom(url === undefined ? {} : { url });
  openDoms.push(dom);
  return dom;
}

afterEach(async () => {
  const pending = openDoms.splice(0, openDoms.length);
  for (const dom of pending) {
    await dom.destroy();
  }
});

describe("workbench dom helper", () => {
  test("each instance owns an isolated Window and Document", () => {
    const a = openDom("http://127.0.0.1/a");
    const b = openDom("http://127.0.0.1/b");
    expect(a.window).not.toBe(b.window);
    expect(a.document).not.toBe(b.document);
    expect(a.window.location.href).toBe("http://127.0.0.1/a");
    expect(b.window.location.href).toBe("http://127.0.0.1/b");

    const nodesA = mountComposer(a);
    const nodesB = mountComposer(b);
    expect(a.document.querySelectorAll("textarea").length).toBe(1);
    expect(b.document.querySelectorAll("textarea").length).toBe(1);
    expect(nodesA.input.ownerDocument).toBe(a.document);
    expect(nodesB.input.ownerDocument).toBe(b.document);

    const seen: string[] = [];
    a.document.addEventListener("input", () => seen.push("a"));
    b.document.addEventListener("input", () => seen.push("b"));
    typeInto(nodesA.input, "only-a");
    expect(seen).toEqual(["a"]);
    expect(nodesB.input.value).toBe("");
  });

  test("textarea accepts typed value and dispatches bubbling input events", () => {
    const dom = openDom();
    const { input } = mountComposer(dom);
    const events: string[] = [];
    input.addEventListener("input", (event) => {
      events.push(`target:${(event.target as Element).id}`);
    });
    dom.document.body.addEventListener("input", () => events.push("body"));

    typeInto(input, "ping body");
    expect(input.value).toBe("ping body");
    expect(events).toEqual(["target:composer-input", "body"]);
  });

  test("focus and blur move activeElement and fire focus/blur events", () => {
    const dom = openDom();
    const { input, send } = mountComposer(dom);
    const order: string[] = [];
    input.addEventListener("focus", () => order.push("focus"));
    input.addEventListener("blur", () => order.push("blur"));

    expect(focusOf(dom)).toBe(dom.document.body);
    input.focus();
    expect(focusOf(dom)).toBe(input);
    input.blur();
    expect(focusOf(dom)).toBe(dom.document.body);
    send.focus();
    expect(focusOf(dom)).toBe(send);
    expect(order).toEqual(["focus", "blur"]);
  });

  test("keydown and click events reach target and bubbling listeners", () => {
    const dom = openDom();
    const { input, send } = mountComposer(dom);
    const keys: string[] = [];
    const clicks: string[] = [];
    input.addEventListener("keydown", (event) => {
      keys.push((event as KeyboardEvent).key);
    });
    dom.document.addEventListener("keydown", (event) => {
      keys.push(`doc:${(event as KeyboardEvent).key}`);
    });
    send.addEventListener("click", (event) => {
      clicks.push((event.currentTarget as Element).id);
    });

    pressKey(dom, input, "Enter");
    click(dom, send);
    expect(keys).toEqual(["Enter", "doc:Enter"]);
    expect(clicks).toEqual(["composer-send"]);
  });

  test("destroy closes the window: timers stop, listeners detach, focus inert", async () => {
    const dom = openDom();
    const { input } = mountComposer(dom);
    let timerRan = false;
    let heard = 0;
    dom.window.setTimeout(() => {
      timerRan = true;
    }, 5);
    dom.document.addEventListener("input", () => {
      heard += 1;
    });
    input.focus();
    expect(focusOf(dom)).toBe(input);

    await dom.destroy();
    expect(dom.window.closed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timerRan).toBe(false);

    const view = input.ownerDocument.defaultView;
    expect(view).toBeNull();
    if (view !== null) {
      input.dispatchEvent(new view.Event("input", { bubbles: true }));
    }
    expect(heard).toBe(0);
    input.focus();
    expect(focusOf(dom)).not.toBe(input);
  });

  test("destroying one dom leaves sibling doms usable", async () => {
    const a = openDom();
    const b = openDom();
    const nodesB = mountComposer(b);
    await a.destroy();

    const seen: string[] = [];
    nodesB.input.addEventListener("input", () => seen.push("b"));
    typeInto(nodesB.input, "still-here");
    expect(seen).toEqual(["b"]);
    expect(nodesB.input.value).toBe("still-here");
    expect(b.window.closed).toBe(false);
  });
});
