// `voxloom mcp serve`: the stdio MCP bridge used by hosts (for example Aerie TUI) that should
// inherit the person's existing `voxloom login` instead of asking for another token.
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readLastOrigin } from "../my/session.ts";
import { parseOptions } from "../../cli-support.ts";
import { canonicalBridgeServer, runStdioBridge } from "./stdio.ts";
import { resolveMcpSession } from "./session.ts";

export interface McpServeContext {
  paths: VoxLoomPaths;
  stdin?: AsyncIterable<Uint8Array>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Test/integration seam; production uses the platform fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Serves MCP over stdio until the host closes stdin. Everything after a successful start is JSON-RPC on
 * stdout; diagnostics go to stderr so a host parser is never corrupted. The saved login profile supplies
 * the credential; `VOXLOOM_MCP_TOKEN` is the explicit override for hosts that already hold one.
 */
export async function runMcpServe(args: readonly string[], context: McpServeContext): Promise<{ code: number; stdout: string; stderr: string }> {
  const options = parseOptions(args, ["--server"]);
  const requested = options.values.get("--server");
  const server = canonicalBridgeServer(requested ?? readLastOrigin(context.paths) ?? "");
  const session = resolveMcpSession(context.paths, server, context.environment ?? process.env);
  if (session === null) {
    throw new Error(`尚未登录 ${server}，请先运行 voxloom login --server ${server}`);
  }
  await runStdioBridge({
    server,
    token: session.token,
    input: context.stdin ?? process.stdin,
    output: context.stdout ?? (line => { process.stdout.write(line); }),
    ...(context.fetchImpl === undefined ? {} : { fetchImpl: context.fetchImpl }),
  });
  // stdout is the protocol stream and is written directly; the CLI result carries no extra payload.
  return { code: 0, stdout: "", stderr: "" };
}
