import type { Registry } from "../storage/registry.ts";
import type { McpAuditLine } from "./mount-server.ts";

/**
 * The mount's audit sink: one stdout JSON line (as before) and one persisted `mcp_audit` row for EVERY line (all tiers,
 * all outcomes). Group-shared write outcomes are additionally kept as the `installation.shared_mcp.write` audit rows
 * that the hourly caps and the Console audit view read. Auditing never breaks a call.
 */
export function createMcpAuditSink(registry: Pick<Registry, "recordMcpAudit" | "recordSharedMcpWrite">, options: { stdout?: boolean } = {}): (line: McpAuditLine) => void {
  return (line) => {
    if (options.stdout !== false) console.log(JSON.stringify(line));
    try {
      registry.recordMcpAudit({
        correlationId: line.correlationId, runRef: line.runRef, serverId: line.serverId, tool: line.tool, tier: line.tier, level: line.level, outcome: line.outcome,
        installationId: line.installationId, senderId: line.senderId, principalAccountId: line.principalAccountId, requesterSubjectId: line.requesterSubjectId,
      });
    } catch { /* auditing must never break a call */ }
    if (line.tier !== "write" || line.installationId === undefined) return;
    if (line.outcome !== "ok" && line.outcome !== "upstream_error" && line.outcome !== "budget_exceeded") return;
    try {
      registry.recordSharedMcpWrite(line.installationId, { outcome: line.outcome, level: line.level === "high" ? "high" : "write", senderId: line.senderId, serverId: line.serverId, tool: line.tool, inboxId: line.runRef });
    } catch { /* auditing must never break a call */ }
  };
}
