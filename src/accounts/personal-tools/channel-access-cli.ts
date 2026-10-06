/**
 * `voxloom personal channel-access|local-execution|task-mode`: the administrator's switches for the multi-user stage
 * (design §6A). `show` reads only what a CLI can read without starting anything; `set` writes settings.json and nothing else.
 * Task-mode approvals read the host account's registry READ-ONLY and pin the Agent's current revision.
 */
import { createHash } from "node:crypto";

import { tenantRegistryFile } from "../../chat/directory.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readSettings, writeSettings } from "../../config/settings.ts";
import { dedicatedReportFile, evaluateBoundaryReport, evaluatePoolIsolation } from "../../executor/boundary-check.ts";
import { readExecutorPool } from "../../executor/executor-pool.ts";
import { Registry } from "../../storage/registry.ts";
import type { ChannelTaskAccess } from "./channel-admission.ts";
import { TaskModeApprovals } from "./task-mode-approvals.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const RESTART_NOTE = "修改后需要重启 serve 和 Console。";

export interface ChannelAccessReport {
  mode: ChannelTaskAccess;
  /** Only for `bound_users`: the current state of each gate as far as a CLI can read it. */
  gates: null | {
    localExecution: "allowed" | "disabled";
    pool: { reason: string | null; entries: Array<{ userId: string; report: string }>; isolation: string };
    approvals: { count: number; reason: string | null };
  };
  restartRequired: boolean;
}

export function runChannelAccess(input: { paths: VoxLoomPaths; action: "show" | "set"; mode?: string | undefined }): ChannelAccessReport {
  if (input.action === "set") {
    if (input.mode !== "allowlist" && input.mode !== "bound_users") throw new Error("--mode must be allowlist or bound_users");
    writeSettings(input.paths, { channelTaskAccess: input.mode });
  }
  const settings = readSettings(input.paths);
  const restartRequired = input.action === "set";
  if (settings.channelTaskAccess !== "bound_users") return { mode: settings.channelTaskAccess, gates: null, restartRequired };
  const pool = readExecutorPool(input.paths.root);
  const entries = pool.executors.map((entry) => ({
    userId: entry.userId,
    report: evaluateBoundaryReport({ adminRoot: input.paths.root, env: process.env, reportFile: dedicatedReportFile(entry.userId), dedicated: true }),
  }));
  const isolation = pool.reason !== null ? pool.reason : evaluatePoolIsolation({ adminRoot: input.paths.root, env: process.env, userIds: pool.executors.map((entry) => entry.userId) });
  const approvals = new TaskModeApprovals(input.paths.root).read();
  return {
    mode: "bound_users", restartRequired,
    gates: { localExecution: settings.localExecution, pool: { reason: pool.reason, entries, isolation }, approvals: { count: approvals.approvals.length, reason: approvals.reason } },
  };
}

export function renderChannelAccess(report: ChannelAccessReport): string {
  const lines = [report.mode === "allowlist"
    ? "钉钉私有任务准入模式：allowlist（只有 channelTaskUsers 名单里的用户可以发起）。"
    : "钉钉私有任务准入模式：bound_users（任何已绑定且启用的用户，但每次都要满足下列全部条件）。"];
  if (report.gates !== null) {
    const g = report.gates;
    lines.push(`  本机执行（localExecution）：${g.localExecution}${g.localExecution === "disabled" ? "" : "  <- 必须为 disabled（local_execution_enabled）"}`);
    lines.push(`  专属执行服务池：${g.pool.reason === null ? `${g.pool.entries.length} 项` : `无效 ${g.pool.reason}`}；整体隔离检查：${g.pool.isolation}`);
    for (const entry of g.pool.entries) lines.push(`    ${entry.userId}  边界报告：${entry.report}`);
    lines.push(`  任务模式批准：${g.approvals.count} 条${g.approvals.reason === null ? "" : `（文件不可用：${g.approvals.reason}）`}`);
    lines.push("  另外，serve 与 Console 都必须在 localExecution=disabled 下启动（ingress_not_isolated / console_not_isolated 只能在运行时判定）。");
  }
  if (report.restartRequired) lines.push(RESTART_NOTE);
  return lines.join("\n");
}

export interface LocalExecutionReport { localExecution: "allowed" | "disabled"; restartRequired: boolean }

export function runLocalExecution(input: { paths: VoxLoomPaths; action: "show" | "set"; mode?: string | undefined }): LocalExecutionReport {
  if (input.action === "set") {
    if (input.mode !== "allowed" && input.mode !== "disabled") throw new Error("--mode must be allowed or disabled");
    writeSettings(input.paths, { localExecution: input.mode });
  }
  return { localExecution: readSettings(input.paths).localExecution, restartRequired: input.action === "set" };
}

export function renderLocalExecution(report: LocalExecutionReport): string {
  const lines = [`本机执行（localExecution）：${report.localExecution}`];
  if (report.restartRequired) {
    lines.push("每个实例（serve、Console 及其账号 worker）都必须重启后才生效。");
    if (report.localExecution === "disabled") lines.push("disabled 会关闭管理员账号下的编码任务和带写权限的对话。");
  }
  return lines.join("\n");
}

export type TaskModeReport =
  | { action: "list"; approvals: Array<{ hostAccountId: string; installationId: string; agentId: string; agentRevision: number; approvedAt: number }>; reason: string | null }
  | { action: "approve"; hostAccountId: string; installationId: string; agentId: string; agentRevision: number; displayName: string; instructionsSha256: string }
  | { action: "revoke"; hostAccountId: string; installationId: string; removed: boolean };

export function runTaskMode(input: {
  paths: VoxLoomPaths; action: "list" | "approve" | "revoke"; account?: string | undefined; installation?: string | undefined;
}): TaskModeReport {
  const store = new TaskModeApprovals(input.paths.root);
  if (input.action === "list") { const read = store.read(); return { action: "list", approvals: read.approvals, reason: read.reason }; }
  const account = input.account?.toLowerCase();
  if (account === undefined || !UUID.test(account)) throw new Error("--account must be a UUID (the host account id)");
  if (input.installation === undefined || input.installation === "") throw new Error("--installation is required");
  if (input.action === "revoke") return { action: "revoke", hostAccountId: account, installationId: input.installation, removed: store.revoke({ hostAccountId: account, installationId: input.installation }) };
  const file = tenantRegistryFile(input.paths, account);
  const registry = file === null ? null : Registry.openReadOnly(file);
  if (registry === null) throw new Error("account registry not found");
  try {
    const installation = registry.getInstallation(input.installation);
    if (installation === null || installation === undefined) throw new Error("installation not found in that account");
    if (!installation.enabled) throw new Error("installation is not enabled");
    if (installation.taskMode !== "private_task") throw new Error("installation is not in private_task mode");
    const agent = registry.getAgent(installation.agentId);
    if (agent === null || agent === undefined) throw new Error("the installation's Agent was not found");
    const approval = store.approve({ hostAccountId: account, installationId: input.installation, agentId: agent.agentId, agentRevision: agent.revision });
    return {
      action: "approve", hostAccountId: account, installationId: input.installation, agentId: approval.agentId, agentRevision: approval.agentRevision,
      displayName: agent.displayName, instructionsSha256: createHash("sha256").update(agent.instructions).digest("hex").slice(0, 12),
    };
  } finally { registry.close(); }
}

export function renderTaskMode(report: TaskModeReport): string {
  if (report.action === "list") {
    if (report.reason !== null) return `任务模式批准文件不可用（${report.reason}）：按“没有任何批准”处理。`;
    if (report.approvals.length === 0) return "没有任务模式批准：其他人的 Agent 不能被用于钉钉私有任务。";
    return ["任务模式批准（钉住 Agent 版本，版本变了即失效）：",
      ...report.approvals.map((a) => `  account=${a.hostAccountId} installation=${a.installationId} agent=${a.agentId} revision=${a.agentRevision} approvedAt=${new Date(a.approvedAt).toISOString()}`)].join("\n");
  }
  if (report.action === "revoke") return report.removed ? "已撤销批准。" : "没有找到这条批准，未做修改。";
  return [`已批准：${report.displayName}（agent ${report.agentId}，版本 ${report.agentRevision}）`,
    `指令摘要 sha256 前 12 位：${report.instructionsSha256}（请确认这正是你要信任的指令）`,
    "指令一旦修改，版本变化，批准自动失效。"].join("\n");
}
