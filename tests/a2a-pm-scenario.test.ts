import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// S4-C: the PM-driven hang diagnosis from the A2A collaboration design §1, entirely local and in-process.
// Four Agents (PM, Diag, Collect, Report), real RuntimeHost + PersonalToolsService + control store + artifact store; only the model is scripted.
// Each scripted model picks agent_call.* / agent_artifacts.* by name from request.tool_schemas, one step per tool result seen so far.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { llmGateway } from "@aerie/agent-core";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const NAMES = ["PM", "DIAG", "COLLECT", "REPORT"] as const;
type Name = (typeof NAMES)[number];
const DISPLAY: Record<Name, string> = { PM: "PM", DIAG: "Diag", COLLECT: "Collect", REPORT: "Report" };
const SUMMARY: Record<Name, string> = { PM: "项目经理", DIAG: "hang 诊断", COLLECT: "系统采集", REPORT: "报告" };
const marker = (name: Name) => `AGENT-${name}-MARK`;

type ToolName = "call" | "art.publish" | "art.list" | "art.describe" | "art.read" | "art.handoff";
type Ctx = { results: string[]; input: string };
type Step = { tool: ToolName; args: Record<string, unknown> | ((ctx: Ctx) => Record<string, unknown>) };
/** A script is a function of the model request: the step for "n tool results seen so far", or null for the final answer. */
type Script = (ctx: Ctx) => Step[];
type Final = (ctx: Ctx) => string;

const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };
const flat = (name: string) => name.replace(/[._-]/g, "");
const toolCall = (name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};

// ---------------------------------------------------------------- tool result parsing
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const compact = (value: string) => value.replace(/"\s*:\s*/g, '":').replace(/,\s+"/g, ',"');
/** Every { name, revision_id, artifact_id } object appearing in a tool result, in order. */
function artifactsIn(result: string): Array<{ name: string; revision_id: string; artifact_id: string; origin?: string }> {
  const out: Array<{ name: string; revision_id: string; artifact_id: string; origin?: string }> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const o = value as Record<string, unknown>;
      if (typeof o.revision_id === "string" && typeof o.name === "string") out.push({ name: o.name, revision_id: o.revision_id, artifact_id: String(o.artifact_id), ...(typeof o.origin === "string" ? { origin: o.origin } : {}) });
      Object.values(o).forEach(walk);
    }
  };
  const start = result.indexOf("{");
  try { walk(JSON.parse(result.slice(start))); } catch { /* fall through to the regex below */ }
  if (out.length === 0) for (const m of result.matchAll(new RegExp(`"revision_id"\\s*:\\s*"(${UUID})"`, "g"))) out.push({ name: "?", revision_id: m[1]!, artifact_id: "?" });
  return out;
}
const revOf = (result: string | undefined, name?: string): string => {
  const found = artifactsIn(result ?? "").filter(a => name === undefined || a.name === name);
  if (found.length === 0) throw new Error(`no revision${name ? ` named ${name}` : ""} in: ${(result ?? "").slice(0, 300)}`);
  return found.at(-1)!.revision_id;
};
const firstUuidAfter = (text: string, label: RegExp): string => {
  const m = new RegExp(`${label.source}\\s*[=:]?\\s*\\\\?"?(${UUID})`).exec(text);
  if (!m) throw new Error(`no ${label} uuid in: ${text.slice(0, 300)}`);
  return m[1]!;
};
const inputRevisions = (input: string): string[] => [...input.matchAll(new RegExp(`revision_id=(${UUID})`, "g"))].map(m => m[1]!);
const callIdOf = (results: string[]): string => {
  const found = /"call_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "");
  if (!found) throw new Error("no call_id in the last tool result");
  return found[1]!;
};
const BUDGET = /agent_call_budget_exceeded|调用次数或总预算/;
const NOT_PERMITTED = /agent_artifact_not_permitted|没有权限/;

// ---------------------------------------------------------------- fixture
async function fixture(options: { scripts: Partial<Record<Name, Script>>; finals: Partial<Record<Name, Final>> }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "a2a-pm-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agents = {} as Record<Name, { agentId: string; revision: number }>;
  for (const name of NAMES) {
    const created = registry.createAgent({ displayName: DISPLAY[name], modelId: "fixture:model", instructions: `Be brief. ${marker(name)}` });
    agents[name] = { agentId: created.agentId, revision: created.revision };
  }
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests = new Map<Name, llmGateway.ModelRequest[]>();
  const toolCalls = new Map<Name, number>();
  /** Every tool result any Agent saw, per Agent, in arrival order (a result is recorded once per task, by the request that first carried it). */
  const seenResults = new Map<Name, string[]>();
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const text = JSON.stringify(request.messages);
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const name = NAMES.find(n => text.includes(marker(n)));
      if (name === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      requests.set(name, [...(requests.get(name) ?? []), request]);
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const ctx: Ctx = { results, input: text };
      if (results.length > 0) seenResults.set(name, [...(seenResults.get(name) ?? []), results.at(-1)!]);
      const step = options.scripts[name]?.(ctx)[results.length];
      if (!step) {
        yield { kind: "model.content.delta", payload: { delta: options.finals[name]?.(ctx) ?? `${name}-DONE` } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const names = request.tool_schemas.map(schemaName);
      const wanted = names.find(n => flat(n) === (step.tool.startsWith("art.") ? `agentartifacts${step.tool.slice(4)}` : `agentcall${step.tool}`));
      expect(wanted).toBeDefined();
      toolCalls.set(name, (toolCalls.get(name) ?? 0) + 1);
      const args = typeof step.args === "function" ? step.args(ctx) : step.args;
      yield* toolCall(wanted!, args, `call-${name}-${results.length}-${randomUUID().slice(0, 8)}`);
    },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    // The scenario was written against the former default of 3 child calls per task; pin it so the budget case stays meaningful.
    callLimits: () => ({ maxChildrenPerTask: 3, maxDepth: 2 }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: { callableAgents: () => NAMES.map(n => ({ ownerAccountId: USER, agentId: agents[n].agentId, revision: agents[n].revision, name: DISPLAY[n], summary: SUMMARY[n], maxTaskRuntimeSeconds: 300 })) },
    execution: {
      paths,
      inProcessForTests: { runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const start = (name: Name, input: string) => service.createTask(USER, { agent: { ownerAccountId: USER, agentId: agents[name].agentId, revision: agents[name].revision }, input, idempotencyKey: randomUUID() });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 1200; i += 1) { const view = await service.task(USER, id); if (pick(view)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(USER, id)).status);
  };
  const calls = (parentId: string) => side.collaboration().listByParent(USER, parentId);
  /** All tool results of every task of an Agent (each request carries the full history of its task; keep the longest per task). */
  const allResults = (name: Name): string[] => seenResults.get(name) ?? [];
  const record = (label: string) => {
    const per = Object.fromEntries(NAMES.map(n => [n, { model_requests: requests.get(n)?.length ?? 0, tool_calls: toolCalls.get(n) ?? 0 }]));
    const totalTools = [...toolCalls.values()].reduce((a, b) => a + b, 0);
    const published = NAMES.reduce((sum, n) => sum + allResults(n).filter(r => /"artifact"\s*:\s*\{/.test(r) && /"origin"\s*:\s*"self"/.test(compact(r))).length, 0);
    console.log(`[a2a-pm-scenario ${label}] intervention counts: ${JSON.stringify({ per_agent: per, total_tool_calls: totalTools, artifacts_published: published })}`);
    return { per, totalTools, published };
  };
  return { service, agents, requests, start, until, calls, allResults, record };
}

const target = (f: Awaited<ReturnType<typeof fixture>>, name: Name) => ({ agent_id: f.agents[name].agentId, owner_account_id: USER });
const BRIEF = "定位 service-x 的 hang，给出证据与报告";

// ---------------------------------------------------------------- the four roles
/** Declared late so a script can name the fixture's agent ids. */
function roles(ref: { f: Awaited<ReturnType<typeof fixture>> | null }, opts: { greedyDiag?: boolean; rework?: boolean } = {}) {
  const t = (n: Name) => target(ref.f!, n);

  const pm: Script = () => [
    { tool: "call", args: () => ({ target: t("DIAG"), message: BRIEF }) },
    { tool: "call", args: ({ results }) => ({ target: t("REPORT"), message: "请基于诊断结论撰写 hang 报告，引用证据 revision_id", artifacts: [revOf(results[0], "diagnosis-conclusion")] }) },
    ...(opts.rework ? [{ tool: "call" as const, args: ({ results }: Ctx) => ({ target: t("REPORT"), message: "返工：补充时间线",
      artifacts: [firstUuidAfter(results[1]!, /REPORT-FINAL revision_id/), revOf(results[0], "diagnosis-conclusion")] }) }] : []),
    { tool: "art.read", args: ({ results }) => ({ revision_id: firstUuidAfter(results[1]!, /REPORT-FINAL revision_id/) }) },
    { tool: "art.describe", args: ({ results }) => ({ revision_id: firstUuidAfter(results.at(-1)!, /evidence revision_id/) }) },
    { tool: "art.read", args: ({ results }) => ({ revision_id: revOf(results.at(-1), "evidence-bundle") }) },
    // Diag handed Collect's raw samples up explicitly (agent_artifacts.handoff), so the PM can check the evidence itself.
    { tool: "art.describe", args: ({ results }) => ({ revision_id: [...compact(results.at(-1)!).matchAll(new RegExp(`"from":\\[[^\\]]*?(${UUID})"\\]`, "g"))][0]![1]! }) },
    { tool: "art.read", args: ({ results }) => ({ revision_id: revOf(results.at(-1)) }) },
  ];
  const pmFinal: Final = ({ results }) => `诊断完成，报告 revision_id=${firstUuidAfter(results.find(r => r.includes("REPORT-FINAL"))!, /REPORT-FINAL revision_id/)}`;

  const diag: Script = () => [
    { tool: "call", args: () => ({ target: t("COLLECT"), message: "采集 service-x 的线程栈与系统快照" }) },
    { tool: "art.read", args: ({ results }) => ({ revision_id: revOf(results[0], "thread-dump") }) },
    // 追问/补采: ask for more samples, handing the first dump over as the base.
    { tool: "call", args: ({ results }) => ({ target: t("COLLECT"), message: "线程栈里 worker 都在等锁，请按 500ms 间隔补采 3 次", data: { interval_ms: 500, samples: 3 }, artifacts: [revOf(results[0], "thread-dump")] }) },
    { tool: "art.describe", args: ({ results }) => ({ revision_id: revOf(results[2], "thread-samples") }) },
    // Evidence that must reach the PM is re-published by Diag as its own revision, derived from the raw sample.
    { tool: "art.publish", args: ({ results }) => ({ kind: "json", name: "evidence-bundle",
      data: { from: [revOf(results[0], "thread-dump"), revOf(results[2], "thread-samples")], summary: "3 次采样 12 个线程持续阻塞在 lock-A" },
      source: { host: "node-7", process: "service-x" }, derived_from_revision_id: revOf(results[2], "thread-samples") }) },
    { tool: "art.publish", args: ({ results }) => ({ kind: "json", name: "diagnosis-conclusion",
      data: { verdict: "worker 线程在 lock-A 上死锁", service: "service-x" },
      source: { evidence: [revOf(results[4], "evidence-bundle")], host: "node-7" },
      derived_from_revision_id: revOf(results[4], "evidence-bundle") }) },
    // The raw evidence is not shared implicitly (design 6.3): Diag passes Collect's dump and samples up to whoever called it.
    { tool: "art.handoff", args: ({ results }) => ({ revision_ids: [revOf(results[0], "thread-dump"), revOf(results[2], "thread-samples")] }) },
    ...(opts.greedyDiag ? [
      { tool: "call" as const, args: () => ({ target: t("COLLECT"), message: "交叉验证：再采一次", wait_seconds: 60 }) },
      { tool: "call" as const, args: () => ({ target: t("COLLECT"), message: "第四次采集（应被预算拒绝）", wait_seconds: 60 }) },
    ] : []),
  ];

  const collect: Script = ({ input }) => /interval_ms/.test(input) ? [
    // A new task cannot supersede a revision of another task: the attempt is refused, the derived revision is the way to extend evidence.
    { tool: "art.publish", args: ({ input }) => ({ kind: "json", name: "thread-samples", data: { samples: [] }, supersedes_revision_id: inputRevisions(input)[0] }) },
    { tool: "art.publish", args: ({ input }) => ({ kind: "json", name: "thread-samples",
      data: { interval_ms: 500, samples: [{ t: 0, blocked: 12 }, { t: 500, blocked: 12 }, { t: 1000, blocked: 12 }], host: "node-7" },
      source: { host: "node-7", captured_at: "2026-10-08T10:00:03Z", process: "service-x" }, derived_from_revision_id: inputRevisions(input)[0] }) },
  ] : [
    { tool: "art.publish", args: () => ({ kind: "json", name: "thread-dump",
      data: { threads: [{ name: "worker-1", state: "BLOCKED", on: "lock-A" }, { name: "worker-2", state: "BLOCKED", on: "lock-A" }], host: "node-7", captured_at: "2026-10-08T10:00:00Z" },
      source: { host: "node-7", captured_at: "2026-10-08T10:00:00Z", process: "service-x" } }) },
  ];

  const report: Script = ({ input }) => /返工/.test(input) ? [
    { tool: "art.list", args: {} },
    // Reworking in a new task: superseding the earlier task's report is refused, so cite it with derived_from.
    { tool: "art.publish", args: ({ results }) => ({ kind: "text", name: "hang-report", text: "REWORK-DRAFT", supersedes_revision_id: revOf(results[0], "hang-report") }) },
    { tool: "art.publish", args: ({ results }) => ({ kind: "text", name: "hang-report-timeline", derived_from_revision_id: revOf(results[0], "hang-report"),
      text: `时间线：10:00:00 首次采集，10:00:03 补采确认。\nconclusion revision_id=${revOf(results[0], "diagnosis-conclusion")}` }) },
  ] : [
    { tool: "art.read", args: ({ input }) => ({ revision_id: inputRevisions(input)[0] }) },
    { tool: "art.publish", args: () => ({ kind: "text", name: "hang-report", text: "草稿：待补充证据引用" }) },
    { tool: "art.publish", args: ({ results }) => {
      const conclusion = artifactsIn(results[0]!)[0]!.revision_id;
      const evidence = [...compact(results[0]!).matchAll(new RegExp(`(${UUID})`, "g"))].map(m => m[1]!).filter((id, i, all) => all.indexOf(id) === i && id !== conclusion);
      const e = /evidence":\[("?)(.+?)\]/.exec(compact(results[0]!));
      const cited = (e ? [...e[2]!.matchAll(new RegExp(UUID, "g"))].map(m => m[0]) : evidence);
      return { kind: "text", name: "hang-report", supersedes_revision_id: revOf(results[1], "hang-report"), derived_from_revision_id: conclusion,
        text: ["# service-x hang 报告", "结论：worker 线程在 lock-A 上死锁。", `conclusion revision_id=${conclusion}`, ...cited.map(id => `evidence revision_id=${id}`)].join("\n") };
    } },
  ];
  const reportFinal: Final = ({ results, input }) => /返工/.test(input) ? "REWORK-DONE 已补充时间线" : `REPORT-FINAL revision_id=${revOf(results.at(-1))}`;

  return { scripts: { PM: pm, DIAG: diag, COLLECT: collect, REPORT: report }, finals: { PM: pmFinal, DIAG: () => "诊断结论已发布", COLLECT: () => "采集完成", REPORT: reportFinal } };
}

async function run(opts: { greedyDiag?: boolean; rework?: boolean } = {}) {
  const ref: { f: Awaited<ReturnType<typeof fixture>> | null } = { f: null };
  const { scripts, finals } = roles(ref, opts);
  const f = await fixture({ scripts, finals });
  ref.f = f;
  const created = await f.start("PM", "请诊断 service-x 的 hang");
  const pmId = created.request.requestId;
  const done = await f.until(pmId, v => v.status === "completed" || v.status === "failed");
  return { f, pmId, done };
}

// ---------------------------------------------------------------- tests
test("1 PM -> Diag -> Collect x2 -> Report: call tree, evidence chain, report cites the conclusion and the PM can describe the evidence", async () => {
  const { f, pmId, done } = await run();
  expect(done.status).toBe("completed");

  // The call tree: PM -> Diag (1), PM -> Report (1), Diag -> Collect twice (2).
  const pmCalls = f.calls(pmId);
  expect(pmCalls).toHaveLength(2);
  expect(pmCalls.map(c => [c.targetAgentId, c.depth, c.state])).toEqual([
    [f.agents.DIAG.agentId, 1, "completed"], [f.agents.REPORT.agentId, 1, "completed"]]);
  const diagCalls = f.calls(pmCalls[0]!.childRequestId!);
  expect(diagCalls).toHaveLength(2);
  expect(diagCalls.map(c => [c.targetAgentId, c.depth, c.state])).toEqual([
    [f.agents.COLLECT.agentId, 2, "completed"], [f.agents.COLLECT.agentId, 2, "completed"]]);
  expect(new Set(diagCalls.map(c => c.callId)).size).toBe(2);
  expect(f.calls(pmCalls[1]!.childRequestId!)).toEqual([]); // Report is a leaf

  // Evidence and conclusion, as the PM's task view and its tool results show them.
  const view = await f.service.task(USER, pmId);
  expect(view.collaboration?.children).toHaveLength(2);
  const byName = new Map((view.collaboration?.artifacts ?? []).map(a => [a.name + ":" + a.revisionId.slice(0, 4), a]));
  const names = [...byName.values()].map(a => a.name);
  expect(names).toContain("diagnosis-conclusion");
  expect(names).toContain("hang-report");
  for (const a of view.collaboration!.artifacts!.filter(a => a.name === "diagnosis-conclusion" || a.name === "hang-report")) expect(a.origin).toBe("child");

  const pmResults = f.allResults("PM");
  const conclusionRev = revOf(pmResults[0], "diagnosis-conclusion");
  const reportRev = firstUuidAfter(pmResults[1]!, /REPORT-FINAL revision_id/);
  expect(done.result?.text).toContain(reportRev);
  // The report the PM read cites the conclusion's revision_id and an evidence revision.
  const reportText = pmResults[2]!;
  expect(reportText).toContain(`conclusion revision_id=${conclusionRev}`);
  expect(reportText).not.toContain("草稿");
  const evidenceRev = firstUuidAfter(reportText, /evidence revision_id/);
  // The PM can describe the cited evidence bundle (Diag re-published it, so it came back as Diag's own result) ...
  const described = compact(pmResults[3]!);
  expect(described).toContain(`"revision_id":"${evidenceRev}"`);
  expect(described).toContain('"name":"evidence-bundle"');
  expect(described).toContain('"state":"available"');
  expect(compact(pmResults[4]!)).toContain('"from":[');
  // ... and Diag handed Collect's raw samples up, so the PM describes and reads the raw evidence itself (origin child, listed via handoff).
  const rawDescribed = compact(pmResults[5]!);
  expect(rawDescribed).toContain('"name":"thread-samples"');
  expect(rawDescribed).toContain('"origin":"child"');
  expect(compact(pmResults[6]!)).toContain('"blocked":12');
  expect(compact(pmResults[0]!).match(/"via":"handoff"/g)).toHaveLength(2);
  const handedNames = (view.collaboration?.artifacts ?? []).filter(a => a.name === "thread-dump" || a.name === "thread-samples");
  expect(handedNames.map(a => a.origin)).toEqual(["child", "child"]);

  // Collect's revisions: the second one is derived from the first, the cross-task supersede attempt was refused.
  const diagResults = f.allResults("DIAG");
  const firstDump = revOf(diagResults[0], "thread-dump");
  const described2 = compact(diagResults[3]!);
  expect(described2).toContain('"name":"thread-samples"');
  expect(described2).toContain(`"derived_from_revision_id":"${firstDump}"`);
  expect(described2).toContain('"origin":"child"');
  const collectResults = f.allResults("COLLECT");
  expect(collectResults.filter(r => NOT_PERMITTED.test(r))).toHaveLength(1);
  // Diag's conclusion cites the bundle in source.evidence and derives from it.
  const conclusionPublish = compact(diagResults[5]!);
  expect(conclusionPublish).toContain(`"revision_id":"${conclusionRev}"`);
  expect(conclusionPublish).toContain('"origin":"self"');
  expect(conclusionPublish).toContain(`"derived_from_revision_id":"${evidenceRev}"`);
  expect(conclusionPublish).toContain(`"evidence":["${evidenceRev}"]`);

  // Cost record (the design asks to record, not to hit a target).
  const counts = f.record("hang diagnosis, four roles");
  expect(counts.per.PM!.model_requests).toBeGreaterThan(0);
  expect(counts.per.COLLECT!.model_requests).toBeGreaterThanOrEqual(2);
}, 90_000);

test("2 a fourth Collect call from Diag is refused by the per-task budget (3 children)", async () => {
  const { f, pmId, done } = await run({ greedyDiag: true });
  expect(done.status).toBe("completed");
  const diagId = f.calls(pmId)[0]!.childRequestId!;
  const diagCalls = f.calls(diagId);
  expect(diagCalls).toHaveLength(3); // the refused one left no row
  expect(diagCalls.every(c => c.state === "completed" && c.depth === 2)).toBe(true);
  const diagResults = f.allResults("DIAG");
  expect(diagResults.filter(r => BUDGET.test(r))).toHaveLength(1);
  expect(BUDGET.test(diagResults.at(-1)!)).toBe(true);
  expect(f.requests.get("COLLECT")!.length).toBeGreaterThan(0);
}, 90_000);

test("3 rework: PM calls Report again with a new call_id; Report's first task superseded its own draft (same artifact_id), the rework task cannot supersede across tasks", async () => {
  const { f, pmId, done } = await run({ rework: true });
  expect(done.status).toBe("completed");
  const pmCalls = f.calls(pmId);
  expect(pmCalls).toHaveLength(3);
  const [diagCall, report1, report2] = pmCalls;
  expect(diagCall!.targetAgentId).toBe(f.agents.DIAG.agentId);
  expect([report1!.targetAgentId, report2!.targetAgentId]).toEqual([f.agents.REPORT.agentId, f.agents.REPORT.agentId]);
  expect(report2!.callId).not.toBe(report1!.callId);
  expect(report2!.childRequestId).not.toBe(report1!.childRequestId);
  expect([report1!.state, report2!.state]).toEqual(["completed", "completed"]);
  expect(report2!.resultText).toContain("REWORK-DONE");

  // Within its first task Report superseded its own draft: both revisions share one artifact_id and the PM sees both.
  const view = await f.service.task(USER, pmId);
  const reports = (view.collaboration?.artifacts ?? []).filter(a => a.name === "hang-report");
  expect(reports).toHaveLength(2);
  expect(new Set(reports.map(a => a.artifactId)).size).toBe(1);
  expect(new Set(reports.map(a => a.revisionId)).size).toBe(2);
  // The rework task: superseding the earlier task's revision is refused, the timeline is a derived artifact of its own.
  const reportResults = f.allResults("REPORT");
  expect(reportResults.filter(r => NOT_PERMITTED.test(r))).toHaveLength(1);
  const timeline = (view.collaboration?.artifacts ?? []).filter(a => a.name === "hang-report-timeline");
  expect(timeline).toHaveLength(1);
  expect(timeline[0]!.artifactId).not.toBe(reports[0]!.artifactId);
  expect(timeline[0]!.origin).toBe("child");
  f.record("hang diagnosis with one rework");
}, 90_000);
