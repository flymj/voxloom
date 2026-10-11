// CLI for Agent working directories (`agent workspace list|add|set|remove`) and the
// two confirmation helpers shared with `routine --workspace-write` and
// `config set --workspace-write-without-sandbox`.
import {
  AdminConfirmationRequiredError,
  type AdminService,
} from "./admin/admin-service.ts";
import {
  assertAcksMatch,
  CONFIRMATION_REQUIRED_EXIT_CODE,
  confirmationResult,
  dryRunResult,
  extractAcks,
  previewOf,
} from "./agent-config-cli.ts";
import { parseOptions, required, success, type CliResult } from "./cli-support.ts";
import { agentWorkspaceDirectoriesSchema, type AgentWorkspaceAccess, type AgentWorkspaceDirectory } from "./domain.ts";
import { normalizeConfiguredPath } from "./workspaces/agent-workspace-directories.ts";

export const WORKSPACE_WRITE_ACK = "workspaceWrite";
export const WORKSPACE_WITHOUT_SANDBOX_ACK = "workspace-write-without-sandbox";

function access(raw: string | undefined): AgentWorkspaceAccess | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "read_write" && raw !== "read_only") throw new Error("--access must be read_write or read_only");
  return raw;
}

function revision(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw new Error("--expected-revision must be a positive integer");
  }
  return Number(raw);
}

/** Parses the JSON array given to `agent add|update --workspace-dirs` (full replacement). */
export function parseWorkspaceDirsJson(raw: string): AgentWorkspaceDirectory[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("--workspace-dirs must be a JSON array of {kind?,path?,access?,isDefault?}");
  }
  if (!Array.isArray(value)) throw new Error("--workspace-dirs must be a JSON array of {kind?,path?,access?,isDefault?}");
  return agentWorkspaceDirectoriesSchema.parse(value);
}

export function parseBooleanOption(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "true" && raw !== "false") throw new Error(`${name} must be true or false`);
  return raw === "true";
}

/** Preview + exit 3 for a single-key confirmation outside the Agent change classifier. */
export function singleConfirmation(key: string, message: string, rerun: string, json: boolean): CliResult {
  if (json) {
    return {
      code: CONFIRMATION_REQUIRED_EXIT_CODE,
      stdout: JSON.stringify({ written: false, confirmationRequired: true, requiredAcks: [key], rerunWith: `--ack ${key}`, message }),
      stderr: "",
    };
  }
  return {
    code: CONFIRMATION_REQUIRED_EXIT_CODE,
    stdout: "",
    stderr: `Confirmation required. Nothing was written.\n${message}\nRe-run with: ${rerun} --ack ${key}`,
  };
}

function statusText(status: ReturnType<AdminService["agentWorkspaceStatus"]>): string {
  const lines = status.directories.map((directory) => {
    const accessText = directory.configuredAccess === directory.effectiveAccess
      ? directory.configuredAccess
      : `${directory.configuredAccess}→${directory.effectiveAccess}`;
    return [
      directory.label, directory.path, accessText,
      ...(directory.isDefault ? ["[默认]"] : []),
      ...(directory.exists ? [] : ["[未创建]"]),
    ].join("  ");
  });
  lines.push(`沙箱：${status.sandbox}；写入${status.writeAllowed ? "允许" : "按只读生效"}；${status.reason}`);
  return lines.join("\n");
}

export function agentWorkspaceCommand(admin: AdminService, args: readonly string[], json: boolean): CliResult {
  const action = args[0] ?? "";
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    const status = admin.agentWorkspaceStatus(required(options, "--agent"));
    return json ? success(status, true) : success(statusText(status), false);
  }
  if (action !== "add" && action !== "set" && action !== "remove") {
    throw new Error("unknown agent workspace command (list|add|set|remove)");
  }
  const { rest, acks } = extractAcks(args.slice(1));
  const options = parseOptions(
    rest,
    ["--agent", "--path", "--access", "--expected-revision"],
    action === "remove" ? [] : action === "set" ? ["--default", "--home", "--dry-run"] : ["--default", "--dry-run"],
  );
  const agentId = required(options, "--agent");
  const dryRun = options.flags.has("--dry-run");
  const level = access(options.values.get("--access"));
  const current = admin.agent(agentId).workspaceDirectories;
  const next: AgentWorkspaceDirectory[] = current.map((entry) => ({ ...entry }));
  const pathOption = options.values.get("--path");
  const targetPath = pathOption === undefined ? undefined : normalizeConfiguredPath(pathOption);
  if (action === "add") {
    if (targetPath === undefined) throw new Error("--path is required");
    if (next.some((entry) => entry.kind === "path" && entry.path === targetPath)) {
      throw new Error("directory is already configured; use agent workspace set to change it");
    }
    const isDefault = options.flags.has("--default");
    if (isDefault) for (const entry of next) entry.isDefault = false;
    next.push({ kind: "path", path: targetPath, access: level ?? "read_write", isDefault });
  } else {
    const home = options.flags.has("--home");
    if (action === "set" && home === (targetPath !== undefined)) throw new Error("agent workspace set requires exactly one of --path or --home");
    if (action === "remove" && targetPath === undefined) throw new Error("--path is required");
    const index = home ? next.findIndex((entry) => entry.kind === "home") : next.findIndex((entry) => entry.kind === "path" && entry.path === targetPath);
    if (index < 0) throw new Error("directory is not configured for this Agent");
    if (action === "remove") {
      if (next[index]!.kind === "home") throw new Error("the default working directory cannot be removed");
      next.splice(index, 1);
    } else {
      if (level !== undefined) next[index]!.access = level;
      if (options.flags.has("--default")) {
        for (const entry of next) entry.isDefault = false;
        next[index]!.isDefault = true;
      }
    }
  }
  const patch = { workspaceDirectories: next };
  const { items } = admin.classifyAgentPatch(agentId, patch);
  assertAcksMatch(items, acks);
  const preview = previewOf(items, acks);
  if (dryRun && !options.values.has("--expected-revision")) return dryRunResult(preview, json);
  const expectedRevision = revision(options.values.get("--expected-revision"));
  if (dryRun) return dryRunResult(preview, json);
  if (preview.missing.length > 0) return confirmationResult(action, preview, json);
  try {
    const result = admin.updateAgentConfirmed({ agentId, expectedRevision, patch, acknowledged: acks, actor: "cli" });
    return success(json
      ? { written: items.length > 0, agent: result.agent, items: result.items, workspaceStatus: admin.agentWorkspaceStatus(agentId) }
      : `${items.length > 0 ? "Updated" : "No change to"} Agent ${agentId} working directories (revision ${result.agent.revision}).\n${statusText(admin.agentWorkspaceStatus(agentId))}`, json);
  } catch (error) {
    if (error instanceof AdminConfirmationRequiredError) return confirmationResult(action, previewOf(error.items, acks), json);
    throw error;
  }
}
