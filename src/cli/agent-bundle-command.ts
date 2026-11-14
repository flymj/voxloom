// Process wiring of `voxloom agent-bundle`: saved login, endpoint file, real files and stdin.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { VoxLoomPaths } from "../config/paths.ts";
import { BUNDLE_EXIT, runAgentBundle, type BundleIo } from "./agent-bundle.ts";
import { AskError } from "./ask.ts";
import { resolveBackend } from "./backend.ts";

export async function runAgentBundleCommand(args: readonly string[], context: { paths: VoxLoomPaths; json: boolean }): Promise<number> {
  let lines: AsyncIterator<string> | null = null;
  const io: BundleIo = {
    stdout: text => { process.stdout.write(text); },
    stderr: text => { process.stderr.write(text); },
    stdinIsTTY: process.stdin.isTTY === true,
    readLine: async () => {
      lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
      const next = await lines.next();
      return next.done === true ? null : next.value;
    },
    readFile: path => new Uint8Array(readFileSync(path)),
    createFile: (path, bytes) => writeFileSync(path, bytes, { flag: "wx", mode: 0o600 }),
    exists: path => existsSync(path),
    connect: async ({ server }) => {
      try { return resolveBackend(context.paths, process.env, server); }
      catch (error) { throw error instanceof AskError ? error : new AskError(BUNDLE_EXIT.notConnected, (error as Error).message); }
    },
  };
  try {
    return await runAgentBundle(context.json ? [...args, "--json"] : args, io);
  } finally {
    process.stdin.pause();
  }
}
