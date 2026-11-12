import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Builds the Workbench React client (src/channels/workbench/client) into one
 * browser IIFE plus one Tailwind stylesheet, committed as
 * src/channels/workbench/client/generated.ts (same model as the IME and
 * Markdown bundles). Re-run `bun run workbench-client:build` after changing the
 * client, app.css or the pinned dependencies.
 */
const CLIENT_DIR = "src/channels/workbench/client";
const ALIAS_DIR = `${CLIENT_DIR}/omb`;
const TAILWIND_CLI = "node_modules/@tailwindcss/cli/dist/index.mjs";

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function resolveSourceFile(base: string): string {
  const candidates = [base, ...[".ts", ".tsx", ".json", ".js"].map((ext) => base + ext), join(base, "index.ts"), join(base, "index.tsx")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  throw new Error(`Workbench client import does not resolve to a file: ${base}`);
}

// Client sources may value-import only other client files and bare packages.
// Type-only imports of server modules are erased before resolution.
// The hook sees relative, `@/` and absolute specifiers only. Bun 1.3.14 mis-bundles packages that re-export from another module
// (shiki's `export { default } from "./shellscript.mjs"`, hast-util-to-html's `export { toHtml } from "./lib/index.js"`) when a plugin
// resolves their bare imports too: the namespace object is referenced but never defined, and the bundle throws at load. Bare
// specifiers therefore never pass through the hook; dynamic imports are refused by `refuseDynamicImports` instead.
function clientBoundary(clientRoot: string, aliasRoot: string): Bun.BunPlugin {
  return {
    name: "workbench-client-boundary",
    setup(build) {
      build.onResolve({ filter: /^(\.|@\/|\/)/ }, (args) => {
        if (!args.importer || !inside(clientRoot, args.importer)) return undefined;
        let base: string;
        if (args.path.startsWith("@/")) base = join(aliasRoot, args.path.slice(2));
        else base = resolve(dirname(args.importer), args.path);
        const file = resolveSourceFile(base);
        if (!inside(clientRoot, file)) {
          throw new Error(`Workbench client value import leaves the client directory: ${args.path} (in ${relative(clientRoot, args.importer)})`);
        }
        return { path: file };
      });
    },
  };
}

/** Client sources may not use `import()`: the bundle is one file and the CSP forbids loading code at run time. */
async function refuseDynamicImports(clientRoot: string): Promise<void> {
  for await (const entry of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: clientRoot, absolute: true })) {
    if (entry.endsWith("generated.ts")) continue;
    const loader = entry.endsWith(".tsx") ? "tsx" : "ts";
    const imports = new Bun.Transpiler({ loader }).scanImports(await readFile(entry, "utf8"));
    const dynamic = imports.find((item) => item.kind === "dynamic-import");
    if (dynamic) throw new Error(`Workbench client dynamic import is forbidden: ${dynamic.path} (in ${relative(clientRoot, entry)})`);
  }
}

function refuseJs(js: string, roots: string[]): void {
  if (roots.some((root) => js.includes(root)) || /sourceMappingURL/.test(js)) {
    throw new Error("Workbench client JS must not contain absolute source paths or source maps");
  }
  if (/\bnew Function\b|\beval\s*\(/.test(js)) {
    throw new Error("Workbench client JS must not use new Function or eval (the CSP forbids them)");
  }
}

function refuseCss(css: string, roots: string[]): void {
  if (roots.some((root) => css.includes(root)) || /sourceMappingURL/.test(css)) {
    throw new Error("Workbench client CSS must not contain absolute source paths or source maps");
  }
  if (/@import\b|@font-face\b/i.test(css)) {
    throw new Error("Workbench client CSS must not use @import or @font-face (fonts are served by the font pipeline)");
  }
  if (/url\(\s*["']?(?:https?:)?\/\//i.test(css)) {
    throw new Error("Workbench client CSS must not load remote resources");
  }
}

async function buildJs(projectRoot: string, clientRoot: string): Promise<string> {
  await refuseDynamicImports(clientRoot);
  const config = {
    entrypoints: [join(clientRoot, "main.tsx")],
    target: "browser",
    format: "iife",
    splitting: false,
    sourcemap: "none",
    minify: true,
    write: false,
    throw: false,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [clientBoundary(clientRoot, join(projectRoot, ALIAS_DIR))],
  } satisfies Bun.BuildConfig & { write: false };
  const result = await Bun.build(config);
  if (!result.success || result.outputs.length !== 1) {
    throw new Error(`Workbench client build failed: ${result.logs.map((log) => log.message).join("\n")}`);
  }
  return await result.outputs[0]!.text();
}

async function buildCss(projectRoot: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "voxloom-workbench-css-"));
  try {
    const output = join(directory, "app.css");
    const child = Bun.spawn(
      [process.execPath, join(projectRoot, TAILWIND_CLI), "-i", join(projectRoot, CLIENT_DIR, "app.css"), "-o", output, "--minify"],
      { cwd: projectRoot, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Workbench client CSS build failed (exit ${code}): ${stderr || stdout}`);
    return await readFile(output, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function buildWorkbenchClientBundle(projectRoot: string): Promise<string> {
  const canonicalRoot = realpathSync(projectRoot);
  const clientRoot = realpathSync(join(canonicalRoot, CLIENT_DIR));
  const roots = [...new Set([projectRoot, canonicalRoot, tmpdir()])];
  const js = await buildJs(canonicalRoot, clientRoot);
  const css = await buildCss(canonicalRoot);
  refuseJs(js, roots);
  refuseCss(css, roots);
  return "// Generated by scripts/build-workbench-client.ts; do not edit.\n"
    + `export const WORKBENCH_APP_JS = ${JSON.stringify(js)};\n`
    + `export const WORKBENCH_APP_CSS = ${JSON.stringify(css)};\n`;
}

function target(projectRoot: string): string {
  return join(projectRoot, CLIENT_DIR, "generated.ts");
}

export async function checkWorkbenchClientBundle(projectRoot: string): Promise<void> {
  const expected = Buffer.from(await buildWorkbenchClientBundle(projectRoot), "utf8");
  let actual: Buffer;
  try {
    actual = await readFile(target(projectRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`Workbench client bundle is missing. Run bun run workbench-client:build.`, { cause: error });
  }
  if (!actual.equals(expected)) {
    throw new Error("Workbench client bundle is stale. Run bun run workbench-client:build.");
  }
}

export async function writeWorkbenchClientBundle(projectRoot: string): Promise<void> {
  const source = await buildWorkbenchClientBundle(projectRoot);
  const path = target(projectRoot);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx");
  try {
    try {
      await file.writeFile(source, "utf8");
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  const projectRoot = resolve(import.meta.dir, "..");
  try {
    if (mode === "--check") await checkWorkbenchClientBundle(projectRoot);
    else if (mode === "--write") await writeWorkbenchClientBundle(projectRoot);
    else throw new Error("Usage: bun scripts/build-workbench-client.ts --check | --write");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
