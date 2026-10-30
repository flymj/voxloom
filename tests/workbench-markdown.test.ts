import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { checkWorkbenchMarkdownBundle } from "../scripts/build-workbench-markdown.ts";
import { createWorkbenchMarkdownRenderer } from "../src/channels/workbench/markdown/client/entry.ts";
import { WORKBENCH_MARKDOWN_JS } from "../src/channels/workbench/markdown/generated.ts";

const renderer = createWorkbenchMarkdownRenderer();
const render = (text: string, final?: boolean) => renderer.render(text, final === undefined ? {} : { final });

// ---------------------------------------------------------------------------
// Ported from tests/workbench-markdown.test.ts (hand-rolled renderer).
// ---------------------------------------------------------------------------

test("renders common GFM blocks", () => {
  const html = render([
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
  expect(html).toContain("<s>strike</s>"); // old renderer emitted <del>
  expect(html).toContain("<code>code</code>");
  expect(html).toContain("<ul>");
  expect(html).toContain("<ol>");
  expect(html).toContain("<blockquote>");
  expect(html).toContain('<code class="hljs language-js">'); // old: <pre><code class="language-js">
  expect(html).toContain("const");
  expect(html).toContain("<table>");
  expect(html).toContain('class="align-right"');
  expect(html).not.toContain("style=");
  expect(html).toContain('href="https://example.com"');
  expect(html).toContain('href="https://example.com/path"');
  expect(html).toContain("checked");
  expect(html).toContain('class="task"');
});

test("escapes HTML and does not link unsafe URLs", () => {
  const html = render([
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
  expect(html).not.toContain("<script");
  // Old renderer kept only the label; markdown-it leaves a rejected link as literal text.
  expect(html).not.toContain("href=\"javascript");
  expect(html).not.toContain("<a href=\"javascript");
  expect(html).toContain('href="https://example.com/a?q=1"');
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(html).not.toContain("<img");
});

test("does not italicize snake_case", () => {
  const html = render("use foo_bar_baz please");
  expect(html).toContain("foo_bar_baz");
  expect(html).not.toContain("<em>");
});

test("keeps incomplete fences readable while streaming", () => {
  const html = render("```ts\nconst x = 1;", false);
  expect(html).toContain('<figure class="code">');
  expect(html).toContain('<code class="hljs language-ts">');
  expect(html).toContain("const x = 1;");
});

test("empty input renders nothing", () => {
  expect(render("")).toBe("");
});

test("headings and emphasis render inline", () => {
  expect(render("# Hi *there*")).toBe("<h1>Hi <em>there</em></h1>\n");
});

// ---------------------------------------------------------------------------
// Features
// ---------------------------------------------------------------------------

describe("features", () => {
  test("nested lists", () => {
    const html = render("- a\n  - b\n    - c\n- d\n\n1. x\n   1. y");
    expect(html).toMatch(/<li>a\n<ul>\n<li>b\n<ul>\n<li>c<\/li>/);
    expect(html).toContain("<ol>\n<li>x\n<ol>\n<li>y</li>");
  });

  test("setext headings", () => {
    expect(render("Title\n=====\n\nSub\n---")).toBe("<h1>Title</h1>\n<h2>Sub</h2>\n");
  });

  test("single newline is a hard break (breaks:true)", () => {
    expect(render("one\ntwo")).toBe("<p>one<br>\ntwo</p>\n");
  });

  test("HTML entities", () => {
    expect(render("&copy; &amp; &lt;b&gt;")).toBe("<p>© &amp; &lt;b&gt;</p>\n");
  });

  test("reference-style links", () => {
    const html = render("see [docs][d] and [d]\n\n[d]: https://example.com/docs");
    expect(html.match(/<a href="https:\/\/example.com\/docs" target="_blank" rel="noopener noreferrer">/g)?.length).toBe(2);
  });

  test("tables with alignment get a scroll wrapper and align classes", () => {
    const html = render("| L | C | R |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |");
    expect(html.startsWith('<div class="table-wrap"><table>')).toBe(true);
    expect(html.trimEnd().endsWith("</table></div>")).toBe(true);
    expect(html).toContain('<th class="align-left">L</th>');
    expect(html).toContain('<th class="align-center">C</th>');
    expect(html).toContain('<td class="align-right">3</td>');
    expect(html).not.toContain("style=");
  });

  test("two trailing spaces are a hard break", () => {
    expect(render("one  \ntwo")).toBe("<p>one<br>\ntwo</p>\n");
  });

  test("blockquote containing a list", () => {
    const html = render("> intro\n>\n> - a\n> - b");
    expect(html).toContain("<blockquote>");
    expect(html).toMatch(/<blockquote>[\s\S]*<ul>\n<li>a<\/li>\n<li>b<\/li>\n<\/ul>[\s\S]*<\/blockquote>/);
  });

  test("autolink excludes trailing punctuation", () => {
    const html = render("see https://example.com/x.");
    expect(html).toContain('href="https://example.com/x"');
    expect(html).toContain("</a>.");
  });

  test("task lists", () => {
    const html = render("- [x] done\n- [ ] todo\n- [X] shout\n- plain [x] not a task");
    expect(html).toContain('<li class="task"><input type="checkbox" disabled checked> done</li>');
    expect(html).toContain('<li class="task"><input type="checkbox" disabled> todo</li>');
    expect(html).toContain('<li class="task"><input type="checkbox" disabled checked> shout</li>');
    expect(html).toContain("<li>plain [x] not a task</li>");
  });

  test("strikethrough", () => {
    expect(render("~~gone~~")).toBe("<p><s>gone</s></p>\n");
  });

  test("autolinks only http(s); bare domains and mail stay text", () => {
    const html = render("go https://example.com/a?b=1, or README.md or a@b.co or <https://x.dev/p>");
    expect(html).toContain('<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1</a>,');
    expect(html).toContain('<a href="https://x.dev/p"');
    expect(html).toContain("README.md");
    expect(html).not.toContain("mailto:");
    expect(html.match(/<a /g)?.length).toBe(2);
  });

  test("fenced code: language label, copy button, hljs spans", () => {
    const html = render("```ts\nconst x = 1;\n```");
    expect(html).toBe(
      '<figure class="code"><figcaption><span class="lang">ts</span>'
      + '<button type="button" class="copy" data-copy>复制</button></figcaption>'
      + '<pre><code class="hljs language-ts"><span class="hljs-keyword">const</span> x = '
      + '<span class="hljs-number">1</span>;\n'
      + "</code></pre></figure>\n",
    );
  });

  test("every registered language and the common aliases highlight", () => {
    const names = ["javascript", "typescript", "json", "bash", "shell", "python", "go", "rust", "java", "kotlin",
      "c", "cpp", "csharp", "sql", "yaml", "xml", "css", "markdown", "diff", "dockerfile", "ini", "makefile", "plaintext",
      "js", "ts", "sh", "zsh", "yml", "html", "toml", "py", "tsx", "jsonc"];
    for (const name of names) {
      const html = render("```" + name + "\nx\n```");
      expect(html).toContain(`<span class="lang">${name}</span>`);
      expect(html).toContain(`language-${name}`);
    }
    expect(render("```json\n{\"a\": 1}\n```")).toContain("hljs-attr");
    expect(render("```sh\necho $HOME\n```")).toContain("hljs-");
    expect(render("```html\n<b>x</b>\n```")).toContain("hljs-tag");
    expect(render("```toml\nkey = \"v\"\n```")).toContain("hljs-");
  });

  test("unknown language: escaped text, label kept, no spans", () => {
    const html = render("```brainfuck\n<+>&\n```");
    expect(html).toContain('<span class="lang">brainfuck</span>');
    expect(html).toContain('<code class="hljs language-brainfuck">&lt;+&gt;&amp;\n</code>');
    expect(html).not.toContain("hljs-");
  });

  test("fence without language and indented code are labelled text, unhighlighted", () => {
    const plain = render("```\nconst a = 1;\n```");
    expect(plain).toContain('<span class="lang">text</span>');
    expect(plain).not.toContain("hljs-");
    const indented = render("para\n\n    const a = 1;");
    expect(indented).toContain('<figure class="code">');
    expect(indented).toContain('<span class="lang">text</span>');
    expect(indented).not.toContain("hljs-");
  });

  test("hostile info strings never reach attributes", () => {
    const html = render("```\"><script>alert(1)</script>\nx\n```");
    expect(html).toContain('<span class="lang">text</span>');
    expect(html).not.toContain("<script");
    const html2 = render("```ts onmouseover=alert(1)\nx\n```");
    expect(html2).toContain('<span class="lang">ts</span>');
    expect(html2).not.toContain("onmouseover");
  });

  test("inline code only escapes", () => {
    expect(render("`<b>&</b>`")).toBe("<p><code>&lt;b&gt;&amp;&lt;/b&gt;</code></p>\n");
  });

  test("images: https renders <img> with hardened attributes", () => {
    expect(render("![a cat](https://example.com/cat.png)")).toBe(
      '<p><img src="https://example.com/cat.png" alt="a cat" loading="lazy" decoding="async" referrerpolicy="no-referrer"></p>\n',
    );
  });

  test("images: small data:image is accepted", () => {
    const html = render("![](data:image/png;base64,iVBORw0KGgo=)");
    expect(html).toContain('<img src="data:image/png;base64,iVBORw0KGgo="');
    for (const type of ["jpeg", "gif", "webp"]) {
      expect(render(`![](data:image/${type};base64,AAAA)`)).toContain(`<img src="data:image/${type};base64,AAAA"`);
    }
  });

  test("images: oversized data URI is rejected and the markup stays text", () => {
    const prefix = "data:image/png;base64,";
    const atLimit = prefix + "A".repeat(512 * 1024 - prefix.length);
    expect(render(`![ok](${atLimit})`)).toContain("<img ");
    const over = prefix + "A".repeat(512 * 1024 - prefix.length + 1);
    const html = render(`![big](${over})`);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html.length).toBeLessThan(over.length + 200); // still just escaped text, nothing doubled
  });

  test("links get target and rel; titles are escaped", () => {
    expect(render('[x](https://a.test/p "T <1>")')).toBe(
      '<p><a href="https://a.test/p" title="T &lt;1&gt;" target="_blank" rel="noopener noreferrer">x</a></p>\n',
    );
  });

  test("blockquotes nest; hr renders", () => {
    expect(render("> a\n> > b\n\n---")).toBe("<blockquote>\n<p>a</p>\n<blockquote>\n<p>b</p>\n</blockquote>\n</blockquote>\n<hr>\n");
  });

  test("backslash escapes", () => {
    expect(render("\\*not em\\* \\<b\\>")).toBe("<p>*not em* &lt;b&gt;</p>\n");
  });

  test("CRLF input is normalized", () => {
    expect(render("a\r\n\r\nb")).toBe("<p>a</p>\n<p>b</p>\n");
  });

  test("a fence inside a list item or quote keeps its structure", () => {
    expect(render("> ```ts\n> let a = 1;\n> ```")).toContain("hljs-keyword");
    expect(render("- item\n\n  ```ts\n  let a = 1;\n  ```")).toContain("hljs-keyword");
  });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe("streaming", () => {
  const open = "intro\n\n```ts\nconst answer: number = 42;";

  test("final:false does not highlight an unterminated fence", () => {
    const html = render(open, false);
    expect(html).toContain('<figure class="code">');
    expect(html).toContain('<span class="lang">ts</span>');
    expect(html).toContain("const answer: number = 42;");
    expect(html).not.toContain("hljs-");
  });

  test("final:true (and the default) highlight the same text", () => {
    expect(render(open, true)).toContain("hljs-keyword");
    expect(render(open)).toContain("hljs-keyword");
  });

  test("final:false still highlights fences that are closed", () => {
    const html = render("```ts\nconst a = 1;\n```\n\n```py\ndef f():", false);
    const figures = html.split("</figure>");
    expect(figures[0]).toContain("hljs-keyword");
    expect(figures[1]).not.toContain("hljs-");
  });

  test("closing marker shorter than the opener does not close", () => {
    expect(render("````ts\nconst a = 1;\n```", false)).not.toContain("hljs-");
    expect(render("````ts\nconst a = 1;\n````", false)).toContain("hljs-");
    expect(render("~~~ts\nconst a = 1;\n~~~", false)).toContain("hljs-");
    expect(render("~~~ts\nconst a = 1;\n```", false)).not.toContain("hljs-");
  });

  test("an unterminated fence inside a quote is not highlighted while streaming", () => {
    expect(render("> ```ts\n> const a = 1;", false)).not.toContain("hljs-");
    expect(render("> ```ts\n> const a = 1;\n> ```", false)).toContain("hljs-");
  });

  test("every prefix of a streamed message renders without throwing and without raw markup", () => {
    const message = "# T\n\n- [x] a\n- b\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![i](https://e.test/i.png) <b>x</b>";
    for (let end = 0; end <= message.length; end += 1) {
      const html = render(message.slice(0, end), end === message.length);
      assertSafe(html);
    }
  });
});

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

const ALLOWED_ATTRS: Record<string, string[]> = {
  a: ["href", "title", "target", "rel"],
  img: ["src", "alt", "title", "loading", "decoding", "referrerpolicy"],
  input: ["type", "disabled", "checked"],
  button: ["type", "class", "data-copy"],
  th: ["class"],
  td: ["class"],
  li: ["class"],
  span: ["class"],
  code: ["class"],
  figure: ["class"],
  div: ["class"],
  ol: ["start"],
};
const PLAIN_TAGS = ["p", "br", "hr", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "s", "table", "thead",
  "tbody", "tr", "th", "td", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "figcaption", "span", "button", "div", "a", "img", "input"];
const TAG_RE = /<(\/?)([a-z][a-z0-9]*)((?:\s+[^\s=>"<]+(?:="[^"<>]*")?)*)\s*>/g;
const ATTR_RE = /\s+([^\s=>"<]+)(?:="([^"<>]*)")?/g;
const DANGEROUS = /<\s*\/?\s*(script|iframe|style|svg|math|object|embed|form|link|meta|base|details|video|audio|source|template|noscript|frame|frameset|applet|textarea|select|option|marquee)\b/i;

/**
 * Structural check on rendered output: every "<" starts a tag we generate, tag
 * names and attribute names are allowlisted (so no on* handlers), and every
 * href/src is http(s) or a small data:image.
 */
function assertSafe(html: string): void {
  expect(html).not.toMatch(DANGEROUS);
  const lessThan = (html.match(/</g) ?? []).length;
  let tags = 0;
  for (const match of html.matchAll(TAG_RE)) {
    tags += 1;
    const name = match[2]!;
    expect(PLAIN_TAGS).toContain(name);
    const attrs = match[3] ?? "";
    const allowed = ALLOWED_ATTRS[name] ?? [];
    let consumed = "";
    for (const attr of attrs.matchAll(ATTR_RE)) {
      consumed += attr[0];
      const attrName = attr[1]!;
      expect(attrName).not.toMatch(/^on/i);
      expect(allowed).toContain(attrName);
      const value = attr[2] ?? "";
      if (attrName === "href") expect(value).toMatch(/^https?:\/\//i);
      if (attrName === "src") expect(value).toMatch(/^(?:https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$)/i);
      if (attrName === "target") expect(value).toBe("_blank");
      if (attrName === "rel") expect(value).toBe("noopener noreferrer");
      expect(attrName).not.toBe("style");
      // quotes in values are always entity-escaped, so a value can never close early
      expect(value).not.toContain('"');
    }
    expect(consumed).toBe(attrs);
  }
  expect(tags).toBe(lessThan);
  // Task-spec invariants.
  // Escaped literal text may mention these words; real markup (tags with
  // attribute values blanked) and href/src values never may.
  const markup = (html.match(/<[^>]*>/g) ?? []).join("").replace(/="[^"]*"/g, '=""');
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<iframe");
  expect(markup).not.toMatch(/on[a-z]+=/i);
  for (const match of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) expect(match[1]).not.toMatch(/^\s*(?:javascript|vbscript):/i);
  for (const anchor of html.match(/<a\b[^>]*>/g) ?? []) expect(anchor).toContain(' target="_blank" rel="noopener noreferrer"');
  for (const image of html.match(/<img\b[^>]*>/g) ?? []) expect(image).toContain(' loading="lazy" decoding="async" referrerpolicy="no-referrer"');
}

const ATTACKS: Array<[string, string]> = [
  ["script tag", "<script>alert(1)</script>"],
  ["script with src", '<script src="https://evil.test/x.js"></script>'],
  ["img onerror", "<img src=x onerror=alert(1)>"],
  ["img onerror quoted", '<img src="x" onerror="alert(1)">'],
  ["iframe", '<iframe src="https://evil.test"></iframe>'],
  ["iframe srcdoc", '<iframe srcdoc="<script>alert(1)</script>"></iframe>'],
  ["nested iframe", "<div><iframe><iframe src=javascript:alert(1)></iframe></iframe></div>"],
  ["js link", "[x](javascript:alert(1))"],
  ["mixed case js link", "[x](JaVaScRiPt:alert(1))"],
  ["tab-split js link", "[x](java\tscript:alert(1))"],
  ["newline-split js link", "[x](java\nscript:alert(1))"],
  ["leading space js link", "[x]( javascript:alert(1))"],
  ["angle js link", "[x](<javascript:alert(1)>)"],
  ["vbscript link", "[x](vbscript:msgbox(1))"],
  ["data html image", "![](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
  ["data html link", "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
  ["data svg image", "![](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)"],
  ["data image link", "[x](data:image/png;base64,AAAA)"],
  ["data js link", "[x](data:application/javascript,alert(1))"],
  ["protocol-relative link", "[x](//evil.test/x)"],
  ["protocol-relative image", "![](//evil.test/x.png)"],
  ["file link", "[x](file:///etc/passwd)"],
  ["blob link", "[x](blob:https://a.test/uuid)"],
  ["ftp link", "[x](ftp://a.test/x)"],
  ["relative link", "[x](/admin/delete)"],
  ["raw anchor", '<a href="javascript:alert(1)">x</a>'],
  ["raw anchor onclick", '<a href="https://a.test" onclick="alert(1)">x</a>'],
  ["svg onload", "<svg onload=alert(1)>"],
  ["svg with script", "<svg><script>alert(1)</script></svg>"],
  ["style tag", "<style>body{display:none}</style>"],
  ["style attribute", '<p style="position:fixed;inset:0">x</p>'],
  ["decimal entity js", "[x](&#106;avascript:alert(1))"],
  ["hex entity js", "[x](&#x6A;avascript:alert(1))"],
  ["entity-encoded colon", "[x](javascript&colon;alert(1))"],
  ["entity-encoded tag", "&lt;script&gt;alert(1)&lt;/script&gt;"],
  ["entity-encoded lt numeric", "&#60;script&#62;alert(1)&#60;/script&#62;"],
  ["math", "<math><mi xlink:href=javascript:alert(1)>x</mi></math>"],
  ["details ontoggle", "<details open ontoggle=alert(1)>x</details>"],
  ["unterminated tag", "<img src=x onerror=alert(1)"],
  ["unterminated script", "<script>alert(1)"],
  ["unterminated comment", "<!-- <script>alert(1)</script>"],
  ["comment break-out", "<!-- --><script>alert(1)</script>"],
  ["cdata", "<![CDATA[<script>alert(1)</script>]]>"],
  ["table cell handler", "| a | b |\n| - | - |\n| <img src=x onerror=alert(1)> | <b onmouseover=alert(1)>y</b> |"],
  ["table header handler", "| <svg onload=alert(1)> | b |\n| - | - |\n| 1 | 2 |"],
  ["link title injection", '[x](https://a.test "onmouseover=alert(1)")'],
  ["link title quote break", '[x](https://a.test "a\\" onmouseover=\\"alert(1)")'],
  ["link title entity quote", '[x](https://a.test "&quot; onmouseover=&quot;alert(1)")'],
  ["link url quote break", '[x](https://a.test/"onmouseover="alert(1))'],
  ["link url entity quote", "[x](https://a.test/&quot;onmouseover=&quot;alert(1))"],
  ["autolink js", "<javascript:alert(1)>"],
  ["autolink vbscript", "<vbscript:msgbox(1)>"],
  ["autolink data", "<data:text/html;base64,AAAA>"],
  ["autolink mail", "<a@b.co> <mailto:a@b.co>"],
  ["bare js scheme", "javascript:alert(1) //evil.test www.evil.test evil.test/x"],
  ["image alt quote", '![x" onerror="alert(1)](https://a.test/x.png)'],
  ["image alt entity", "![x&quot; onerror=&quot;alert(1)](https://a.test/x.png)"],
  ["image alt markup", "![<script>alert(1)</script>](https://a.test/x.png)"],
  ["image title", '![a](https://a.test/x.png "x\\" onerror=\\"alert(1)")'],
  ["image url quote break", '![a](https://a.test/x.png"onerror="alert(1))'],
  ["fence info script", "```<script>alert(1)</script>\nx\n```"],
  ["fence info quote break", '```ts" onmouseover="alert(1)\nx\n```'],
  ["fence info entity", "```ts&quot; onmouseover=&quot;x\nx\n```"],
  ["fence body markup", "```html\n<script>alert(1)</script><img src=x onerror=alert(1)>\n```"],
  ["fence body breakout", "```\n</code></pre></figure><script>alert(1)</script>\n```"],
  ["indented code markup", "p\n\n    <script>alert(1)</script>"],
  ["inline code markup", "`</code><script>alert(1)</script>`"],
  ["heading markup", "# <script>alert(1)</script>"],
  ["emphasis markup", "*<img src=x onerror=alert(1)>*"],
  ["blockquote markup", "> <iframe src=javascript:alert(1)>"],
  ["list markup", "- <script>alert(1)</script>\n- [x] <img src=x onerror=alert(1)>"],
  ["task item markup", "- [ ] \"><script>alert(1)</script>"],
  ["reference definition js", "[x]\n\n[x]: javascript:alert(1)"],
  ["reference definition title", '[x]\n\n[x]: https://a.test "onmouseover=alert(1)"'],
  ["reference image js", "![x]\n\n[x]: javascript:alert(1)"],
  ["null byte", "[x](java\u0000script:alert(1)) <scr\u0000ipt>alert(1)</scr\u0000ipt>"],
  ["unicode lookalike brackets", "＜script＞alert(1)＜/script＞"],
  ["html in link label", "[<img src=x onerror=alert(1)>](https://a.test)"],
  ["html in image-in-link", "[![<b>](https://a.test/x.png)](javascript:alert(1))"],
  ["meta refresh", '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">'],
  ["base href", '<base href="https://evil.test/">'],
  ["form action", '<form action="https://evil.test"><button>x</button></form>'],
  ["object data", '<object data="javascript:alert(1)"></object>'],
  ["escaped bracket link", "\\[x](javascript:alert(1))"],
  ["very long unclosed tag", "<a " + "x=1 ".repeat(5000)],
];

describe("security", () => {
  test("corpus has at least 40 distinct attack inputs", () => {
    expect(new Set(ATTACKS.map(([, input]) => input)).size).toBeGreaterThanOrEqual(40);
  });

  for (const [name, input] of ATTACKS) {
    test(`${name} -> safe output`, () => {
      assertSafe(render(input));
      assertSafe(render(input, false));
      // Same payload wrapped in containers where parsing differs.
      assertSafe(render(`> ${input.replaceAll("\n", "\n> ")}`));
      assertSafe(render(`- ${input.replaceAll("\n", "\n  ")}`));
    });
  }

  test("the safety checker really rejects hostile markup (meta test)", () => {
    for (const bad of [
      "<script>alert(1)</script>",
      '<a href="javascript:alert(1)">x</a>',
      '<img src="x" onerror="alert(1)">',
      '<p onclick="x">x</p>',
      "<svg onload=alert(1)>",
      '<a href="https://a.test" target="_blank" rel="noopener noreferrer" onmouseover="x">x</a>',
      '<img src="data:image/svg+xml;base64,AAAA">',
    ]) {
      expect(() => assertSafe(bad)).toThrow();
    }
    assertSafe("<p>fine &lt;script&gt;</p>");
  });

  test("rejected URLs are never turned into href or src", () => {
    for (const url of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "vbscript:x", "file:///etc/passwd", "blob:abc-123", "//evil.test", "data:text/html;base64,AAAA"]) {
      const html = render(`[a](${url}) ![b](${url})`);
      expect(html).not.toMatch(/(?:href|src)="/);
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("<img");
    }
  });

  test("data:image links are not clickable even though images accept them", () => {
    const html = render("[x](data:image/png;base64,AAAA)");
    expect(html).not.toContain("<a ");
  });

  test("literal dangerous text is shown escaped, not executed", () => {
    expect(render("<script>alert(1)</script>")).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n");
    expect(render("<img src=x onerror=alert(1)>")).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>\n");
  });
});

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

describe("bundle", () => {
  const load = () => {
    const stub: Record<string, unknown> = {};
    new Function("globalThis", WORKBENCH_MARKDOWN_JS)(stub);
    return stub.voxloomWorkbenchMarkdown as { render(text: string, options?: { final?: boolean }): string };
  };

  test("evaluating the IIFE exposes voxloomWorkbenchMarkdown.render", () => {
    const api = load();
    expect(typeof api.render).toBe("function");
    expect(api.render("**a**")).toBe("<p><strong>a</strong></p>\n");
  });

  test("the bundle renders exactly like the source module", () => {
    const api = load();
    const samples = [
      "# T\n\n- [x] a\n- [ ] b\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| :- | -: |\n| 1 | 2 |\n\n![i](https://e.test/i.png) [l](https://e.test)",
      "```py\ndef f():",
      "<script>alert(1)</script> [x](javascript:alert(1))",
    ];
    for (const sample of samples) {
      expect(api.render(sample)).toBe(render(sample));
      expect(api.render(sample, { final: false })).toBe(render(sample, false));
    }
  });

  test("the bundle is self-contained: no absolute paths, source maps or module syntax", () => {
    expect(WORKBENCH_MARKDOWN_JS).not.toContain(resolve(import.meta.dir, ".."));
    expect(WORKBENCH_MARKDOWN_JS).not.toMatch(/sourceMappingURL/);
    expect(WORKBENCH_MARKDOWN_JS).not.toMatch(/^\s*(?:import|export)\s/m);
    expect(WORKBENCH_MARKDOWN_JS.startsWith("(")).toBe(true);
  });

  test("committed generated.ts matches the build", async () => {
    await checkWorkbenchMarkdownBundle(resolve(import.meta.dir, ".."));
  });
});
