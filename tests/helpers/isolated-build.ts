import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type FixtureBuildRule = {
  kind: "onLoad";
  filter: string;
  namespace?: string;
  result: { contents: string; loader: Bun.Loader; resolveDir?: string };
} | {
  kind: "onResolve";
  filter: string;
  namespace?: string;
  result: { path: string; namespace?: string };
};
export type FixtureBuildRequest = {
  config: Pick<Bun.BuildConfig, "entrypoints" | "target" | "format" | "compile" | "define">;
  plugins: Array<{ name: string; rules: FixtureBuildRule[] }>;
  output?: "text";
};
export type FixtureBuildResult = { success: boolean; logs: string[]; outputText?: string };

// The suite keeps its assertions and provenance. Only bundler resource ownership
// moves into a fresh instance of the same installed executable.
export async function buildFixture(request: FixtureBuildRequest): Promise<FixtureBuildResult> {
  const child = Bun.spawn([realpathSync(process.execPath), resolve(import.meta.dir, "../fixtures/isolated-build.ts")], {
    cwd: resolve(import.meta.dir, "../.."), env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdin: new Blob([JSON.stringify(request)]), stdout: "pipe", stderr: "pipe", timeout: 50000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Fixture builder exited ${code}: ${stderr}`);
  const result = JSON.parse(stdout) as FixtureBuildResult;
  if (typeof result.success !== "boolean" || !Array.isArray(result.logs)) throw new Error("Invalid fixture builder result");
  return result;
}
