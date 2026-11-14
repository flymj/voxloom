// `voxloom endpoint`: the running local server (endpoint.json) and the saved login that can call it.
import type { VoxLoomPaths } from "../config/paths.ts";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { parseOptions, type CliResult } from "../cli-support.ts";
import { canonicalBridgeServer } from "./mcp-bridge/stdio.ts";
import { savedLogin } from "./local-login.ts";

export const ENDPOINT_NOT_CONNECTED = 5;

export function runEndpoint(args: readonly string[], context: { paths: VoxLoomPaths; json: boolean }): CliResult {
  const options = parseOptions(args, ["--server"], ["--json", "--with-token"]);
  const json = context.json || options.flags.has("--json");
  const withToken = options.flags.has("--with-token");
  const fail = (reason: string): CliResult => ({ code: ENDPOINT_NOT_CONNECTED, stdout: "", stderr: reason });
  const endpoint = readEndpointFile(context.paths.root);
  if (endpoint === null) return fail(`No running VoxLoom found under ${context.paths.root} (start it, or use --data-dir).`);
  // Keys are bound to the server's canonical origin, which differs from the loopback address when a public origin is set.
  const server = options.values.get("--server");
  const candidates = server === undefined ? [...new Set([endpoint.audience, endpoint.origin])] : [canonicalBridgeServer(server)];
  let login: ReturnType<typeof savedLogin> = null;
  for (const origin of candidates) { login = savedLogin(context.paths, origin); if (login !== null) break; }
  if (withToken && login === null) return fail(`Not logged in for ${candidates[0]}; run: voxloom login --server ${candidates[0]} --username USER`);
  const view = {
    origin: endpoint.origin, audience: endpoint.audience, api: endpoint.api,
    account: login === null ? null : { accountId: login.accountId, username: login.username },
    ...(withToken && login !== null ? { token: login.token, ...(login.expiresAt === null ? {} : { tokenExpiresAt: login.expiresAt }) } : {}),
  };
  if (json) return { code: 0, stdout: JSON.stringify(view), stderr: "" };
  return {
    code: 0, stderr: "",
    stdout: [
      `endpoint: ${view.origin}  (Agent API v${view.api.agent.major} revision ${view.api.agent.revision}, pid ${endpoint.pid})`,
      view.account === null ? `login: none for ${candidates.join(" or ")}` : `login: ${view.account.username ?? view.account.accountId}`,
      ...(view.token === undefined ? [] : [`token: ${view.token}`]),
    ].join("\n"),
  };
}
