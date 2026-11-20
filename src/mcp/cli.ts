import { readFileSync } from "node:fs";

import { singleConfirmation } from "../agent-workspace-cli.ts";
import { optionName, parseOptions, required, success, type CliResult, type ParsedOptions } from "../cli-support.ts";
import { readMaskedSecret } from "../cli/prompt.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { redact, type CredentialStore } from "../secrets/credential-store.ts";
import { McpError } from "./client.ts";
import {
  addMcpServer,
  authenticateMcpHeadless,
  beginMcpBrowserAuth,
  listMcpServers,
  refreshMcpCredential,
  removeMcpServer,
  setMcpCredential,
  testMcpServer,
  type McpListedServer,
  type McpServiceOptions,
  type McpTestResult,
} from "./servers.ts";

export const MCP_WRITE_ACK = "write";

/** Options that would put a secret on argv; refused outright (the value is never echoed). */
const ARGV_SECRET_OPTIONS = new Set(["--bearer", "--code", "--token", "--access-token", "--refresh-token", "--secret", "--password"]);

export interface McpCliDeps extends McpServiceOptions {
  /** Whole stdin as text (default: Bun stdin; a masked prompt is used first on a TTY). */
  readStdin?: (() => Promise<string>) | undefined;
  /** Prompts / URLs for the operator (default: stderr). */
  notify?: ((text: string) => void) | undefined;
}

const ADD_VALUE_OPTIONS = [
  "--id", "--label", "--url", "--auth", "--bearer-file", "--oauth-resource", "--oauth-authorization-server", "--oauth-client-id",
  "--headless-endpoint", "--headless-tool", "--headless-code-arg", "--timeout-ms", "--profile", "--ack",
] as const;
const REPEATABLE_ADD_OPTIONS = ["--oauth-scope", "--header", "--confirm", "--allow", "--deny"] as const;

/** Pull repeatable `--name value` options out of `args` (parseOptions rejects duplicates). */
function takeRepeated(args: readonly string[], names: readonly string[]): { rest: string[]; values: Map<string, string[]> } {
  const wanted = new Set(names);
  const values = new Map<string, string[]>();
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const name = optionName(token);
    if (!token.startsWith("--") || !wanted.has(name)) {
      rest.push(token);
      continue;
    }
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    const value = inline ?? args[++index];
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${name} requires a value`);
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return { rest, values };
}

function rejectArgvSecrets(args: readonly string[]): void {
  for (const token of args) {
    const name = optionName(token);
    if (ARGV_SECRET_OPTIONS.has(name)) {
      throw new Error(`${name} is not accepted: secrets must not be passed on the command line; use --bearer-stdin, --bearer-file, --code-stdin or --code-file`);
    }
  }
}

async function defaultReadStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

async function readSecretInput(deps: McpCliDeps, prompt: string): Promise<string> {
  let text: string;
  if (deps.readStdin !== undefined) text = await deps.readStdin();
  else text = (await readMaskedSecret(prompt)) ?? (await defaultReadStdin());
  const value = text.trim();
  if (value === "") throw new Error("no secret was provided on stdin");
  return value;
}

function readSecretFile(path: string): string {
  const value = readFileSync(path, "utf8").trim();
  if (value === "") throw new Error("the secret file is empty");
  return value;
}

function parseHeaders(entries: readonly string[] | undefined): Record<string, string> | undefined {
  if (entries === undefined) return undefined;
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const split = entry.indexOf("=");
    if (split < 1) throw new Error("--header must be NAME=VALUE");
    const name = entry.slice(0, split).trim();
    if (name.toLowerCase() in Object.fromEntries(Object.keys(headers).map((key) => [key.toLowerCase(), true]))) {
      throw new Error(`duplicate header ${name}`);
    }
    headers[name] = entry.slice(split + 1).trim();
  }
  return headers;
}

function parseTimeout(options: ParsedOptions): number | undefined {
  const raw = options.values.get("--timeout-ms");
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw)) throw new Error("--timeout-ms must be an integer");
  return Number(raw);
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}

function renderList(servers: McpListedServer[]): string {
  if (servers.length === 0) return "No MCP servers configured.";
  const profiles = servers.some((server) => server.profile !== undefined);
  return table([
    ["ID", "LABEL", "URL", "AUTH", "MODE", "CREDENTIAL", ...(profiles ? ["PROFILE"] : [])],
    ...servers.map((server) => [
      server.serverId,
      server.label,
      server.transport === "stdio" ? `stdio:${server.command}` : server.url,
      server.auth.kind,
      server.readOnly ? "read-only" : "write-allowed",
      server.auth.kind === "none" ? "-" : server.credentialConfigured ? "configured" : "missing",
      ...(profiles ? [server.profile ?? "-"] : []),
    ]),
  ]);
}

function renderTest(result: Extract<McpTestResult, { ok: true }>): string {
  const head = result.serverInfo === null
    ? "Connected."
    : `Connected to ${result.serverInfo.name || "MCP server"}${result.serverInfo.version === "" ? "" : ` ${result.serverInfo.version}`}.`;
  if (result.tools.length === 0) return `${head}\nThe server lists no tools.`;
  return `${head}\n${table([
    ["TOOL", "TIER"],
    ...result.tools.map((tool) => [
      tool.name,
      !tool.allowed ? "denied" : tool.confirm ? "write (confirm)" : "read-only",
    ]),
  ])}`;
}

function writePreview(serverId: string): string {
  return `MCP server ${serverId} would be configured as write-capable (readOnly=false): Agent runs may call tools that change state on the remote service, such as placing orders. Read-only is the default.`;
}

async function addCommand(
  paths: VoxLoomPaths,
  store: CredentialStore,
  args: readonly string[],
  json: boolean,
  deps: McpCliDeps,
  secrets: string[],
): Promise<CliResult> {
  const repeated = takeRepeated(args, REPEATABLE_ADD_OPTIONS);
  const options = parseOptions(repeated.rest, ADD_VALUE_OPTIONS, ["--bearer-stdin", "--allow-write"]);
  const serverId = required(options, "--id");
  const label = required(options, "--label");
  const url = required(options, "--url");
  const bearerFile = options.values.get("--bearer-file");
  const bearerStdin = options.flags.has("--bearer-stdin");
  if (bearerStdin && bearerFile !== undefined) throw new Error("use only one of --bearer-stdin and --bearer-file");
  const hasBearer = bearerStdin || bearerFile !== undefined;
  const oauthOptions = ["--oauth-resource", "--oauth-authorization-server", "--oauth-client-id", "--headless-endpoint", "--headless-tool", "--headless-code-arg"]
    .filter((name) => options.values.has(name));
  const scopes = repeated.values.get("--oauth-scope");
  const profile = options.values.get("--profile");
  if (profile !== undefined && profile !== "knowloom") throw new Error("--profile must be knowloom");
  const kind = options.values.get("--auth") ?? (hasBearer || profile !== undefined ? "bearer" : "none");
  if (kind !== "none" && kind !== "bearer" && kind !== "oauth") throw new Error("--auth must be none, bearer or oauth");
  if (hasBearer && kind !== "bearer") throw new Error("--bearer-stdin / --bearer-file only apply to --auth bearer");
  if (kind !== "oauth" && (oauthOptions.length > 0 || scopes !== undefined)) {
    throw new Error(`${oauthOptions[0] ?? "--oauth-scope"} only applies to --auth oauth`);
  }
  if (kind === "oauth" && options.values.has("--headless-endpoint") === false
    && (options.values.has("--headless-tool") || options.values.has("--headless-code-arg"))) {
    throw new Error("--headless-tool / --headless-code-arg need --headless-endpoint");
  }

  // Confirmation gate first: nothing is read or written without --ack write.
  const allowWrite = options.flags.has("--allow-write");
  if (profile !== undefined && allowWrite) throw new Error("--profile knowloom servers are read-only; --allow-write does not apply");
  const ack = options.values.get("--ack");
  if (ack !== undefined && ack !== MCP_WRITE_ACK) {
    throw new Error(`--ack ${ack} does not match a confirm-tier change in this request; acknowledge each key explicitly (no blanket ack)`);
  }
  if (ack !== undefined && !allowWrite) throw new Error(`--ack ${MCP_WRITE_ACK} only applies together with --allow-write`);
  if (allowWrite && ack === undefined) return singleConfirmation(MCP_WRITE_ACK, writePreview(serverId), "same command", json);

  const bearerToken = bearerStdin
    ? await readSecretInput(deps, "MCP bearer token: ")
    : bearerFile !== undefined ? readSecretFile(bearerFile) : undefined;
  if (bearerToken !== undefined) secrets.push(bearerToken);

  const auth = kind === "oauth"
    ? {
      kind: "oauth" as const,
      ...(options.values.has("--oauth-resource") ? { resource: options.values.get("--oauth-resource")! } : {}),
      ...(options.values.has("--oauth-authorization-server") ? { authorizationServer: options.values.get("--oauth-authorization-server")! } : {}),
      ...(options.values.has("--oauth-client-id") ? { clientId: options.values.get("--oauth-client-id")! } : {}),
      ...(scopes === undefined ? {} : { scopes }),
      ...(options.values.has("--headless-endpoint")
        ? {
          headless: {
            endpoint: options.values.get("--headless-endpoint")!,
            tool: options.values.get("--headless-tool") ?? "authenticate",
            codeArgument: options.values.get("--headless-code-arg") ?? "code",
          },
        }
        : {}),
    }
    : { kind: kind as "none" | "bearer" };
  const allow = repeated.values.get("--allow");
  const deny = repeated.values.get("--deny");
  const confirm = repeated.values.get("--confirm");
  const tools = allow === undefined && deny === undefined && confirm === undefined
    ? undefined
    : { ...(allow === undefined ? {} : { allow }), ...(deny === undefined ? {} : { deny }), ...(confirm === undefined ? {} : { confirm }) };
  const headers = parseHeaders(repeated.values.get("--header"));
  const timeoutMs = parseTimeout(options);
  const added = addMcpServer(paths, store, {
    serverId,
    label,
    url,
    auth,
    ...(headers === undefined ? {} : { headers }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    readOnly: !allowWrite,
    ...(profile === undefined ? {} : { profile }),
    ...(tools === undefined ? {} : { tools }),
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  return success(added, json);
}

async function authCommand(
  paths: VoxLoomPaths,
  store: CredentialStore,
  args: readonly string[],
  json: boolean,
  deps: McpCliDeps,
  secrets: string[],
): Promise<CliResult> {
  const options = parseOptions(
    args,
    ["--id", "--bearer-file", "--code-file"],
    ["--bearer-stdin", "--code-stdin", "--refresh", "--browser"],
  );
  const serverId = required(options, "--id");
  const modes = [
    options.flags.has("--bearer-stdin") ? "bearer-stdin" : null,
    options.values.has("--bearer-file") ? "bearer-file" : null,
    options.flags.has("--code-stdin") ? "code-stdin" : null,
    options.values.has("--code-file") ? "code-file" : null,
    options.flags.has("--refresh") ? "refresh" : null,
    options.flags.has("--browser") ? "browser" : null,
  ].filter((mode): mode is string => mode !== null);
  if (modes.length !== 1) {
    throw new Error("mcp auth requires exactly one of --bearer-stdin, --bearer-file, --code-stdin, --code-file, --refresh or --browser");
  }
  const mode = modes[0]!;
  const notify = deps.notify ?? ((text: string) => void process.stderr.write(text));
  if (mode === "bearer-stdin" || mode === "bearer-file") {
    const token = mode === "bearer-stdin" ? await readSecretInput(deps, "MCP bearer token: ") : readSecretFile(options.values.get("--bearer-file")!);
    secrets.push(token);
    return success(setMcpCredential(paths, store, serverId, { kind: "bearer", accessToken: token }), json);
  }
  if (mode === "code-stdin" || mode === "code-file") {
    const code = mode === "code-stdin" ? await readSecretInput(deps, "One-time code: ") : readSecretFile(options.values.get("--code-file")!);
    secrets.push(code);
    return success(await authenticateMcpHeadless(paths, store, serverId, code, deps), json);
  }
  if (mode === "refresh") return success(await refreshMcpCredential(paths, store, serverId, deps), json);
  const flow = await beginMcpBrowserAuth(paths, store, serverId, deps);
  notify(`Open this URL in a browser, sign in, then paste the returned code (or the full redirect URL) on stdin:\n${flow.url}\n`);
  const pasted = await readSecretInput(deps, "Authorization code: ");
  secrets.push(pasted);
  return success(await flow.finish(pasted), json);
}

/** `voxloom mcp list|add|remove|auth|test` (`add --profile knowloom` registers a KnowLoom knowledge source). Secrets only via stdin/file; output is redacted. */
export async function mcpCommand(
  paths: VoxLoomPaths,
  store: CredentialStore,
  args: readonly string[],
  json: boolean,
  deps: McpCliDeps = {},
): Promise<CliResult> {
  const secrets: string[] = [];
  try {
    rejectArgvSecrets(args);
    const action = args[0] ?? "";
    const rest = args.slice(1);
    if (action === "list") {
      parseOptions(rest, []);
      const servers = listMcpServers(paths, store);
      return success(json ? servers : renderList(servers), json);
    }
    if (action === "add") return await addCommand(paths, store, rest, json, deps, secrets);
    if (action === "remove") {
      const options = parseOptions(rest, ["--id"]);
      const serverId = required(options, "--id");
      removeMcpServer(paths, store, serverId);
      return success({ removed: serverId }, json);
    }
    if (action === "auth") return await authCommand(paths, store, rest, json, deps, secrets);
    if (action === "test") {
      const options = parseOptions(rest, ["--id"]);
      const result = await testMcpServer(paths, store, required(options, "--id"), deps);
      if (result.ok) return success(json ? result : renderTest(result), json);
      if (json) return { ...success(result, true), code: 1 };
      const hint = result.resourceMetadataUrl === undefined ? "" : `\nResource metadata: ${result.resourceMetadataUrl}`;
      return { code: 1, stdout: "", stderr: `MCP test failed: ${result.reason}${result.detail === undefined ? "" : ` - ${result.detail}`}${hint}` };
    }
    throw new Error("unknown mcp command (expected list, add, remove, auth or test)");
  } catch (error) {
    const message = String(redact(error instanceof Error ? error.message : String(error), [...secrets, ...store.redactionSecrets()]));
    // Runtime failures of the remote exchange exit 1; usage and validation errors exit 2.
    if (error instanceof McpError) return { code: 1, stdout: "", stderr: message };
    throw new Error(message);
  }
}
