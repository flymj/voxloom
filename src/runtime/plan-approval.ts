import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { rpcServer } from "@aerie/agent-core";

export interface PlanWaitFacts {
  kind: string;
  logicalTurnId: string;
  planRevision: number;
  planDigest: string;
  runId: string;
  sessionId: string;
}

export type PlanDecision = "approved" | "rejected";

export interface PlanCommand {
  action: "approve" | "reject" | "cancel";
}

const EMBEDDED_VERSION = "voxloom-embedded";

export function runtimeTraceFile(
  dataDir: string,
  sessionId: string,
  runId: string,
): string | null {
  if (sessionId.trim() === "" || runId.trim() === "") return null;
  const path = join(dataDir, "coding", "run-traces", sessionId, `${runId}.jsonl`);
  return existsSync(path) ? path : null;
}

export function readPlanWaitFacts(
  dataDir: string,
  sessionId: string,
  runId: string,
): PlanWaitFacts | null {
  const file = runtimeTraceFile(dataDir, sessionId, runId);
  if (file === null) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const details = record["details"];
    if (details === null || typeof details !== "object" || Array.isArray(details)) {
      continue;
    }
    const detail = details as Record<string, unknown>;
    if (detail["kind"] !== "run.suspended") continue;
    const wait = detail["wait"];
    if (wait === null || typeof wait !== "object" || Array.isArray(wait)) continue;
    const waitRecord = wait as Record<string, unknown>;
    if (waitRecord["kind"] !== "waiting_plan_approval") return null;
    const logicalTurnId = String(waitRecord["logical_turn_id"] ?? "").trim();
    const planDigest = String(waitRecord["plan_digest"] ?? "").trim();
    if (logicalTurnId === "" || planDigest === "") return null;
    return {
      kind: "waiting_plan_approval",
      logicalTurnId,
      planRevision: Number(waitRecord["plan_revision"] ?? 0) || 0,
      planDigest,
      runId,
      sessionId,
    };
  }
  return null;
}

export async function decidePlanTransition(input: {
  dataDir: string;
  facts: PlanWaitFacts;
  decision: PlanDecision;
}): Promise<{ ok: boolean; status: number; message: string }> {
  const state = rpcServer.ensureRuntimeState(input.dataDir);
  const context: rpcServer.RuntimeContext = {
    dataDir: input.dataDir,
    activation: rpcServer.buildActivationSnapshot({
      runtimeVersion: EMBEDDED_VERSION,
      runtimeBuildId: EMBEDDED_VERSION,
    }),
    runtimeVersion: EMBEDDED_VERSION,
    runtimeBuildId: EMBEDDED_VERSION,
    dataIdentity: state.data_identity,
    dataSchemaVersion: state.schema_version,
    stateNamespaceId: state.state_namespace_id,
    minimumReaderGeneration: state.minimum_reader_generation,
    journalSchemaGeneration: state.journal_schema_generation,
    pid: process.pid,
    replacementPrepared: false,
  };
  const response = await rpcServer.dispatchRpc(
    "runtime.coding.approve_plan_transition",
    {
      host_features: { logical_turn_aggregate: true },
      logical_turn_id: input.facts.logicalTurnId,
      decision: input.decision,
      plan_revision: input.facts.planRevision,
      plan_digest: input.facts.planDigest,
    },
    context,
  );
  const body = response.payload;
  const message = String(body["message"] ?? body["error"] ?? "");
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    message,
  };
}

export function parsePlanCommand(content: string): PlanCommand | null {
  const text = content.trim();
  if (/^(批准|同意|approve|yes)(\s|$)/u.test(text)) return { action: "approve" };
  if (/^(拒绝|驳回|deny|reject|no)(\s|$)/u.test(text)) return { action: "reject" };
  if (/^(取消|cancel)(\s|$)/u.test(text)) return { action: "cancel" };
  return null;
}

export function planApprovalNoticeText(facts: PlanWaitFacts): string {
  return [
    "⚠️ Aerie 编码任务正在等待计划审批，未处理会一直悬挂在后台。",
    `run: ${facts.runId}`,
    `plan: revision ${facts.planRevision}, digest ${facts.planDigest}`,
    "直接回复命令即可（console 任务详情亦可操作）：",
    "- 批准：通过计划并继续执行",
    "- 拒绝 [原因]：驳回计划",
    "- 取消：取消整个编码任务",
  ].join("\n");
}
