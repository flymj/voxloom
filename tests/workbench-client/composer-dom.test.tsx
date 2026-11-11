import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";

import { WORKBENCH_APP_CSS } from "../../src/channels/workbench/client/generated.ts";
import { forbiddenOnAncestor, parseCss } from "../helpers/workbench-client-css.ts";
import { useClientDom, type HElement } from "../helpers/workbench-client-app.tsx";
import { nativeInput, openComposer } from "../helpers/workbench-client-composer.tsx";
import { directAgent, teamEntry, TEAM_AGENTS } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;

function ancestors(node: { parentElement: unknown }): Element[] {
  const chain: Element[] = [];
  for (let at = node.parentElement as Element | null; at !== null; at = at.parentElement) chain.push(at);
  return chain;
}

const DENIED_UTILITY = /^(?:-?(?:translate|rotate|scale|skew)(?:-|$)|transform(?:-|$)|filter$|(?:blur|brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia|drop-shadow)(?:-|$)|backdrop-|will-change|contain-(?:paint|strict|content)|perspective|origin-)/;

function matchesLoosely(element: Element, selector: string): boolean {
  for (const candidate of [selector, selector.replace(/:{1,2}[\w-]+(?:\([^)]*\))?/g, "")]) {
    try {
      if (candidate.trim() !== "" && element.matches(candidate)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

describe("the IME anchor and its ancestors", () => {
  test("the form is the anchor around the textarea; the hint is inside it and the foot stays outside", async () => {
    const o = await openComposer(app);
    const anchor = o.textarea().closest("[data-web-ime-anchor]")!;
    expect(anchor.tagName).toBe("FORM");
    expect(anchor.querySelectorAll("textarea")).toHaveLength(1);
    expect(anchor.querySelector("[data-composer-hint]")).not.toBeNull();
    const foot = $("[data-composer-foot]")!;
    expect(foot.getAttribute("aria-hidden")).toBe("true");
    expect(anchor.contains(foot)).toBe(false);
    expect(foot.closest("[data-web-ime-anchor]")).toBeNull();
  });

  test("the empty stage keeps the same anchor around a disabled box", async () => {
    const o = await openComposer(app);
    act(() => o.context.dispatch({ type: "conversation/closed" }));
    await app.settle();
    expect(o.textarea().closest("[data-web-ime-anchor]")).not.toBeNull();
    expect(o.textarea().disabled).toBe(true);
  });

  test("no class on the way up to <html> applies a transform, filter, will-change or containment, with the menu open too", async () => {
    const o = await openComposer(app, { agents: TEAM_AGENTS, teams: [teamEntry()], open: "lead", team: "t1" });
    nativeInput(app, o.textarea(), "@");
    expect($('[role="listbox"]')).not.toBeNull();
    const chain = ancestors(o.textarea());
    expect(chain.at(-1)!.tagName).toBe("HTML");
    expect(chain.some((node) => node.tagName === "FORM")).toBe(true);
    for (const node of chain) {
      for (const token of (node.getAttribute("class") ?? "").split(/\s+/).filter(Boolean)) {
        const utility = token.split(":").at(-1)!.replace(/^!/, "");
        expect(DENIED_UTILITY.test(utility), `${node.tagName}.${token}`).toBe(false);
      }
      const inline = (node.getAttribute("style") ?? "").toLowerCase();
      expect(/transform|filter|will-change|contain|perspective|translate|scale|rotate/.test(inline), `${node.tagName} style="${inline}"`).toBe(false);
    }
  });

  test("no rule of the shipped stylesheet that matches an ancestor of the textarea sets one", async () => {
    const o = await openComposer(app, { agents: TEAM_AGENTS, teams: [teamEntry()], open: "lead", team: "t1" });
    const chain = ancestors(o.textarea());
    const source = readFileSync(join(import.meta.dir, "../../src/channels/workbench/client/app.css"), "utf8");
    for (const css of [WORKBENCH_APP_CSS, source]) {
      const rules = parseCss(css);
      expect(rules.length).toBeGreaterThan(100);
      for (const rule of rules) {
        const bad = rule.declarations.filter(forbiddenOnAncestor);
        if (bad.length === 0) continue;
        for (const selector of rule.selectors) {
          for (const node of chain) {
            expect(matchesLoosely(node, selector), `${selector} { ${bad.map((d) => `${d.property}: ${d.value}`).join("; ")} } matches <${node.tagName.toLowerCase()} class="${node.getAttribute("class")}">`).toBe(false);
          }
        }
      }
    }
  });

  test("the parser sees nested rules and the audit would catch an offender", () => {
    const rules = parseCss(".a{color:red;&:hover{transform:scale(1.1)}.b{filter:blur(2px)}}@media (x){body{will-change:transform}}@keyframes k{from{transform:none}}");
    const bad = rules.filter((rule) => rule.declarations.some(forbiddenOnAncestor)).map((rule) => rule.selectors[0]);
    expect(bad).toEqual([".a:hover", ".a .b", "body"]);
    expect(forbiddenOnAncestor({ property: "contain", value: "layout" })).toBe(false);
    expect(forbiddenOnAncestor({ property: "contain", value: "paint" })).toBe(true);
  });
});

describe("what the IME bundle does to the field", () => {
  const caretOf = (input: { selectionStart: number }) => input.selectionStart;

  test("the fallback inserter (prototype value setter, then an input event) updates the draft and the mirror", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲")] });
    nativeInput(app, o.textarea(), "你");
    o.textarea().setSelectionRange(1, 1);
    nativeInput(app, o.textarea(), "你好世界", 4);
    expect(o.store.getState().drafts["agent:a"]).toBe("你好世界");
    expect($(".mention-editor-mirror")!.textContent).toContain("你好世界");
    expect(caretOf(o.textarea())).toBe(4);
    expect(o.sendButton().disabled).toBe(false);
  });

  test("execCommand insertText, the first choice of the inserter, ends in the same state", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲")] });
    const document = app.dom().document as unknown as { execCommand?: (...args: unknown[]) => boolean };
    document.execCommand = (_command, _ui, text) => {
      const input = o.textarea();
      const at = input.selectionStart;
      nativeInput(app, o.textarea(), `${input.value.slice(0, at)}${String(text)}${input.value.slice(input.selectionEnd)}`, at + String(text).length);
      return true;
    };
    try {
      nativeInput(app, o.textarea(), "ab");
      o.textarea().setSelectionRange(1, 1);
      act(() => { expect(document.execCommand!("insertText", false, "中文")).toBe(true); });
    } finally {
      delete document.execCommand;
    }
    expect(o.store.getState().drafts["agent:a"]).toBe("a中文b");
    expect(caretOf(o.textarea())).toBe(3);
  });

  test("an edit in the middle keeps the caret where the input event reports it", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲")] });
    nativeInput(app, o.textarea(), "前后");
    nativeInput(app, o.textarea(), "前中间后", 3);
    expect(caretOf(o.textarea())).toBe(3);
    expect(o.textarea().value).toBe("前中间后");
  });
});
