import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "../..");
const modulePath = join(projectRoot, "scripts/lib/console-bundle.ts");
const temporaryRoots: string[] = [];
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>本地开发骨架</title><link rel="stylesheet" href="/assets/console.css">
<script src="/assets/console.js" defer></script></head>
<body><main id="console-root" aria-busy="true">本地开发骨架</main></body></html>`;
const entry = `import { message } from "./message.ts";
const root = document.getElementById("console-root");
if (root) { root.textContent = message; root.setAttribute("aria-busy", "false"); }`;
const styles = [":root { --ink: #223140; }", "body { margin: 0; }", "main { color: var(--ink); }", ".vl-fill { flex: 1; }", ".vc-page { gap: 0; }", ".vt-list { gap: 0; }", ".va-page { gap: 0; }", ".vk-page { gap: 0; }", ".vr-page { gap: 0; }", ".compact-path { display: none; }"];

async function bundler() {
  // Keep a missing implementation a contract assertion during the first RED run.
  expect(await Bun.file(modulePath).exists()).toBe(true);
  return import("../../scripts/lib/console-bundle.ts");
}

async function put(root: string, path: string, content: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "voxloom-console-")));
  temporaryRoots.push(root);
  const client = join(root, "src/admin/console/client");
  await put(client, "entry.ts", entry);
  await put(client, "message.ts", 'export const message = "控制台模块已就绪";');
  await put(client, "index.html", html);
  for (const [index, name] of ["tokens", "layout", "components", "ui", "channels", "tasks", "account", "knowledge", "resources", "responsive"].entries()) {
    await put(client, `styles/${name}.css`, styles[index]!);
  }
  return { root, client };
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const file = Bun.file(join(root, path));
    if (await file.exists()) result[path] = await file.text();
  }
  return result;
}

function execute(js: string) {
  const element = {
    textContent: "pending",
    attributes: new Map([["aria-busy", "true"]]),
    setAttribute(name: string, value: string) { this.attributes.set(name, value); },
  };
  const requestedIds: string[] = [];
  const document = {
    getElementById(id: string) {
      requestedIds.push(id);
      return id === "console-root" ? element : null;
    },
  };
  // Deliberately execute the built browser JS against a server-side fake DOM.
  new Function("document", js)(document);
  return { element, requestedIds };
}

async function exportsFrom(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Console V2 A1 read-only browser bundle", () => {
  test("is byte-identical on repeated builds without writing files", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root } = await fixture();
    const before = await snapshot(root);
    const first = await buildConsoleBundle(root);
    expect(await buildConsoleBundle(root)).toEqual(first);
    expect(Object.keys(first).sort()).toEqual(["css", "html", "js"]);
    expect(await snapshot(root)).toEqual(before);
  });

  test("is independent of absolute root and contains no server or source-map baggage", async () => {
    const { buildConsoleBundle } = await bundler();
    const a = await fixture();
    const b = await fixture();
    const first = await buildConsoleBundle(a.root);
    expect(await buildConsoleBundle(b.root)).toEqual(first);
    for (const output of Object.values(first)) {
      expect(output).not.toContain(a.root);
      expect(output).not.toContain(b.root);
      expect(output).not.toMatch(/sourceMappingURL|\bBun\b|\bprocess\b|node:|bun:/);
    }
    expect(execute(first.js).element.textContent).toBe("控制台模块已就绪");
  });

  test("joins CSS in tokens, layout, components order with a newline", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "styles/ignored.css", "must not be bundled");
    const bundle = await buildConsoleBundle(root);
    expect(bundle.css).toBe(styles.join("\n"));
    expect(bundle.html).toBe(html);
  });

  test("requires an absolute project root", async () => {
    const { buildConsoleBundle } = await bundler();
    await expect(buildConsoleBundle(".")).rejects.toThrow(/absolute/i);
  });

  test("serializes deterministically and roundtrips quotes, slashes and Unicode", async () => {
    const { serializeConsoleBundle } = await bundler();
    const bundle = { html: '<p title="引号">\'中文\\\n</p>', css: '/* \\ " \u2028 */', js: 'const 文本 = "\\\\";\u2029' };
    const serialized = serializeConsoleBundle(bundle);
    expect(serialized).toBe(serializeConsoleBundle(bundle));
    expect(serialized).toBe(`// Generated; do not edit.\nexport const CONSOLE_HTML = ${JSON.stringify(bundle.html)};\nexport const CONSOLE_CSS = ${JSON.stringify(bundle.css)};\nexport const CONSOLE_JS = ${JSON.stringify(bundle.js)};\n`);
    const values = await exportsFrom(serialized);
    expect(values.CONSOLE_HTML).toBe(bundle.html);
    expect(values.CONSOLE_CSS).toBe(bundle.css);
    expect(values.CONSOLE_JS).toBe(bundle.js);
    expect(Object.keys(values).sort()).toEqual(["CONSOLE_CSS", "CONSOLE_HTML", "CONSOLE_JS"]);
  });

  test("supports relative TS and JS modules inside the client root", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", 'export { message } from "./nested/message.js";');
    await put(client, "nested/message.js", 'export const message = "正常中文文案";');
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("正常中文文案");
  });

  test("erases type-only imports without resolving or loading a server graph", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "entry.ts", `import type { Missing } from "../../server-does-not-exist.ts";
import { type Stats } from "node:fs";
type Other = import("bun:sqlite").Database;
${entry}`);
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
  });

  for (const declaration of [
    'interface State { process: string; Buffer: string; } interface Bun extends State {}',
    'type process = { Buffer: string; Bun: string }; type Buffer = process;',
  ]) {
    test(`erases type declarations with server-like names: ${declaration}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "message.ts", `${declaration}\nexport const message = "控制台模块已就绪";`);
      expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
    });
  }

  for (const heritage of [
    'class View extends Buffer {}',
    'class View extends (require("node:fs")) {}',
    'const bases = {}; class View extends bases[process.argv[0]] {}',
  ]) {
    test(`checks class extends expressions for server values: ${heritage}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "message.ts", `${heritage}\nexport const message = "控制台模块已就绪";`);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/server runtime identifier is forbidden/i);
    });
  }

  test("allows a local class base while erasing implements, interface heritage and type arguments", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", `interface process { label: string; }
interface Buffer extends process {}
type require = string;
class LocalBase<T> { constructor(public label: T) {} }
class View extends LocalBase<require> implements Buffer {}
export const message = new View("控制台模块已就绪").label;`);
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
  });

  test("keeps the value in a mixed type/value import without inspecting type specifiers", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", 'export type Buffer = string; export const message = "控制台模块已就绪";');
    await put(client, "entry.ts", entry.replace("{ message }", "{ type Buffer, message }"));
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
  });

  for (const source of [
    'export { type Buffer, message } from "./payload.ts";',
    'import { type Buffer, message } from "./payload.ts"; export { type Buffer, message };',
  ]) {
    test(`keeps values in mixed type/value exports: ${source}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "payload.ts", 'export type Buffer = string; export const message = "控制台模块已就绪";');
      await put(client, "message.ts", source);
      expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
    });
  }

  test("accepts ordinary property names without treating them as server value references", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", `const state = {
  process: "控制台模块已就绪",
  Buffer: "本地文本",
  Bun() { return this.process; },
  get require() { return this.Buffer; },
};
const { process: label } = state;
export const message = state.Bun() === label && state.require === state.Buffer ? label : "unexpected";`);
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe("控制台模块已就绪");
  });

  for (const source of [
    'import { type Stats, readFile } from "node:fs";',
    'export { type Stats, readFile } from "node:fs";',
  ]) {
    test(`still rejects the server value graph in a mixed declaration: ${source}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "message.ts", source);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/imports must be relative[^\n]*node:fs/i);
    });
  }

  test("only the exact instruction virtual module exposes the unchanged server default", async () => {
    const { buildConsoleBundle } = await bundler();
    const { BUILTIN_AGENT_INSTRUCTIONS } = await import("../../src/domain.ts");
    const { root, client } = await fixture();
    await put(client, "message.ts", 'export { BUILTIN_AGENT_INSTRUCTIONS as message } from "voxloom:agent-instructions";');
    const bundle = await buildConsoleBundle(root);
    expect(execute(bundle.js).element.textContent).toBe(BUILTIN_AGENT_INSTRUCTIONS);
    expect(bundle.js).not.toMatch(/node:|zod|Zod|agentCreateSchema/);
    expect(await Bun.file(join(projectRoot, "src/agent-instructions.ts")).exists()).toBe(true);
    const pure = await import("../../src/agent-instructions.ts");
    expect(pure.BUILTIN_AGENT_INSTRUCTIONS).toBe(BUILTIN_AGENT_INSTRUCTIONS);
    // Frozen pre-extraction bytes from domain.ts, not a second mutable copy.
    expect(new Bun.CryptoHasher("sha256").update(pure.BUILTIN_AGENT_INSTRUCTIONS).digest("hex")).toBe("24a36eb9393b0d5dca0cf0cf4c73cba3765b1701789f5fca3f672c4febde9648");
  });

  for (const specifier of ["voxloom:agent-instructions/other", "voxloom:agent-instructions?raw", "voxloom:domain", "node:fs", "bun:sqlite", "fs", "zod", "@scope/package", "https://example.com/code.js", "//example.com/code.js"]) {
    test(`rejects runtime import ${specifier}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "entry.ts", `import "${specifier}";`);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/relative|forbidden|client/i);
    });
  }

  test("rejects an unused forbidden value import before tree shaking", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "entry.ts", `import { readFile } from "node:fs"; ${entry}`);
    await expect(buildConsoleBundle(root)).rejects.toThrow(/relative|forbidden|client/i);
  });

  for (const path of ["../server.ts", "../../server.ts"]) {
    test(`rejects an outside-root server module ${path}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, path, 'export const secret = "must not bundle";');
      await put(client, "entry.ts", `import "${path}";`);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/outside|client root/i);
    });
  }

  test("rejects absolute imports even inside the root", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "entry.ts", `import ${JSON.stringify(join(client, "message.ts"))};`);
    await expect(buildConsoleBundle(root)).rejects.toThrow(/relative/i);
  });

  test("rejects file symlinks escaping the client root", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(root, "outside.ts", 'export const message = "outside";');
    await symlink(join(root, "outside.ts"), join(client, "linked.ts"));
    await put(client, "message.ts", 'export { message } from "./linked.ts";');
    await expect(buildConsoleBundle(root)).rejects.toThrow(/outside|client root/i);
  });

  test("rejects directory symlinks escaping the client root", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(root, "outside/message.ts", 'export const message = "outside";');
    await symlink(join(root, "outside"), join(client, "linked"));
    await put(client, "message.ts", 'export { message } from "./linked/message.ts";');
    await expect(buildConsoleBundle(root)).rejects.toThrow(/outside|client root/i);
  });

  test("rejects a symlinked entry outside the client root", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(root, "outside.ts", entry);
    await rm(join(client, "entry.ts"));
    await symlink(join(root, "outside.ts"), join(client, "entry.ts"));
    await expect(buildConsoleBundle(root)).rejects.toThrow(/outside|client root/i);
  });

  test("rejects non-JS/TS graph assets", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "entry.ts", 'import data from "./data.json"; console.log(data);');
    await put(client, "data.json", "{}");
    await expect(buildConsoleBundle(root)).rejects.toThrow(/TS|JS|extension/i);
  });

  for (const source of [
    'import("./message.ts");',
    'const path = "./message.ts"; import(path);',
    'const name = "message"; import(`./${name}.ts`);',
    'if (false) { import /* gap */ ("./message.ts"); }',
    'const value = `nested ${import("./message.ts")}`;',
  ]) {
    test(`rejects dynamic imports: ${source}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "entry.ts", source);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/dynamic import/i);
    });
  }

  for (const source of [
    'require("node:fs");',
    'Bun.file("secret");',
    'console.log(process.env);',
    'import fs = require("node:fs");',
    'Buffer.from("secret");',
    'console.log(Buffer);',
    'console.log(process);',
    'const value = { process };',
    'const value = { process: process };',
    'const value = { [process.argv[0]]: "value" };',
    'const value = { process() { return Buffer.from("secret"); } };',
    'console.log(globalThis.process);',
    'console.log(globalThis.Buffer);',
  ]) {
    test(`rejects server runtime access: ${source}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "message.ts", source);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/server|forbidden|relative/i);
    });
  }

  test("does not confuse text containing import syntax with a dynamic import", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", '/* import("node:fs") */ export const message = \'文字 import("x")\';');
    expect(execute((await buildConsoleBundle(root)).js).element.textContent).toBe('文字 import("x")');
  });

  for (const css of [
    '@import "https://example.com/style.css";',
    '@import "./local.css";',
    'body { background: url(https://example.com/image.png); }',
    'body { background: URL("//example.com/image.png"); }',
    '@font-face { src: url("https://example.com/font.woff2"); }',
    'body { background: image-set("https://example.com/image.png" 1x); }',
    '@im\\70ort "https://example.com/style.css";',
  ]) {
    test(`rejects CSS asset loading: ${css}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "styles/components.css", css);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/CSS|asset|remote/i);
    });
  }

  for (const [name, invalid] of [
    ["remote script", html.replace("/assets/console.js", "https://example.com/app.js")],
    ["remote stylesheet", html.replace("/assets/console.css", "//example.com/app.css")],
    ["remote font", html.replace("</head>", '<link rel="preconnect" href="https://fonts.example.com"></head>')],
    ["inline script", html.replace("</script>", "console.log(1)</script>")],
    ["inline style element", html.replace("</head>", "<style>body{color:red}</style></head>")],
    ["inline style attribute", html.replace('<main id=', '<main style="color:red" id=')],
    ["inline event", html.replace('<main id=', '<main onclick="alert(1)" id=')],
    ["uppercase inline event", html.replace('<main id=', '<main ONCLICK="alert(1)" id=')],
    ["duplicate script", html.replace("</head>", '<script src="/assets/console.js" defer></script></head>')],
    ["missing defer", html.replace(" defer", "")],
    ["unexpected sample entry", html.replace("/assets/console.js", "/fixtures/sample-entry.js")],
    ["remote image", html.replace("</main>", '<img src="https://example.com/a.png"></main>')],
  ]) {
    test(`rejects HTML ${name}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, "index.html", invalid!);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/HTML|asset|entry|inline|defer|sample/i);
    });
  }

  for (const [file, content] of [
    ["index.html", html.replace("本地开发骨架", "voxloom.design.accounts")],
    ["styles/tokens.css", '/* voxloom.design.theme */ :root { color: red; }'],
    ["message.ts", 'export const message = "voxloom.design.account";'],
    ["message.ts", 'export const message = "fixture-sample-entry";'],
  ]) {
    test(`rejects demo markers in ${file}: ${content}`, async () => {
      const { buildConsoleBundle } = await bundler();
      const { root, client } = await fixture();
      await put(client, file!, content!);
      await expect(buildConsoleBundle(root)).rejects.toThrow(/demo|marker|sample/i);
    });
  }

  test("reports syntax errors rather than returning a partial bundle", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await put(client, "message.ts", "export const message = ;");
    await expect(buildConsoleBundle(root)).rejects.toThrow(/build.*failed[\s\S]*(message\.ts|unexpected|expected)/i);
  });

  test("reports missing modules rather than returning a partial bundle", async () => {
    const { buildConsoleBundle } = await bundler();
    const { root, client } = await fixture();
    await rm(join(client, "message.ts"));
    await expect(buildConsoleBundle(root)).rejects.toThrow(/message\.ts|not found|ENOENT/i);
  });

  test("real client keeps a minimal static bootstrap and the approved palette", async () => {
    const { buildConsoleBundle } = await bundler();
    const bundle = await buildConsoleBundle(projectRoot);
    // The real app now has its own event-capable fake DOM integration tests in
    // app.test.ts. Keep the minimal execute() harness for graph fixtures only.
    expect(bundle.html).toContain('<main id="console-root"');
    expect(bundle.html).toMatch(/name="viewport" content="width=device-width, initial-scale=1"/);
    expect(bundle.html).toMatch(/<script src="\/assets\/console\.js" defer><\/script>/);
    expect(bundle.html).toContain('aria-busy="true"');
    expect(bundle.html).not.toMatch(/<form|<button|<nav/i);
    for (const color of ["#f3f6f8", "#fff", "#223140", "#536779", "#d9e2e8", "#166f75"]) {
      expect(bundle.css).toContain(color);
    }
  });

  test("checked-in generated module equals serializer output and imports without source reads", async () => {
    const { buildConsoleBundle, serializeConsoleBundle } = await bundler();
    const bundle = await buildConsoleBundle(projectRoot);
    const generated = await readFile(join(projectRoot, "src/admin/console/generated.ts"), "utf8");
    expect(generated).toBe(serializeConsoleBundle(bundle));
    // Import the string-only module in memory, with no filesystem module base.
    const values = await exportsFrom(generated);
    expect(values.CONSOLE_HTML).toBe(bundle.html);
    expect(values.CONSOLE_CSS).toBe(bundle.css);
    expect(values.CONSOLE_JS).toBe(bundle.js);
  });
});
