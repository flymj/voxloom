// The server and credential every Agent API command (ask, agent-bundle) connects with.
import type { VoxLoomPaths } from "../config/paths.ts";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { createAgentClient, type AgentBackend } from "../../sdk/agent-client/src/index.ts";
import { ASK_EXIT, AskError } from "./ask.ts";
import { savedLogin } from "./local-login.ts";
import { readLastOrigin } from "./my/session.ts";
import { canonicalBridgeServer } from "./mcp-bridge/stdio.ts";

/**
 * Server: `--server`, else the running local endpoint, else the last login's origin. Credential: the saved MCP key for
 * that origin (for the local endpoint: the one bound to its canonical origin), else `$VOXLOOM_TOKEN`.
 */
export function resolveBackend(paths: VoxLoomPaths, env: Readonly<Record<string, string | undefined>>, server: string | undefined, fetchImpl?: typeof fetch): AgentBackend {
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
