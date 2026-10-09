// CLI side of the Agent configuration assistant: revision history, restore and
// the confirmation rule for `agent update`. Classification is the server-side
// classifyAgentChange; the CLI only renders it and collects explicit --ack keys.
import {
  AdminConfirmationRequiredError,
  type AdminService,
} from "./admin/admin-service.ts";
import { confirmationKeys, type AgentChangeItem } from "./admin/agent-change.ts";
import { parseOptions, success, type CliResult } from "./cli-support.ts";

/** Exit code when a change needs confirmation that was not given (nothing written). Errors stay 2. */
export const CONFIRMATION_REQUIRED_EXIT_CODE = 3;

/** Removes every `--ack KEY` / `--ack=KEY` (repeatable) from args and returns the keys. */
export function extractAcks(args: readonly string[]): { rest: string[]; acks: string[] } {
  const rest: string[] = [];
  const acks: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--ack" || token.startsWith("--ack=")) {
      const value = token === "--ack" ? args[++index] : token.slice("--ack=".length);
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--ack requires a value");
      acks.push(value);
    } else rest.push(token);
  }
  return { rest, acks };
}

/** Leading non-option arguments are positionals (`agent revisions <agentId>`); `--agent ID` is also accepted. */
function positionals(args: readonly string[], count: number): { values: string[]; rest: string[] } {
  const values: string[] = [];
  let index = 0;
  while (index < args.length && values.length < count && !args[index]!.startsWith("--")) values.push(args[index++]!);
  return { values, rest: args.slice(index) };
}

function revisionNumber(raw: string | undefined, name: string): number {
  if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a positive integer`);
  }
  return Number(raw);
}

function shortValue(value: unknown, field: string): string {
  const text = value === null || value === undefined ? (field === "limits" ? "unlimited" : "(none)") : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function shellKey(key: string): string {
  return /^[\w.+:~/@-]+$/.test(key) ? key : `'${key.replaceAll("'", "'\\''")}'`;
}

function describeItems(items: readonly AgentChangeItem[]): string[] {
  return items.map(item =>
    `  [${item.tier === "confirm" ? "confirm" : "direct "}] ${item.key} (${item.field}): ${shortValue(item.before, item.field)} -> ${shortValue(item.after, item.field)}`);
}

export interface ChangePreview {
  items: AgentChangeItem[];
  missing: string[];
  ackFlags: string;
}

export function previewOf(items: AgentChangeItem[], acknowledged: readonly string[]): ChangePreview {
  const missing = confirmationKeys(items).filter(key => !acknowledged.includes(key));
  return { items, missing, ackFlags: missing.map(key => `--ack ${shellKey(key)}`).join(" ") };
}

/** Stops typos and blanket acks: every --ack must name a confirm-tier item of this exact change. */
export function assertAcksMatch(items: readonly AgentChangeItem[], acknowledged: readonly string[]): void {
  const valid = new Set(confirmationKeys(items));
  const unknown = acknowledged.filter(key => !valid.has(key));
  if (unknown.length > 0) {
    throw new Error(`--ack ${unknown.join(", ")} does not match a confirm-tier change in this request; acknowledge each key explicitly (no blanket ack)`);
  }
}

export function confirmationResult(
  verb: string, preview: ChangePreview, json: boolean, extra: Record<string, unknown> = {},
): CliResult {
  const body = {
    written: false, confirmationRequired: true, items: preview.items,
    requiredAcks: preview.missing, rerunWith: preview.ackFlags, ...extra,
  };
  if (json) return { code: CONFIRMATION_REQUIRED_EXIT_CODE, stdout: JSON.stringify(body), stderr: "" };
  const text = [
    `Confirmation required: this ${verb} widens the Agent's capabilities. Nothing was written.`,
    ...describeItems(preview.items),
    `Re-run with: ${preview.ackFlags}`,
  ].join("\n");
  return { code: CONFIRMATION_REQUIRED_EXIT_CODE, stdout: "", stderr: text };
}

export function dryRunResult(preview: ChangePreview, json: boolean): CliResult {
  const body = {
    written: false, dryRun: true, items: preview.items,
    requiredAcks: preview.missing, rerunWith: preview.ackFlags,
  };
  if (json) return success(body, true);
  if (preview.items.length === 0) return success("Dry run: no change. Nothing was written.", false);
  return success([
    "Dry run: nothing was written.",
    ...describeItems(preview.items),
    preview.missing.length > 0 ? `Needs confirmation; apply with: ${preview.ackFlags}` : "No confirmation needed.",
  ].join("\n"), false);
}

export function agentRevisionCommand(admin: AdminService, action: string, args: readonly string[], json: boolean): CliResult {
  if (action === "revisions") {
    const { values, rest } = positionals(args, 1);
    const options = parseOptions(rest, ["--agent", "--limit"]);
    const agentId = values[0] ?? options.values.get("--agent")?.trim() ?? "";
    if (agentId === "") throw new Error("agent id is required (agent revisions <agentId>)");
    const limit = options.values.has("--limit") ? revisionNumber(options.values.get("--limit"), "--limit") : 50;
    if (limit > 200) throw new Error("--limit must be at most 200");
    const rows = admin.listAgentRevisions(agentId, limit);
    if (json) return success({ revisions: rows }, true);
    const sourceName: Record<string, string> = { cli: "CLI", console: "console", assistant: "assistant", restore: "restore", self: "agent-self", unknown: "unknown" };
    return success([
      "REVISION  TIME                      SOURCE      CHANGED KEYS",
      ...rows.map(row => `${String(row.revision).padEnd(9)} ${new Date(row.createdAt).toISOString().padEnd(25)} ${(sourceName[row.source] ?? row.source).padEnd(11)} ${row.changedKeys.join(", ") || "-"}`),
    ].join("\n"), false);
  }
  if (action === "revision") {
    const { values, rest } = positionals(args, 2);
    const options = parseOptions(rest, ["--agent", "--revision"]);
    const agentId = values.length === 2 ? values[0]! : options.values.get("--agent")?.trim() ?? values[0] ?? "";
    const rawRevision = values.length === 2 ? values[1] : options.values.get("--revision") ?? values[0];
    if (agentId === "") throw new Error("agent id is required (agent revision <agentId> <rev>)");
    return success(admin.agentView(admin.agentRevision(agentId, revisionNumber(rawRevision, "revision"))), json);
  }
  // restore
  const { rest: withoutAcks, acks } = extractAcks(args);
  const { values, rest } = positionals(withoutAcks, 2);
  const options = parseOptions(rest, ["--agent", "--revision", "--expected-revision"]);
  const agentId = values.length === 2 ? values[0]! : options.values.get("--agent")?.trim() ?? values[0] ?? "";
  const rawRevision = values.length === 2 ? values[1] : options.values.get("--revision") ?? values[0];
  if (agentId === "") throw new Error("agent id is required (agent restore <agentId> <rev>)");
  const revision = revisionNumber(rawRevision, "revision");
  const expectedRevision = options.values.has("--expected-revision")
    ? revisionNumber(options.values.get("--expected-revision"), "--expected-revision")
    : admin.agent(agentId).revision;
  try {
    const result = admin.restoreAgentRevision({ agentId, revision, expectedRevision, acknowledged: acks, actor: "cli" });
    if (json) return success({ written: result.items.length > 0, agent: admin.agentView(result.agent), items: result.items, skipped: result.skipped }, true);
    const lines = result.items.length === 0
      ? [`Agent ${agentId} already matches revision ${revision}; nothing written.`]
      : [`Restored revision ${revision} of ${agentId} as revision ${result.agent.revision}.`, ...describeItems(result.items)];
    if (result.skipped.length > 0) lines.push(`Skipped forbidden fields (not restored): ${result.skipped.join(", ")}`);
    return success(lines.join("\n"), false);
  } catch (error) {
    if (!(error instanceof AdminConfirmationRequiredError)) throw error;
    assertAcksMatch(error.items, acks);
    return confirmationResult("restore", previewOf(error.items, acks), json, { restoreFrom: revision, expectedRevision });
  }
}
