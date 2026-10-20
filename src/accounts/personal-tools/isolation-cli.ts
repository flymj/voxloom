/**
 * `voxloom isolation show|set` (R7, D5): the operator's isolation setting. `show` reads only what a CLI can read without
 * starting anything; `set` writes settings.json and nothing else. In `dedicated_executors` mode `show` also reports the state of
 * the technical gates a CLI can see (local execution, the dedicated executor pool).
 */
import type { VoxLoomPaths } from "../../config/paths.ts";
import { readSettings, writeSettings } from "../../config/settings.ts";
import { dedicatedReportFile, evaluateBoundaryReport, evaluatePoolIsolation } from "../../executor/boundary-check.ts";
import { readExecutorPool } from "../../executor/executor-pool.ts";

export const RESTART_NOTE = "修改后需要重启 serve 和 Console。";

export interface IsolationReport {
  mode: "shared_host" | "dedicated_executors";
  localExecution: "allowed" | "disabled";
  /** Only for `dedicated_executors`: the state of the pool gates as far as a CLI can read them. */
  gates: null | { pool: { reason: string | null; entries: Array<{ userId: string; report: string }>; isolation: string } };
  restartRequired: boolean;
}

export function runIsolation(input: { paths: VoxLoomPaths; action: "show" | "set"; mode?: string | undefined; localExecution?: string | undefined }): IsolationReport {
  if (input.action === "set") {
    if (input.mode === undefined && input.localExecution === undefined) throw new Error("set needs --mode and/or --local-execution");
    if (input.mode !== undefined && input.mode !== "shared_host" && input.mode !== "dedicated_executors") throw new Error("--mode must be shared_host or dedicated_executors");
    if (input.localExecution !== undefined && input.localExecution !== "allowed" && input.localExecution !== "disabled") throw new Error("--local-execution must be allowed or disabled");
    writeSettings(input.paths, { isolation: { mode: input.mode, localExecution: input.localExecution } });
  }
  const { isolation } = readSettings(input.paths);
  const restartRequired = input.action === "set";
  if (isolation.mode !== "dedicated_executors") return { ...isolation, gates: null, restartRequired };
  const pool = readExecutorPool(input.paths.root);
  const entries = pool.executors.map((entry) => ({
    userId: entry.userId,
    report: evaluateBoundaryReport({ adminRoot: input.paths.root, env: process.env, reportFile: dedicatedReportFile(entry.userId), dedicated: true }),
  }));
  const poolIsolation = pool.reason !== null ? pool.reason : evaluatePoolIsolation({ adminRoot: input.paths.root, env: process.env, userIds: pool.executors.map((entry) => entry.userId) });
  return { ...isolation, gates: { pool: { reason: pool.reason, entries, isolation: poolIsolation } }, restartRequired };
}

export function renderIsolation(report: IsolationReport): string {
  const lines = [report.mode === "shared_host"
    ? "隔离模式：shared_host（所有已开通任务权限的发送者都在本机运行）。"
    : "隔离模式：dedicated_executors（多人部署：每次都要满足下列全部条件才接受钉钉私有任务）。",
  `本机执行（localExecution）：${report.localExecution}${report.mode === "dedicated_executors" && report.localExecution !== "disabled" ? "  <- 必须为 disabled（local_execution_enabled）" : ""}`];
  if (report.gates !== null) {
    const g = report.gates;
    lines.push(`  专属执行服务池：${g.pool.reason === null ? `${g.pool.entries.length} 项` : `无效 ${g.pool.reason}`}；整体隔离检查：${g.pool.isolation}`);
    for (const entry of g.pool.entries) lines.push(`    ${entry.userId}  边界报告：${entry.report}`);
    lines.push("  另外，serve 与 Console 都必须在 localExecution=disabled 下启动（ingress_not_isolated / console_not_isolated 只能在运行时判定）。");
  }
  if (report.restartRequired) {
    lines.push(RESTART_NOTE);
    if (report.localExecution === "disabled") lines.push("localExecution=disabled 会关闭管理员账号下的编码任务和带写权限的对话。");
  }
  return lines.join("\n");
}
