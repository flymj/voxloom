import { expect, test } from "bun:test";

import { WORKBENCH_CSS, WORKBENCH_JS } from "../src/channels/workbench/assets.ts";
import {
  renderWorkbenchMarkdown,
  workbenchMarkdownBrowserSource,
} from "../src/channels/workbench/markdown.ts";

test("workbench markdown renders common GFM blocks", () => {
  const html = renderWorkbenchMarkdown([
    "# Title",
    "",
    "Hello **bold** and *em* and ~~strike~~ and `code`.",
    "",
    "- one",
    "- two",
    "",
    "1. first",
    "2. second",
    "",
    "> quoted **x**",
    "",
    "```js",
    "const x = 1;",
    "```",
    "",
    "| A | B |",
    "| --- | ---: |",
    "| 1 | 2 |",
    "",
    "[link](https://example.com) and https://example.com/path",
    "",
    "- [x] done",
    "- [ ] todo",
  ].join("\n"));

  expect(html).toContain("<h1>Title</h1>");
  expect(html).toContain("<strong>bold</strong>");
  expect(html).toContain("<em>em</em>");
  expect(html).toContain("<del>strike</del>");
  expect(html).toContain("<code>code</code>");
  expect(html).toContain("<ul>");
  expect(html).toContain("<ol>");
  expect(html).toContain("<blockquote>");
  expect(html).toContain('<pre><code class="language-js">');
  expect(html).toContain("const x = 1;");
  expect(html).toContain("<table>");
  expect(html).toContain('style="text-align:right"');
  expect(html).toContain('href="https://example.com"');
  expect(html).toContain('href="https://example.com/path"');
  expect(html).toContain("checked");
  expect(html).toContain('class="task"');
});

test("workbench markdown escapes HTML and drops unsafe URLs", () => {
  const html = renderWorkbenchMarkdown([
    "<script>alert(1)</script>",
    "",
    "[click](javascript:alert(1))",
    "",
    "[ok](https://example.com/a?q=1)",
    "",
    "```",
    "<img src=x onerror=alert(1)>",
    "```",
  ].join("\n"));

  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("javascript:");
  expect(html).toContain('href="https://example.com/a?q=1"');
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(html).not.toContain("<img");
});

test("workbench markdown does not italicize snake_case", () => {
  const html = renderWorkbenchMarkdown("use foo_bar_baz please");
  expect(html).toContain("foo_bar_baz");
  expect(html).not.toContain("<em>");
});

test("workbench markdown keeps incomplete fences readable while streaming", () => {
  const html = renderWorkbenchMarkdown("```ts\nconst x = 1;");
  expect(html).toContain("<pre><code class=\"language-ts\">");
  expect(html).toContain("const x = 1;");
});

test("workbench markdown browser source is valid JS and the page still parses", () => {
  const source = workbenchMarkdownBrowserSource();
  expect(source).toContain("function renderWorkbenchMarkdown");
  expect(source).toContain("function renderMarkdown");
  expect(() => new Function(source + "\nreturn renderWorkbenchMarkdown('# Hi');")).not.toThrow();
  const html = new Function(source + "\nreturn renderWorkbenchMarkdown('# Hi *there*');")();
  expect(html).toBe("<h1>Hi <em>there</em></h1>");
  expect(() => new Function(WORKBENCH_JS)).not.toThrow();
  expect(WORKBENCH_JS).toContain("function renderWorkbenchMarkdown");
  expect(WORKBENCH_JS).toContain('class="md"');
  expect(WORKBENCH_CSS).toContain(".msg .md pre");
  expect(WORKBENCH_CSS).toContain(".msg .md table");
});

test("workbench markdown binding survives bundle identifier renaming", () => {
  const source = workbenchMarkdownBrowserSource();
  expect(source).toMatch(/^const renderWorkbenchMarkdown = function/m);
  const renamed = source.replace(/= function [A-Za-z_$][\w$]*/, "= function mangledMarkdown");
  const html = new Function(renamed + "\nreturn renderMarkdown('# Hi *there*');")();
  expect(html).toBe("<h1>Hi <em>there</em></h1>");
});
