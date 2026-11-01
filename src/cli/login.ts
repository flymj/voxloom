// `voxloom login`: one command for the complete personal profile. It keeps the existing `my` login
// (cookie session, human-readable output) and additionally obtains the MCP credential so the CLI and
// VS Code-style/stdio hosts can reuse the login without asking for another token.
import type { CliResult } from "../cli-support.ts";
import { MyClient } from "./my/client.ts";
import { runMy, type MyContext } from "./my/commands.ts";
import { resolveSession } from "./my/session.ts";
import { establishMcpSession } from "./mcp-bridge/login.ts";

export interface LoginContext extends MyContext {}

export async function runLogin(args: readonly string[], context: LoginContext): Promise<CliResult> {
  const result = await runMy(["login", ...args], context);
  if (result.code !== 0) return result;
  const server = args.includes("--server")
    ? args[args.indexOf("--server") + 1] ?? ""
    : args.find(token => token.startsWith("--server="))?.slice("--server=".length) ?? "";
  try {
    const session = resolveSession(context.paths, server === "" ? undefined : server);
    await establishMcpSession(new MyClient(session, context.fetch), context.paths, session.origin);
    return result;
  } catch (error) {
    // The login itself succeeded; say exactly what is missing and how to retry instead of hiding it.
    const message = error instanceof Error ? error.message : "未能取得 MCP 管理凭据";
    return { ...result, stderr: `${result.stderr}${result.stderr.endsWith("\n") || result.stderr === "" ? "" : "\n"}${message}` };
  }
}
