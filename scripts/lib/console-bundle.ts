import { readFile, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { BUILTIN_AGENT_INSTRUCTIONS } from "../../src/agent-instructions.ts";

const INSTRUCTIONS_MODULE = "voxloom:agent-instructions";

export interface ConsoleBundle {
  html: string;
  css: string;
  js: string;
}

function rejectDemoMarkers(text: string): void {
  if (/voxloom\.design\.|\bfixture[-_/ ]sample\b|\bsample[-_/]entry\b/i.test(text)) {
    throw new Error("Console demo marker or fixture sample entry is forbidden");
  }
}

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function validateCss(css: string): void {
  // This local skeleton has no CSS asset graph, including local url() assets.
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\\|@(?:import|font-face)\b|\b(?:url|(?:-webkit-)?image-set)\s*\(|https?:/i.test(code)) {
    throw new Error("Console CSS asset loading, imports and remote resources are forbidden");
  }
}

function htmlAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const attribute = /\s+([a-z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/iy;
  let offset = 0;
  while (source.slice(offset).trim()) {
    attribute.lastIndex = offset;
    const match = attribute.exec(source);
    if (!match) throw new Error("Unsupported Console HTML attribute syntax");
    const name = match[1]!.toLowerCase();
    if (attributes.has(name)) throw new Error(`Duplicate Console HTML attribute: ${name}`);
    attributes.set(name, match[2] ?? match[3] ?? match[4] ?? "");
    offset = attribute.lastIndex;
  }
  return attributes;
}

function validateHtml(html: string): void {
  // A deliberately small static document contract, not an untrusted-HTML sanitizer.
  const code = html.replace(/<!--[\s\S]*?-->/g, "");
  const scripts = [...code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (scripts.length !== 1 || scripts[0]![1]!.trim()) {
    throw new Error("Console HTML requires one external script and no inline code");
  }
  const tags = new Set(["html", "head", "meta", "title", "link", "script", "body", "main", "section", "div", "h1", "h2", "p", "span"]);
  const globals = new Set(["id", "class", "lang", "role", "aria-busy", "aria-live", "aria-label"]);
  let scriptCount = 0;
  let stylesheetCount = 0;
  for (const token of code.matchAll(/<[^>]*>/g)) {
    if (/^<!doctype html>$/i.test(token[0])) continue;
    const tag = /^<(\/?)([a-z][\w-]*)([\s\S]*?)>$/i.exec(token[0]);
    if (!tag || !tags.has(tag[2]!.toLowerCase())) throw new Error("Unsupported Console HTML tag or asset");
    const name = tag[2]!.toLowerCase();
    if (tag[1]) {
      if (tag[3]!.trim()) throw new Error("Invalid Console HTML closing tag");
      continue;
    }
    const attributes = htmlAttributes(tag[3]!);
    if (name === "script") {
      scriptCount++;
      if (attributes.size !== 2 || attributes.get("src") !== "/assets/console.js" || attributes.get("defer") !== "") {
        throw new Error("Console HTML requires only the expected local script entry with defer");
      }
    } else if (name === "link") {
      stylesheetCount++;
      if (attributes.size !== 2 || attributes.get("rel") !== "stylesheet" || attributes.get("href") !== "/assets/console.css") {
        throw new Error("Console HTML requires only the expected local stylesheet asset");
      }
    } else {
      for (const attribute of attributes.keys()) {
        if (!globals.has(attribute) && !(name === "meta" && ["charset", "name", "content"].includes(attribute))) {
          throw new Error(`Console HTML inline or unsupported attribute: ${attribute}`);
        }
      }
    }
  }
  if (scriptCount !== 1 || stylesheetCount !== 1) {
    throw new Error("Console HTML requires exactly one local script and stylesheet entry");
  }
}

function typeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause?.isTypeOnly) return true;
  const bindings = clause?.namedBindings;
  return !clause?.name && !!bindings && ts.isNamedImports(bindings)
    && bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
}

function typeOnlyExport(node: ts.ExportDeclaration): boolean {
  return node.isTypeOnly || (!!node.exportClause && ts.isNamedExports(node.exportClause)
    && node.exportClause.elements.length > 0 && node.exportClause.elements.every((element) => element.isTypeOnly));
}

function runtimeImports(source: string, path: string): string[] {
  // Parsing a single file creates no TS program and never follows type-only imports.
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true,
    extname(path) === ".js" ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const imports: string[] = [];
  const serverNames = new Set(["Bun", "process", "Buffer", "require", "__dirname", "__filename"]);
  function visit(node: ts.Node): void {
    // TS classifies heritage expressions as type nodes, but class bases execute.
    const classBase = ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)
      && node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent);
    if ((ts.isTypeNode(node) && !classBase) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.isTypeOnly) return;
    if (ts.isImportDeclaration(node)) {
      if (typeOnlyImport(node)) return;
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node)) {
      if (typeOnlyExport(node)) return;
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (node.isTypeOnly) return;
      throw new Error("Console server-style import assignment is forbidden");
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      throw new Error("Console dynamic import is forbidden (including nonliteral imports)");
    }
    if (ts.isIdentifier(node) && serverNames.has(node.text)) {
      const parent = node.parent;
      // Property names are not value references. Still visit initializers, computed
      // keys, shorthand values and method bodies; globalThis.process is runtime access.
      const propertyName = (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)
        || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node;
      const bindingKey = ts.isBindingElement(parent) && parent.propertyName === node;
      const memberName = ts.isPropertyAccessExpression(parent) && parent.name === node
        && !(ts.isIdentifier(parent.expression) && parent.expression.text === "globalThis");
      if (!propertyName && !bindingKey && !memberName) {
        throw new Error(`Console server runtime identifier is forbidden: ${node.text}`);
      }
    }
    if (ts.isStringLiteralLike(node)) rejectDemoMarkers(node.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

export async function buildConsoleBundle(projectRoot: string): Promise<ConsoleBundle> {
  if (!isAbsolute(projectRoot)) throw new Error("Console projectRoot must be absolute");
  const canonicalProjectRoot = await realpath(projectRoot);
  const clientRoot = join(canonicalProjectRoot, "src/admin/console/client");
  // Do not redefine the allowed boundary by following a symlinked client directory.
  if (await realpath(clientRoot) !== clientRoot) throw new Error("Console client root must not redirect outside its source directory");
  const entryPath = join(clientRoot, "entry.ts");

  async function clientFile(path: string): Promise<string> {
    if (!inside(clientRoot, path)) throw new Error("Console import is outside the client root");
    const actual = await realpath(path);
    if (!inside(clientRoot, actual)) throw new Error("Console symlink is outside the client root");
    return actual;
  }

  async function resolveImport(specifier: string, importer: string): Promise<string> {
    rejectDemoMarkers(specifier);
    if (specifier === INSTRUCTIONS_MODULE) return INSTRUCTIONS_MODULE;
    if (!/^(?:\.\/|\.\.\/)/.test(specifier) || specifier.includes("\\")) {
      throw new Error(`Console imports must be relative client TS/JS files: ${specifier}`);
    }
    const path = await clientFile(resolve(dirname(importer), specifier));
    if (![".ts", ".js"].includes(extname(path)) || ![".ts", ".js"].includes(extname(specifier))) {
      throw new Error("Console graph permits only explicit .ts and .js file extensions");
    }
    return path;
  }

  async function readClient(path: string): Promise<string> {
    return readFile(await clientFile(path), "utf8");
  }

  const html = await readClient(join(clientRoot, "index.html"));
  const css = (await Promise.all(["tokens.css", "layout.css", "components.css", "ui.css", "channels.css", "tasks.css", "account.css", "knowledge.css", "resources.css", "responsive.css"].map(
    (name) => readClient(join(clientRoot, "styles", name)),
  ))).join("\n");
  rejectDemoMarkers(html);
  rejectDemoMarkers(css);
  validateHtml(html);
  validateCss(css);

  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    const config = {
      target: "browser",
      format: "iife",
      splitting: false,
      sourcemap: "none",
      minify: false,
      root: clientRoot,
      entrypoints: [entryPath],
      // No outdir keeps Bun's output in memory; its 1.3 types omit the write flag.
      write: false,
      throw: false,
      plugins: [{
        name: "console-client-only",
        setup(build) {
          build.onResolve({ filter: /.*/ }, async (args) => {
            if (args.kind === "dynamic-import") throw new Error("Console dynamic import is forbidden");
            if (args.path === INSTRUCTIONS_MODULE) return { path: INSTRUCTIONS_MODULE, namespace: "console-constant" };
            const path = !args.importer && args.path === entryPath
              ? await clientFile(entryPath)
              : await resolveImport(args.path, resolve(clientRoot, args.importer));
            // Bun's file-namespace comments are cwd-relative, not root-relative.
            // Stable virtual names avoid leaking temporary absolute source paths.
            return { path: relative(clientRoot, path), namespace: "console-client" };
          });
          build.onLoad({ filter: /.*/, namespace: "console-constant" }, (args) => {
            if (args.path !== INSTRUCTIONS_MODULE) throw new Error("Unknown Console constant");
            return { contents: `export const BUILTIN_AGENT_INSTRUCTIONS = ${JSON.stringify(BUILTIN_AGENT_INSTRUCTIONS)};`, loader: "js" };
          });
          build.onLoad({ filter: /.*/, namespace: "console-client" }, async (args) => {
            const path = await clientFile(resolve(clientRoot, args.path));
            if (![".ts", ".js"].includes(extname(path))) throw new Error("Console graph permits only TS/JS files");
            const contents = await readFile(path, "utf8");
            rejectDemoMarkers(contents);
            // Validate value imports before Bun can erase unused imports; never load type imports.
            for (const specifier of runtimeImports(contents, path)) await resolveImport(specifier, path);
            return { contents, loader: extname(path) === ".ts" ? "ts" : "js" };
          });
        },
      }],
    } satisfies Bun.BuildConfig & { write: false };
    result = await Bun.build(config);
  } catch (error) {
    throw new Error(`Console build failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const errors = result.logs.filter((log) => log.level === "error");
  if (!result.success || errors.length) {
    throw new Error(`Console build failed: ${result.logs.map((log) => log.message).join("\n")}`);
  }
  if (result.outputs.length !== 1 || !result.outputs[0]!.path.endsWith(".js")) {
    throw new Error("Console build failed: expected exactly one JavaScript output");
  }
  const js = await result.outputs[0]!.text();
  const bundle = { html, css, js };
  for (const output of Object.values(bundle)) {
    rejectDemoMarkers(output);
    if (output.includes(projectRoot) || output.includes(canonicalProjectRoot) || /sourceMappingURL/.test(output)) {
      throw new Error("Console output must not contain absolute source paths or source maps");
    }
  }
  return bundle;
}

export function serializeConsoleBundle(bundle: ConsoleBundle): string {
  return "// Generated; do not edit.\n"
    + `export const CONSOLE_HTML = ${JSON.stringify(bundle.html)};\n`
    + `export const CONSOLE_CSS = ${JSON.stringify(bundle.css)};\n`
    + `export const CONSOLE_JS = ${JSON.stringify(bundle.js)};\n`;
}
