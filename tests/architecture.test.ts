import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { architectureViolations, dependencyCycles, readDependencyGraph } from "../scripts/check-architecture.ts";
import { makeTempDir } from "./support/temp.ts";

test("production source has no runtime import cycles and the SDK does not depend on the implementation", () => {
  const graph = readDependencyGraph(resolve(import.meta.dir, ".."));
  expect(graph.has("src/main.ts")).toBe(true);
  expect(architectureViolations(graph)).toEqual([]);
}, 30_000);

test("dependency guard sees value re-exports, distinguishes type-only and lazy edges, and resolves Workbench aliases", () => {
  const root = makeTempDir("architecture-");
  const browser = "src/channels/workbench/client";
  for (const dir of [browser, "sdk"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ["tsconfig.json", "tsconfig.workbench-client.json", "tsconfig.workbench-ime.json"]) {
    const paths = name === "tsconfig.workbench-client.json" ? { "@/*": [`${browser}/*`] } : {};
    writeFileSync(join(root, name), JSON.stringify({ compilerOptions: { moduleResolution: "Bundler", baseUrl: ".", paths } }));
  }
  writeFileSync(join(root, browser, "a.ts"), 'export { value } from "@/b";');
  writeFileSync(join(root, browser, "b.ts"), 'export const value = 1; import "./a";');
  writeFileSync(join(root, "src", "c.ts"), 'import { type T } from "./d"; export type C = T;');
  writeFileSync(join(root, "src", "d.ts"), 'export type T = string; import("./c");');
  writeFileSync(join(root, "src", "e.ts"), 'export const e = require("./f");');
  writeFileSync(join(root, "src", "f.ts"), 'import("./e");');
  writeFileSync(join(root, "sdk", "index.ts"), 'export type { C } from "../src/c.ts";\nexport const f = require("../src/f.ts");');

  const graph = readDependencyGraph(root);
  expect(dependencyCycles(graph, ["static", "dynamic", "type"])).toEqual([
    ["src/c.ts", "src/d.ts"], [`${browser}/a.ts`, `${browser}/b.ts`], ["src/e.ts", "src/f.ts"],
  ]);
  expect(architectureViolations(graph)).toEqual([
    "sdk/index.ts:1 imports implementation src/c.ts (type)",
    "sdk/index.ts:2 imports implementation src/f.ts (static)",
    `Runtime import cycle:\n  ${browser}/a.ts:1 → ${browser}/b.ts (static)\n  ${browser}/b.ts:1 → ${browser}/a.ts (static)`,
    "Runtime import cycle:\n  src/e.ts:1 → src/f.ts (static)\n  src/f.ts:1 → src/e.ts (dynamic)",
  ]);
});
