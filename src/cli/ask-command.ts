// Process wiring of `voxloom ask`: saved login, endpoint file, real streams and SIGINT.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { VoxLoomPaths } from "../config/paths.ts";
import { runAsk, type AskIo } from "./ask.ts";
import { resolveBackend } from "./backend.ts";

export { resolveBackend as resolveAskBackend };

export async function runAskCommand(args: readonly string[], context: { paths: VoxLoomPaths; json: boolean }): Promise<number> {
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);
  let lines: AsyncIterator<string> | null = null;
  const io: AskIo = {
    env: process.env,
    stdout: text => { process.stdout.write(text); },
    stderr: text => { process.stderr.write(text); },
    stdoutIsTTY: process.stdout.isTTY === true,
    stderrIsTTY: process.stderr.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
    readStdin: async () => await new Response(Bun.stdin.stream()).text(),
    readLine: async () => {
      lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
      const next = await lines.next();
      return next.done === true ? null : next.value;
    },
    readFile: path => readFileSync(path, "utf8"),
    interrupt: controller.signal,
    connect: async ({ server }) => resolveBackend(context.paths, process.env, server),
  };
  try {
    return await runAsk(context.json ? [...args, "--json"] : args, io);
  } finally {
    process.off("SIGINT", onSigint);
    process.stdin.pause();
  }
}
