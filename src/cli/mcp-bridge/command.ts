// Credential-only commands: never open Registry or start a local service.
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readLastOrigin } from "../my/session.ts";
import { parseOptions, success, type CliResult } from "../../cli-support.ts";
import { canonicalBridgeServer, runStdioBridge } from "./stdio.ts";
import { listMcpProfiles, resolveMcpSession } from "./session.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";

export interface McpServeContext {
  paths: VoxLoomPaths;
  stdin?: AsyncIterable<Uint8Array>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  environment?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function runMcpProfiles(args: readonly string[], context: { paths: VoxLoomPaths; json: boolean }): CliResult {
  const options = parseOptions(args, [], ["--json"]);
  const profiles = listMcpProfiles(context.paths);
  const json = context.json || options.flags.has("--json");
  return success(json ? { profiles } : profiles.map(p => `${p.origin}  ${p.accountId}${p.username === undefined ? "" : `  ${p.username}`}`).join("\n"), json);
}

export async function runMcpServe(args: readonly string[], context: McpServeContext): Promise<CliResult> {
  const options = parseOptions(args, ["--server", "--account"], ["--anonymous"]);
  const environment = context.environment ?? process.env;
  const anonymous = options.flags.has("--anonymous"), account = options.values.get("--account");
  if (anonymous && (account !== undefined || environment.VOXLOOM_MCP_TOKEN?.trim())) throw new Error("--anonymous cannot be combined with --account or VOXLOOM_MCP_TOKEN");
  const requested = options.values.get("--server");
  // Anonymous mode does not consult any saved profile, including the last-origin pointer.
  const server = canonicalBridgeServer(requested ?? (anonymous ? "" : readLastOrigin(context.paths)) ?? "");
  let pinnedAccount = account;
  const resolveToken = (): string | null => {
    if (anonymous) return null;
    const session = resolveMcpSession(context.paths, server, environment, pinnedAccount);
    if (session === null) throw new Error(`尚未登录或凭据已过期，请运行 voxloom login --server ${server} (relogin_required)`);
    // A running host must not silently change people on an origin, even without --account.
    pinnedAccount ??= session.accountId;
    return session.token;
  };
  resolveToken(); // Reject bad binding/flags before reading stdin or performing any fetch.
  const guestStore = CredentialStore.open(context.paths.credentialsFile);
  await runStdioBridge({
    server, anonymous, resolveToken,
    session: {
      read: () => guestStore.getMcpGuestSession(server),
      write: sessionId => { try { guestStore.putMcpGuestSession(server, sessionId); } catch { /* a failed receipt write must not print the capability */ } },
      readRecovery: () => guestStore.getMcpGuestRecovery(server),
      writeRecovery: recoveryCode => { try { guestStore.putMcpGuestRecovery(server, recoveryCode); } catch { /* a failed receipt write must not print the capability */ } },
      readReceipt: taskId => guestStore.getMcpGuestReceipt(server, taskId),
      writeReceipt: (taskId, receipt) => { try { guestStore.putMcpGuestReceipt(server, taskId, receipt); } catch { /* a failed receipt write must not print the capability */ } },
      clear: () => { try { guestStore.deleteMcpGuestSession(server); guestStore.deleteMcpGuestRecovery(server); guestStore.deleteMcpGuestReceipts(server); } catch { /* the retry still proceeds without a stored capability */ } },
    },
    input: context.stdin ?? process.stdin,
    output: context.stdout ?? (line => { process.stdout.write(line); }),
    ...(context.fetchImpl === undefined ? {} : { fetchImpl: context.fetchImpl }),
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  });
  return { code: 0, stdout: "", stderr: "" };
}
