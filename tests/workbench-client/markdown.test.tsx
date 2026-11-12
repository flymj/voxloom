import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ChatMarkdown, chatUrlTransform, clearChatMarkdownCache } from "../../src/channels/workbench/client/omb/components/ChatMarkdown.tsx";
import { repairMarkdownTables } from "../../src/channels/workbench/client/omb/lib/markdown-tables.ts";
import { setLocale } from "../../src/channels/workbench/client/omb/lib/i18n.ts";
import { click } from "../helpers/workbench-dom.ts";
import { waitFor } from "../helpers/workbench-client-app.tsx";
import { createWorkbenchDom, installDomGlobals, type WorkbenchDom } from "../helpers/workbench-dom.ts";

let dom: WorkbenchDom;
let undo: () => void;
let root: Root | undefined;
beforeAll(() => {
  dom = createWorkbenchDom();
  undo = installDomGlobals(dom);
});
afterAll(async () => {
  undo();
  await dom.destroy();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  dom.document.body.innerHTML = "";
  clearChatMarkdownCache();
  setLocale("zh-CN");
});

function render(text: string): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement);
  act(() => root!.render(<ChatMarkdown text={text} />));
  return host as unknown as HTMLElement;
}
const html = (text: string) => render(text).innerHTML;
const all = (el: HTMLElement, selector: string) => [...el.querySelectorAll(selector)] as HTMLElement[];

describe("blocks", () => {
  test("GFM: headings, emphasis, strike, inline code, lists, quote, rule", () => {
    const el = render("# Title\n\nHello **bold** *em* ~~gone~~ `code`\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n---");
    expect(el.querySelector("h1")!.textContent).toBe("Title");
    expect(el.querySelector("strong")!.textContent).toBe("bold");
    expect(el.querySelector("em")!.textContent).toBe("em");
    expect(el.querySelector("del")!.textContent).toBe("gone");
    expect(el.querySelector("code")!.textContent).toBe("code");
    expect(all(el, "ul > li")).toHaveLength(2);
    expect(all(el, "ol > li")).toHaveLength(2);
    expect(el.querySelector("blockquote")!.textContent!.trim()).toBe("quoted");
    expect(el.querySelector("hr")).not.toBeNull();
  });

  test("nested lists", () => {
    const el = render("- a\n  - b\n    - c\n- d");
    expect(el.querySelectorAll("ul ul ul")).toHaveLength(1);
  });

  test("task lists render disabled checkboxes with the checked state", () => {
    const boxes = all(render("- [x] done\n- [ ] todo\n- plain [x] not a task"), "input[type=checkbox]") as unknown as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    expect(boxes.every((box) => box.disabled)).toBe(true);
  });

  test("tables render header, rows and alignment, and keep the cells' inline markup", () => {
    const el = render("| L | R |\n| :-- | --: |\n| **1** | 2 |");
    expect(all(el, "th").map((cell) => cell.textContent)).toEqual(["L", "R"]);
    expect(all(el, "td").map((cell) => cell.textContent)).toEqual(["1", "2"]);
    expect(el.querySelector("td strong")).not.toBeNull();
    expect(all(el, "th")[1]!.style.textAlign).toBe("right");
    expect(el.querySelector("[data-table-card]")).not.toBeNull();
  });

  test("a single newline is a line break; snake_case is not emphasis", () => {
    const el = render("one\ntwo foo_bar_baz");
    expect(el.querySelector("br")).not.toBeNull();
    expect(el.querySelector("em")).toBeNull();
  });

  test("a sloppy single-line table is repaired", () => {
    expect(repairMarkdownTables("| A | B | | --- | --- | | 1 | 2 |")).toContain("| --- | --- |\n| 1 | 2 |");
    expect(repairMarkdownTables("```\n| A | B | | --- | --- | | 1 | 2 |\n```")).toBe("```\n| A | B | | --- | --- | | 1 | 2 |\n```");
    expect(render("| A | B | | --- | --- | | 1 | 2 |").querySelector("table")).not.toBeNull();
  });
});

describe("code", () => {
  test("a fence renders a code block with the language, the line count and the text", () => {
    const el = render("```ts\nconst x = 1;\nlet y = 2;\n```");
    const block = el.querySelector("[data-code-block]")!;
    expect(block.textContent).toContain("TypeScript");
    expect(block.textContent).toContain("2 行");
    expect(block.querySelector("pre code")!.textContent).toBe("const x = 1;\nlet y = 2;");
  });

  test("unknown languages and fences without one render plain text", () => {
    expect(render("```brainfuck\n<+>&\n```").querySelector("pre code")!.textContent).toBe("<+>&");
    expect(render("```\nplain\n```").querySelector("[data-code-block]")!.textContent).toContain("Code");
  });

  test("highlighting colours tokens with style properties and never turns the text into markup", async () => {
    const el = render("```ts\nconst x = 1;\n```");
    await waitFor(() => all(el, "pre code span[style]").length > 0, "the highlighter to colour the tokens");
    const coloured = all(el, "pre code span[style]");
    expect(coloured.length).toBeGreaterThan(0);
    expect(el.querySelector("pre code")!.textContent).toBe("const x = 1;");
  });

  test("an unfinished fence while streaming renders every prefix without throwing", () => {
    const message = "# T\n\n- [x] a\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![i](https://e.test/i.png)";
    for (let end = 0; end <= message.length; end += 1) {
      const el = render(message.slice(0, end));
      expect(el.querySelector("script")).toBeNull();
      act(() => root!.unmount());
      root = undefined;
    }
    expect(render("intro\n\n```ts\nconst a").querySelector("pre code")!.textContent).toBe("const a");
  });

  test("the copy button copies the code and confirms", async () => {
    const written: string[] = [];
    Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async (text: string) => { written.push(text); } }, configurable: true });
    const el = render("```sh\necho $HOME\n```");
    await act(async () => { click(dom, el.querySelector("[data-code-copy]")! as never); await Promise.resolve(); await Promise.resolve(); });
    expect(written).toEqual(["echo $HOME"]);
    expect(el.querySelector("[data-code-copy]")!.textContent).toBe("已复制");
  });

  test("a clipboard that refuses, or no clipboard at all, falls back to the legacy copy command", async () => {
    const document = dom.document as unknown as { execCommand?: (command: string) => boolean };
    const commands: string[] = [];
    document.execCommand = (command) => { commands.push(command); return true; };
    try {
      Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async () => { throw new Error("denied"); } }, configurable: true });
      const refused = render("```sh\necho refused\n```");
      await act(async () => { click(dom, refused.querySelector("[data-code-copy]")! as never); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(commands).toEqual(["copy"]);
      expect(refused.querySelector("[data-code-copy]")!.textContent).toBe("已复制");
      act(() => root!.unmount());
      root = undefined;

      Object.defineProperty(dom.window.navigator, "clipboard", { value: undefined, configurable: true });
      const absent = render("```sh\necho absent\n```");
      await act(async () => { click(dom, absent.querySelector("[data-code-copy]")! as never); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(commands).toEqual(["copy", "copy"]);
      expect(absent.querySelector("[data-code-copy]")!.textContent).toBe("已复制");
    } finally {
      delete document.execCommand;
    }
  });
});

describe("security", () => {
  const ATTACKS = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '<iframe src="https://evil.test"></iframe>',
    "<style>body{display:none}</style>",
    '<p style="position:fixed;inset:0">x</p>',
    "<svg onload=alert(1)>",
    '<a href="javascript:alert(1)" onclick="x">x</a>',
    "<!-- --><script>alert(1)</script>",
    "| <img src=x onerror=alert(1)> | b |\n| - | - |\n| <b onmouseover=alert(1)>y</b> | 2 |",
    "- <script>alert(1)</script>\n- [x] <img src=x onerror=alert(1)>",
    "> <iframe src=javascript:alert(1)>",
    "```html\n<script>alert(1)</script>\n```",
    "`</code><script>alert(1)</script>`",
    "# <script>alert(1)</script>",
  ];
  for (const attack of ATTACKS) {
    test(`raw HTML is text and creates no elements: ${attack.slice(0, 40).replace(/\n/g, " ")}`, () => {
      for (const wrapped of [attack, `> ${attack.replaceAll("\n", "\n> ")}`]) {
        const el = render(wrapped);
        for (const tag of ["script", "iframe", "style", "svg:not([aria-hidden])", "img", "form", "object"]) expect(el.querySelector(tag)).toBeNull();
        for (const node of all(el, "*")) {
          expect([...node.getAttributeNames()].filter((name) => /^on/i.test(name))).toEqual([]);
          expect(node.hasAttribute("style") && node.tagName !== "SPAN" && node.tagName !== "TH" && node.tagName !== "TD").toBe(false);
        }
        act(() => root!.unmount());
        root = undefined;
      }
    });
  }

  test("raw HTML is shown as visible text", () => {
    expect(render("<script>alert(1)</script>").textContent).toContain("<script>alert(1)</script>");
    expect(render("<img src=x onerror=alert(1)>").textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("javascript:, data:text/html, vbscript: and other schemes never become links or images", () => {
    for (const url of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "vbscript:msgbox(1)", "data:text/html;base64,AAAA", "file:///etc/passwd", "blob:abc", "//evil.test/x", "/admin", "mailto:a@b.co", "ftp://a.test/x"]) {
      const el = render(`[label](${url}) ![alt](${url})`);
      expect(el.querySelector("a")).toBeNull();
      expect(el.querySelector("img")).toBeNull();
      expect(el.textContent).toContain("label");
      act(() => root!.unmount());
      root = undefined;
    }
  });

  test("http(s) links open in a new tab without opener; titles and labels stay text", () => {
    const link = render('[x](https://a.test/p?q=1 "T <1>")').querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://a.test/p?q=1");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("images: https and small data:image render hardened, oversized or svg data do not", () => {
    const img = render("![a cat](https://example.com/cat.png)").querySelector("img")!;
    expect([img.getAttribute("src"), img.getAttribute("alt"), img.getAttribute("referrerpolicy")]).toEqual(["https://example.com/cat.png", "a cat", "no-referrer"]);
    expect(render("![](data:image/png;base64,iVBORw0KGgo=)").querySelector("img")).not.toBeNull();
    expect(render("![](data:image/svg+xml;base64,PHN2Zz4=)").querySelector("img")).toBeNull();
    expect(chatUrlTransform("data:image/png;base64," + "A".repeat(512 * 1024), "src", { tagName: "img" })).toBe("");
    expect(chatUrlTransform("data:image/png;base64,AAAA", "href", { tagName: "a" })).toBe("");
  });

  test("a very long message renders in reasonable time", () => {
    const long = Array.from({ length: 4000 }, (_, i) => `Line ${i} with **bold**, \`code\`, [link](https://a.test/${i}) and some more words to fill the line.`).join("\n\n");
    const started = performance.now();
    const el = render(long);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(el.querySelectorAll("p").length).toBe(4000);
    const table = "| A | B |\n| - | - |\n" + Array.from({ length: 2000 }, (_, i) => `| ${i} | x |`).join("\n");
    const startedTable = performance.now();
    render(table);
    expect(performance.now() - startedTable).toBeLessThan(15_000);
  }, 40_000);
});
