// Process wiring of `voxloom ask`: saved login, endpoint file, real streams and SIGINT.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { createAgentClient, type AgentBackend } from "../../sdk/agent-client/src/index.ts";
import { ASK_EXIT, AskError, runAsk, type AskIo } from "./ask.ts";
import { savedLogin } from "./local-login.ts";
import { readLastOrigin } from "./my/session.ts";
import { canonicalBridgeServer } from "./mcp-bridge/stdio.ts";

/**
 * Server: `--server`, else the running local endpoint, else the last login's origin. Credential: the saved MCP key for
 * that origin (for the local endpoint: the one bound to its canonical origin), else `$VOXLOOM_TOKEN`.
 */
export function resolveAskBackend(paths: VoxLoomPaths, env: Readonly<Record<string, string | undefined>>, server: string | undefined, fetchImpl?: typeof fetch): AgentBackend {
  let connectTo: string;
  let loginOrigins: string[];
  if (server !== undefined) {
    try { connectTo = canonicalBridgeServer(server); } catch (error) { throw new AskError(ASK_EXIT.usage, (error as Error).message); }
    loginOrigins = [connectTo];
  } else {
    const endpoint = readEndpointFile(paths.root);
    const last = readLastOrigin(paths);
    if (endpoint !== null) { connectTo = endpoint.origin; loginOrigins = [...new Set([endpoint.audience, endpoint.origin])]; }
    else if (last !== null) { connectTo = last; loginOrigins = [last]; }
    else throw new AskError(ASK_EXIT.notConnected, "No running VoxLoom and no saved login found. Start VoxLoom, or pass --server and log in: voxloom login --server URL --username USER");
  }
  let token: string | undefined;
  try {
    for (const origin of loginOrigins) { token = savedLogin(paths, origin)?.token; if (token !== undefined) break; }
  } catch (error) { throw new AskError(ASK_EXIT.notConnected, (error as Error).message); }
  token ??= env.VOXLOOM_TOKEN?.trim() || undefined;
  if (token === undefined) throw new AskError(ASK_EXIT.notConnected, `Not logged in for ${loginOrigins[0]}. Run: voxloom login --server ${loginOrigins[0]} --username USER (or set VOXLOOM_TOKEN)`);
  return createAgentClient({ origin: connectTo, token, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
}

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
    connect: async ({ server }) => resolveAskBackend(context.paths, process.env, server),
  };
  try {
    return await runAsk(context.json ? [...args, "--json"] : args, io);
  } finally {
    process.off("SIGINT", onSigint);
    process.stdin.pause();
  }
}
