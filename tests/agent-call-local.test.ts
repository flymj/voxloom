import { featureEnabled } from "../src/config/features.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { writeSettings } from "../src/config/settings.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
// S1-C: agent_call end to end. Real in-process RuntimeHost + PersonalToolsService + real control store; only the model is scripted.
// The fake model picks the agent_call.* tool from request.tool_schemas, one scripted step per tool result seen so far.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { peerCardOf, type PeerCardProfile } from "../src/accounts/agent-capability.ts";
import { narrowCallables } from "../src/accounts/agent-teams.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-store.ts";
import { buildTeamSnapshot } from "../src/accounts/personal-tools/team-snapshot.ts";
import type { AgentTeam } from "../src/domain.ts";
import { AgentCallCoordinator } from "../src/accounts/personal-tools/agent-calls.ts";
import { updateAgentConfig } from "../src/accounts/personal-tools/self-config.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { personalTaskSchema, type PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AGENT_CALL_NAMESPACE } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AGENT_ARTIFACT_NAMESPACE } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { IMAGEGEN_NAMESPACE } from "../src/accounts/personal-tools/imagegen-protocol.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { randomUUID, createHash } from "node:crypto";
import { Database } from "bun:sqlite";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Args = Record<string, unknown> | ((toolResults: string[]) => Record<string, unknown>);
type Step = { tool: "tool_search" | "call" | "submit" | "wait" | "send_input" | "cancel" | "list" | "ask"; args: Args; id?: string };
const NAMES = ["ALPHA", "BETA", "GAMMA", "DELTA"] as const;
type Name = (typeof NAMES)[number];
const marker = (name: Name) => `AGENT-${name}-MARK`;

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
const callIdOf = (results: string[]): string => {
  const found = /"call_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "");
  if (!found) throw new Error("no call_id in the last tool result");
  return found[1]!;
};

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-local-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agents = {} as Record<Name, { agentId: string; revision: number }>;
  for (const name of NAMES) {
    const created = registry.createAgent({ displayName: name[0] + name.slice(1).toLowerCase(), modelId: "fixture:model", instructions: `Be brief. ${marker(name)}` });
    agents[name] = { agentId: created.agentId, revision: created.revision };
  }
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const scripts: Partial<Record<Name, Step[]>> = {};
  const finals: Partial<Record<Name, string>> = {};
  /** Per agent: model latency in ms, or "block" until released/aborted. */
  const hold: Partial<Record<Name, number | "block">> = {};
  const released = new Set<Name>();
  const requests = new Map<Name, llmGateway.ModelRequest[]>();
  const callable = { excluded: new Set<Name>(), entryOnly: new Set<Name>() };
  /** Owner-written cards; set one with `describeAs`. */
  const profiles: Partial<Record<Name, PeerCardProfile>> = {};
  const describeAs = (name: Name, profile: PeerCardProfile) => {
    profiles[name] = profile;
    const current = registry.getAgent(agents[name].agentId)!;
    agents[name].revision = registry.updateAgent(agents[name].agentId, current.revision, { serviceProfile: { ...current.serviceProfile, ...profile } as typeof current.serviceProfile }).revision;
  };
  const owners = Object.fromEntries(NAMES.map(name => [name, USER])) as Record<Name, string>;
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const text = JSON.stringify(request.messages);
      const name = NAMES.find(n => text.includes(marker(n)));
      if (name === undefined) {
        yield { kind: "model.content.delta", payload: { delta: "Done." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      requests.set(name, [...(requests.get(name) ?? []), request]);
      const wait = hold[name];
      if (wait === "block") { for (let i = 0; i < 400 && !released.has(name) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25); }
      else if (typeof wait === "number") await Bun.sleep(wait);
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const step = scripts[name]?.[results.length];
      if (!step) {
        yield { kind: "model.content.delta", payload: { delta: finals[name] ?? "Done." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const names = request.tool_schemas.map(schemaName);
      const wanted = step.tool === "tool_search" ? names.find(n => n === "tool_search") : step.tool === "ask" ? "ask_user_question" : names.find(n => flat(n) === `agentcall${step.tool.replace(/_/g, "")}`);
      expect(wanted).toBeDefined();
      const args = typeof step.args === "function" ? step.args(results) : step.args;
      yield* toolCall(wanted!, args, step.id ?? `call-${name}-${results.length}`);
    },
  };
  let host: RuntimeHost | null = null;
  // The administrator's global limits, injected like the Console does from settings.json; tests may change them mid-run.
  const callLimits = { maxChildrenPerTask: 3, maxDepth: 2 };
  // Mirrors the Console wiring: the explicit team reference, or the lone enabled team the Agent coordinates, is frozen at admission.
  const snapshotOf = (team: AgentTeam) => buildTeamSnapshot(team, ref => {
    const name = NAMES.find(n => agents[n].agentId === ref.agentId);
    return name === undefined ? null : { agentRevision: agents[name].revision, name, capability: `${name} agent` };
  });
  const prepared: Array<any> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, callLimits: () => callLimits,
    resolveAgent: (userId, ref) => {
      const name = NAMES.find(name => agents[name].agentId === ref.agentId && owners[name] === ref.ownerAccountId);
      if (!name || (userId !== owners[name] && callable.entryOnly.has(name))) return null;
      return { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] };
    },
    resolveTeam: (_userId, agent, ref) => {
      if (ref !== undefined) {
        const team = registry.getTeam(ref.teamId);
        if (team === null || !team.enabled || team.revision !== ref.revision || team.coordinator.agentId !== agent.agentId) throw new PersonalControlError("team_unavailable");
        return snapshotOf(team);
      }
      const coordinated = registry.teamsCoordinatedBy(USER, agent.agentId).filter(team => team.enabled);
      if (coordinated.length > 1) throw new PersonalControlError("team_selection_required");
      return coordinated[0] === undefined ? null : snapshotOf(coordinated[0]);
    },
    collaborationLink: id => `https://vox.example/#tasks/${id}/collab`,
    agentCalls: { callableAgents: (_userId, parent) => narrowCallables(NAMES.filter(n => !callable.excluded.has(n)).map(n => ({
      ownerAccountId: owners[n], agentId: agents[n].agentId, revision: agents[n].revision, name: n, summary: `${n} agent`, maxTaskRuntimeSeconds: 300,
      ...(profiles[n] === undefined ? {} : { card: () => peerCardOf({ ownerAccountId: owners[n], agentId: agents[n].agentId, name: n, serviceProfile: profiles[n] }, { ownerDisplayName: "", viewer: "other" }) }) })),
      { ref: parent.agent, team: parent.team, role: parent.role }) },
    execution: {
      paths,
      inProcessForTests: { runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => { prepared.push(a[0]); return host!.run(...a); },
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  expect(inner.hostCapabilities?.map((provider) => provider.namespace)).toEqual([
    AGENT_CALL_NAMESPACE, AGENT_ARTIFACT_NAMESPACE, IMAGEGEN_NAMESPACE, ...(featureEnabled("a2a") ? ["a2a_inbox"] : []),
  ]);
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => { for (const n of NAMES) released.add(n); }, () => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  /** `team` runs the task under that team revision (explicit reference); omitted lets the host resolve a lone coordinated team. */
  const start = (name: Name, options: { team?: AgentTeam; conversation?: string; input?: string } = {}) => {
    const input = { agent: { ownerAccountId: USER, agentId: agents[name].agentId, revision: agents[name].revision }, input: options.input ?? `Task for ${name.toLowerCase()}`, idempotencyKey: randomUUID(),
      ...(options.team === undefined ? {} : { team: { teamId: options.team.teamId, revision: options.team.revision } }) };
    return options.conversation === undefined ? service.createTask(USER, input) : service.createTask(USER, input, "mcp", { conversation: options.conversation });
  };
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 1200; i += 1) { const view = await service.task(USER, id); if (pick(view)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(USER, id)).status);
  };
  const untilCall = async (parentId: string, pick: (state: string) => boolean) => {
    for (let i = 0; i < 1200; i += 1) {
      const calls = side.collaboration().listByParent(USER, parentId);
      if (calls.length > 0 && pick(calls[0]!.state)) return calls;
      await Bun.sleep(25);
    }
    throw new Error("call timeout");
  };
  const results = (name: Name): string[] => (requests.get(name) ?? []).at(-1)?.messages.filter(m => m.role === "tool").map(m => String(m.content)) ?? [];
  const calls = (parentId: string) => side.collaboration().listByParent(USER, parentId);
  const makeTeam = (coordinator: Name, members: Name[], policy: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => registry.createTeam({
    name: "PM 团队", coordinator: { ownerAccountId: USER, agentId: agents[coordinator].agentId }, policy,
    members: members.map(n => ({ ref: { ownerAccountId: USER, agentId: agents[n].agentId }, role: `角色${n}`, brief: `职责${n}`, whenToCall: `何时${n}`, expectedOutputs: `产出${n}` })), ...extra } as never);
  return { root, describeAs, registry, paths, prepared, service, side, agents, owners, callLimits, makeTeam, scripts, finals, hold, released, callable, requests, start, until, untilCall, results, calls };
}

const target = (f: Awaited<ReturnType<typeof fixture>>, name: Name) => ({ agent_id: f.agents[name].agentId, owner_account_id: USER });
const REQ = "Please answer with your result.";

test("1+10 A calls B: A continues with B-RESULT, call completed, B is an agent-sourced child of A, views link both ways", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
    expect(done.result?.text).toBe("A-DONE");
  const toolResult = f.results("ALPHA");
  expect(toolResult).toHaveLength(1);
  expect(toolResult[0]).toContain("B-RESULT");
  expect(toolResult[0]).toContain("completed");
  const [call] = f.calls(aId);
  expect(call).toMatchObject({ state: "completed", resultText: "B-RESULT", depth: 1, targetAgentId: f.agents.BETA.agentId });
  const bId = call!.childRequestId!;
  const b = await f.until(bId, v => v.status === "completed");
  expect(b.request.source.provider).toBe("agent");
  expect(b.request.source.conversationId).toBe(aId);
  expect(b.request.userId).toBe(USER);
  // 10: task views.
  const aDetail = await f.service.task(USER, aId);
  expect(aDetail.collaboration?.parent).toBeNull();
  expect(aDetail.collaboration?.children[0]).toMatchObject({ childRequestId: bId, state: "completed", targetAgentId: f.agents.BETA.agentId, depth: 1 });
  expect(b.collaboration?.parent).toMatchObject({ parentRequestId: aId, callId: call!.callId, callerAgentId: f.agents.ALPHA.agentId });
  expect(b.collaboration?.children).toEqual([]);
}, 60_000);

for (const publisherB of [USER, "33333333-3333-4333-8333-333333333333"]) test(`a shared published Agent calls an independently authorized entry (owned=${publisherB === USER})`, async () => {
  const f = await fixture();
  f.owners.ALPHA = PLATFORM_OWNER_ACCOUNT_ID; f.owners.BETA = publisherB;
  f.callable.entryOnly.add("BETA");
  installBuiltinFixture(f.side, PLATFORM_OWNER_ACCOUNT_ID, "dws");
  const claim = f.side.claimProvider(PLATFORM_OWNER_ACCOUNT_ID, "dws", "auth");
  const attempt = randomUUID(), candidate = f.side.beginCandidate(claim, attempt);
  f.side.activateCandidate(claim, attempt, candidate.generation, { subjectId: "publisher", organizationId: "org", displayName: "Publisher" }, [{ id: "dws", ready: true, reason: null }]);
  f.side.releaseClaim(claim);
  const aEntry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: f.agents.ALPHA.agentId, agentRevision: 1, audience: "registered", capabilities: { plugins: [{ pluginId: "dws", level: "read" }], mcp: [] },
  });
  const bEntry = await f.service.publishMcpEntry(publisherB, {
    agentId: f.agents.BETA.agentId, agentRevision: 1, audience: "registered", capabilities: { plugins: [], mcp: [] },
  });
  f.scripts.ALPHA = [{ tool: "call", args: { target: { owner_account_id: publisherB, agent_id: f.agents.BETA.agentId }, message: REQ } }];
  f.finals.BETA = "B-SHARED-RESULT";
  const parent = await f.service.createMcpEntryTask(USER, aEntry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: f.agents.ALPHA.agentId, revision: 1 }, input: "Delegate this review", idempotencyKey: randomUUID(),
  });
  const done = await f.until(parent.request.requestId, view => ["completed", "failed"].includes(view.status));
  expect(done.status).toBe("completed");
  expect(f.results("ALPHA").join("\n")).toContain("B-SHARED-RESULT");
  const child = f.calls(parent.request.requestId)[0]!;
  expect(child.state).toBe("completed");
  const childView = await f.service.task(USER, child.childRequestId!);
  expect(childView.request.userId).toBe(USER);
  expect(childView.request.agent.ownerAccountId).toBe(publisherB);
  expect(childView.request.source.provider).toBe("agent");
  expect(childView.request.source.mcpEntry?.entryId).toBe(bEntry.entryId);
  expect(childView.request.policy.actionIds).toEqual([]);
  await expect(f.service.task(PLATFORM_OWNER_ACCOUNT_ID, child.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  if (publisherB !== USER) await expect(f.service.task(publisherB, child.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  let writes = 0;
  await expect(updateAgentConfig({ request: childView.request, userId: USER, args: { expected_revision: 1, patch: { instructions: "Changed" } },
    resolveModel: () => {}, updateAgent: async () => { writes++; return { status: 200, body: { revision: 2 } }; },
  })).rejects.toMatchObject({ code: "self_delegated_run" });
  expect(writes).toBe(0);
}, 60_000);

test("2 replaying the same tool call id starts one child; a different id with the same text starts a second", async () => {
  // Through the model the Runtime namespaces every tool call id by run and round, so an identical replay can only arrive
  // as a retried link/capability invocation. That is exercised on the port itself, with the real store.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-dedup-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const B = { ownerAccountId: USER, agentId: "agent-b", revision: 1, name: "B", summary: "B agent", maxTaskRuntimeSeconds: 300 };
  const started: string[] = [];
  const coordinator = new AgentCallCoordinator({
    store: control.collaboration(), callableAgents: () => [B],
    startChild: async input => { started.push(input.callId); return { childRequestId: `child-${started.length}` }; },
    replyChild: async () => undefined, cancelChild: async () => undefined,
  });
  const port = coordinator.port({ userId: USER, requestId: "parent-1", agent: { ownerAccountId: USER, agentId: "agent-a" },
    deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true, team: null, role: null });
  const context = (toolCallId: string) => ({ toolCallId, signal: new AbortController().signal, deadlineAt: null });
  const args = { target: { agent_id: "agent-b", owner_account_id: USER }, message: REQ };
  const first = await port.invoke("submit", args, context("tool-1"));
  const replay = await port.invoke("submit", args, context("tool-1"));
  expect(replay.call_id).toBe(first.call_id);
  await expect(port.invoke("submit", { ...args, message: "A different task" }, context("tool-1"))).rejects.toMatchObject({ code: "agent_call_invalid_input" });
  expect(started).toHaveLength(1);
  const second = await port.invoke("submit", args, context("tool-2"));
  expect(second.call_id).not.toBe(first.call_id);
  expect(started).toHaveLength(2);
  // A replay with a different target is a conflict, never a second child.
  await expect(port.invoke("submit", { ...args, target: { agent_id: "agent-c", owner_account_id: USER } }, context("tool-1"))).rejects.toMatchObject({ code: "agent_call_not_permitted" });
  expect(started).toHaveLength(2);
}, 60_000);

test("3 depth: A->B->C is allowed, C->D is refused with agent_call_depth_exceeded", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.scripts.BETA = [{ tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }];
  f.scripts.GAMMA = [{ tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-DONE"; f.finals.GAMMA = "C-DONE";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("GAMMA").join("")).toMatch(/agent_call_depth_exceeded|调用层级已达上限/);
  expect(f.results("BETA").join("")).toContain("C-DONE");
  expect(f.results("ALPHA").join("")).toContain("B-DONE");
  const [ab] = f.calls(created.request.requestId);
  const [bc] = f.calls(ab!.childRequestId!);
  expect([ab!.depth, bc!.depth]).toEqual([1, 2]);
  expect(f.calls(bc!.childRequestId!)).toEqual([]); // the refused call left no row and started nothing
  expect(f.requests.get("DELTA")).toBeUndefined();
}, 60_000);

test("4 the fourth submit is refused with agent_call_budget_exceeded", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [0, 1, 2, 3].map(() => ({ tool: "submit" as const, args: { target: target(f, "BETA"), message: REQ } }));
  f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const results = f.results("ALPHA");
  expect(results).toHaveLength(4);
  for (const ok of results.slice(0, 3)) expect(ok).not.toMatch(/agent_call_budget_exceeded|调用次数或总预算/);
  expect(results[3]).toMatch(/agent_call_budget_exceeded|调用次数或总预算/);
  expect(f.calls(created.request.requestId)).toHaveLength(3);
}, 60_000);

test("4b the global limit comes from settings: lowering it refuses the third submit, and a later change applies at once", async () => {
  const f = await fixture();
  f.callLimits.maxChildrenPerTask = 2;
  f.scripts.ALPHA = [0, 1, 2].map(i => ({ tool: "submit" as const, args: { target: target(f, "BETA"), message: `${REQ} ${i}` } }));
  f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const results = f.results("ALPHA");
  expect(results).toHaveLength(3);
  for (const ok of results.slice(0, 2)) expect(ok).not.toMatch(/agent_call_budget_exceeded|调用次数或总预算/);
  expect(results[2]).toMatch(/agent_call_budget_exceeded|调用次数或总预算/);
  expect(f.calls(created.request.requestId)).toHaveLength(2);
}, 60_000);

test("5 cycle: A->B->A is refused with agent_call_cycle", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.scripts.BETA = [{ tool: "call", args: { target: target(f, "ALPHA"), message: REQ } }];
  f.finals.BETA = "B-DONE"; f.finals.ALPHA = "A-DONE";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("BETA").join("")).toMatch(/agent_call_cycle|不能循环调用/);
  const [ab] = f.calls(created.request.requestId);
  expect(f.calls(ab!.childRequestId!)).toEqual([]);
}, 60_000);

test("6 a target outside the callable set is refused with agent_call_not_permitted", async () => {
  const f = await fixture();
  f.callable.excluded.add("DELTA");
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("ALPHA").join("")).toMatch(/agent_call_not_permitted|没有权限调用/);
  expect(f.calls(created.request.requestId)).toEqual([]);
  expect(f.requests.get("DELTA")).toBeUndefined();
}, 60_000);

test("7 B asks a question: A's call returns input_required with it, send_input resumes B, A gets B-RESULT", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "call", args: { target: target(f, "BETA"), message: REQ } },
    { tool: "send_input", args: results => ({ call_id: callIdOf(results), message: "Project Orion" }) },
  ];
  f.scripts.BETA = [{ tool: "ask", args: { prompt: "Which project?" } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  const results = f.results("ALPHA");
  expect(results).toHaveLength(2);
  expect(results[0]).toContain("input_required");
  expect(results[0]).toContain("Which project?");
  expect(results[1]).toContain("B-RESULT");
  expect(results[1]).toContain("completed");
  expect(done.result?.text).toBe("A-DONE");
  expect(f.calls(aId)[0]).toMatchObject({ state: "completed", resultText: "B-RESULT", question: null });
}, 60_000);

test("8 cancelling A cancels the running B and the call", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.hold.BETA = "block";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  const [running] = await f.untilCall(aId, state => state === "running");
  const bId = running!.childRequestId!;
  await f.until(bId, v => v.status === "running");
  await f.service.cancelTask(USER, aId);
  await f.until(aId, v => v.status === "cancelled");
  await f.until(bId, v => v.status === "cancelled");
  const [call] = await f.untilCall(aId, state => state === "cancelled");
  expect(call!.state).toBe("cancelled");
}, 60_000);

test("9 wait_seconds 0 returns still_waiting; a later wait returns the result", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "call", args: { target: target(f, "BETA"), message: REQ, wait_seconds: 0 } },
    { tool: "wait", args: results => ({ call_id: callIdOf(results), wait_seconds: 30 }) },
  ];
  f.hold.BETA = 800;
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const results = f.results("ALPHA");
  expect(results).toHaveLength(2);
  expect(results[0]).toContain("still_waiting");
  expect(results[0]).not.toContain("B-RESULT");
  expect(results[1]).toContain("B-RESULT");
  expect(results[1]).not.toContain("still_waiting");
}, 60_000);

test("search first exposes and executes an authorized host tool", async () => {
  const previous = process.env.FLYCLAW_SEARCH_FIRST;
  process.env.FLYCLAW_SEARCH_FIRST = "1";
  try {
    const f = await fixture();
    f.scripts.ALPHA = [{ tool: "tool_search", args: { query: "agent_call.list", limit: 1 } }, { tool: "list", args: {} }];
    const created = await f.start("ALPHA");
    await f.until(created.request.requestId, v => v.status === "completed" || v.status === "failed");
    const requests = f.requests.get("ALPHA")!;
    expect(requests[0]!.tool_schemas.map(schemaName).sort()).toEqual(["skill_search", "tool_search"]);
    expect(requests[1]!.tool_schemas.map(schemaName).map(flat)).toContain("agentcalllist");
    expect(f.results("ALPHA").join("")).toContain(f.agents.BETA.agentId);
  } finally {
    if (previous === undefined) delete process.env.FLYCLAW_SEARCH_FIRST;
    else process.env.FLYCLAW_SEARCH_FIRST = previous;
  }
}, 60_000);

test("list shows the callable agents except the caller", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "list", args: {} }];
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const listed = f.results("ALPHA").join("");
  for (const other of ["BETA", "GAMMA", "DELTA"] as const) expect(listed).toContain(f.agents[other].agentId);
  expect(listed).not.toContain(f.agents.ALPHA.agentId);
  // each target states its single-run limit so the caller can size wait_seconds
  expect(listed).toContain("\"max_task_runtime_seconds\": 300");
}, 60_000);

// Coordinator over a real collaboration + artifact store and a fake startChild: the child's id is chosen before admission.
function coordinatorFixture(startChild: (input: { requestId: string; callId: string }) => Promise<{ childRequestId: string }>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-preassigned-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const artifacts = control.artifacts({ root: join(root, "artifacts") });
  const store = control.collaboration();
  const coordinator = new AgentCallCoordinator({
    store, callableAgents: () => [{ ownerAccountId: USER, agentId: "child", revision: 1, name: "child", summary: "", maxTaskRuntimeSeconds: 300 }],
    startChild: input => startChild(input), replyChild: async () => undefined, cancelChild: async () => undefined, artifacts,
  });
  const parent = { userId: USER, requestId: "parent-req", agent: { ownerAccountId: USER, agentId: "parent" }, deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true, team: null, role: null };
  const evidence = artifacts.publish({ userId: USER, producerRequestId: "parent-req", kind: "text", name: "evidence", mediaType: "text/plain", content: { text: "E" }, now: Date.now() });
  const submit = () => coordinator.port(parent).invoke("submit", { target: { agent_id: "child", owner_account_id: USER }, message: "m", artifacts: [evidence.revisionId] },
    { toolCallId: "tc-1", signal: new AbortController().signal, deadlineAt: null });
  return { artifacts, store, submit, evidence, coordinator, parent };
}

test("S3 attention aggregates from a waiting child onto its running root (attentionSource), the summary counts it, and it clears when answered", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], {});
  // BETA asks a question and stays parked; GAMMA keeps the root busy so the root is still running while BETA waits.
  f.scripts.ALPHA = [
    { tool: "submit", args: { target: target(f, "BETA"), message: REQ } },
    { tool: "submit", args: { target: target(f, "GAMMA"), message: REQ } },
    { tool: "wait", args: results => ({ call_id: callIdOf(results), wait_seconds: 120 }) },
  ];
  f.scripts.BETA = [{ tool: "ask", args: { prompt: "Which project?" } }];
  f.hold.GAMMA = "block";
  const created = await f.start("ALPHA", { team });
  const aId = created.request.requestId;
  const aggregated = await f.until(aId, v => v.attention !== null);
  const [betaCall] = f.calls(aId);
  const bId = betaCall!.childRequestId!;
  expect(aggregated).toMatchObject({ status: "running", attention: "reply", attentionSource: { taskId: bId, agentName: "BETA", depth: 1 } });
  expect(personalTaskSchema.safeParse(aggregated).success).toBe(true);
  // Its own status never changes: only the badge is derived.
  const child = await f.until(bId, v => v.status === "waiting_for_input");
  expect(child.attention).toBe("reply");
  expect(child.attentionSource).toBeUndefined();
  // Summary and the attention filter use the aggregated value; the child stays a row of its own (root + child = 2).
  expect((await f.service.taskSummary(USER)).attention).toBe(2);
  expect((await f.service.tasks(USER, 10, "attention")).map(v => v.request.requestId).sort()).toEqual([aId, bId].sort());
  expect((await f.service.tasks(USER, 10, "running")).map(v => v.request.requestId)).toContain(aId);
  // The channel sees it through the outcome (child question included).
  expect((await f.service.channelTaskOutcome(USER, aId)).child).toMatchObject({ taskId: bId, agentName: "BETA", depth: 1, attention: "reply", question: "Which project?" });
  await f.service.replyTask(USER, bId, child.request.revision, "Orion");
  await f.until(bId, v => v.status !== "waiting_for_input");
  const cleared = await f.until(aId, v => v.attention === null);
  expect(cleared.attentionSource).toBeUndefined();
  expect((await f.service.channelTaskOutcome(USER, aId)).child).toBeNull();
  await f.service.cancelTask(USER, aId);
}, 60_000);

test("S3 the task schema rejects an attention that is neither the status's own nor backed by an attentionSource", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  const done = await f.until((await f.start("ALPHA")).request.requestId, v => v.status === "completed");
  expect(personalTaskSchema.safeParse(done).success).toBe(true);
  expect(personalTaskSchema.safeParse({ ...done, attention: "reply" }).success).toBe(false);
  expect(personalTaskSchema.safeParse({ ...done, attention: "reply", attentionSource: { taskId: done.request.requestId, agentName: "BETA", depth: 1 } }).success).toBe(true);
});

test("S3 a local child parked on an account or approval is auth_required with a reason for the caller, and running again when it resumes", async () => {
  const f = coordinatorFixture(async input => ({ childRequestId: input.requestId }));
  const submitted = await f.submit();
  const child = f.store.listByParent(USER, "parent-req")[0]!.childRequestId!;
  const ctx = { toolCallId: "tc-w", signal: new AbortController().signal, deadlineAt: null };
  f.coordinator.onChildHold(child, "waiting_for_account");
  const held = await f.coordinator.port(f.parent).invoke("get", { call_id: submitted.call_id }, ctx);
  expect(held).toMatchObject({ state: "auth_required", reason: "等待用户连接账号" });
  // auth_required is settled: a blocking wait returns it instead of waiting out the clock.
  const waited = await f.coordinator.port(f.parent).invoke("wait", { call_id: submitted.call_id, wait_seconds: 30 }, ctx);
  expect(waited).toMatchObject({ state: "auth_required" });
  f.coordinator.onChildResumed(child);
  expect(await f.coordinator.port(f.parent).invoke("get", { call_id: submitted.call_id }, ctx)).toMatchObject({ state: "running" });
  f.coordinator.onChildHold(child, "waiting_for_approval");
  expect(await f.coordinator.port(f.parent).invoke("get", { call_id: submitted.call_id }, ctx)).toMatchObject({ state: "auth_required", reason: "等待用户批准" });
  // A question outranks nothing here: once the child is asked, resume does not overwrite input_required or a terminal state.
  f.coordinator.onChildQuestion(child, "Which?");
  f.coordinator.onChildResumed(child);
  expect(f.store.listByParent(USER, "parent-req")[0]!.state).toBe("input_required");
  f.coordinator.onChildFinal(child, "completed", "R", null);
  f.coordinator.onChildHold(child, "waiting_for_account");
  expect(f.store.listByParent(USER, "parent-req")[0]!.state).toBe("completed");
}, 60_000);

test("11 the input grant exists before the child is admitted, under the id the call is then bound to", async () => {
  let seen: { requestId: string; readable: boolean; bound: string | null } | null = null;
  const f: ReturnType<typeof coordinatorFixture> = coordinatorFixture(async input => {
    // Injected delay: the child would already be running here in the old order, and its first read would race the grant.
    await Bun.sleep(50);
    seen = { requestId: input.requestId, readable: f.artifacts.canRead(input.requestId, f.evidence.revisionId),
      bound: f.store.listByParent(USER, "parent-req")[0]?.childRequestId ?? null };
    return { childRequestId: input.requestId };
  });
  await f.submit();
  expect(seen).toMatchObject({ readable: true, bound: null });
  const call = f.store.listByParent(USER, "parent-req")[0]!;
  expect(call.childRequestId).toBe(seen!.requestId);
  expect(call.state).toBe("running");
  expect(f.artifacts.canRead(call.childRequestId!, f.evidence.revisionId)).toBe(true);
});

test("12 a child that fails to start leaves no grant behind, and a child admitted under another id is treated as failed", async () => {
  for (const mode of ["throw", "mismatch"] as const) {
    let id = "";
    const f = coordinatorFixture(async input => {
      id = input.requestId;
      if (mode === "throw") throw new Error("policy resolution failed");
      return { childRequestId: randomUUID() };
    });
    const status = await f.submit();
    expect(status).toMatchObject({ state: "failed", reason: "child_start_failed" });
    expect(f.artifacts.canRead(id, f.evidence.revisionId)).toBe(false);
    expect(f.artifacts.canRead("parent-req", f.evidence.revisionId)).toBe(true); // the caller's own read is untouched
    expect(f.store.listByParent(USER, "parent-req")[0]!.childRequestId).toBeNull();
  }
});

// ---------------------------------------------------------------------------------------------------- agent teams (T1)

test("T1 restricted coordinator: lists only members with role fields, may call a member, is refused a non-member", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { restrictCalls: true });
  f.scripts.ALPHA = [
    { tool: "list", args: {} },
    { tool: "call", args: { target: target(f, "BETA"), message: REQ } },
    { tool: "call", args: { target: target(f, "DELTA"), message: REQ } },
  ];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const started = await f.start("ALPHA", { team });
  expect(started.request.team).toEqual({ ownerAccountId: USER, teamId: team.teamId, revision: team.revision, name: "PM 团队" });
  const aId = started.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const [list, called, refused] = f.results("ALPHA");
  const targets = JSON.parse(list!).output.targets as Array<Record<string, unknown>>;
  expect(targets.map(t => t.name).sort()).toEqual(["BETA", "GAMMA"]);
  expect(targets.find(t => t.name === "BETA")).toMatchObject({ role: "角色BETA", summary: "能力：BETA agent；本队职责：职责BETA", when_to_call: "何时BETA", expected_outputs: "产出BETA" });
  expect(called).toContain("B-RESULT");
  expect(refused).toContain("agent_call_not_permitted");
}, 60_000);

test("T1 the lone enabled team an Agent coordinates is resolved when the request names none; the task then runs under it", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA"], { restrictCalls: true });
  f.scripts.ALPHA = [{ tool: "list", args: {} }];
  const started = await f.start("ALPHA");
  expect(started.request.team).toMatchObject({ teamId: team.teamId, revision: team.revision });
  await f.until(started.request.requestId, v => v.status === "completed");
  const targets = JSON.parse(f.results("ALPHA")[0]!).output.targets as Array<{ name: string }>;
  expect(targets.map(t => t.name)).toEqual(["BETA"]);
}, 60_000);

test("T1 a non-coordinator Agent keeps the full set and gets no role fields", async () => {
  const f = await fixture();
  f.makeTeam("ALPHA", ["BETA"], { restrictCalls: true });
  f.scripts.DELTA = [{ tool: "list", args: {} }];
  const dId = (await f.start("DELTA")).request.requestId;
  await f.until(dId, v => v.status === "completed");
  const targets = JSON.parse(f.results("DELTA")[0]!).output.targets as Array<Record<string, unknown>>;
  expect(targets.map(t => t.name).sort()).toEqual(["ALPHA", "BETA", "GAMMA"]);
  expect(targets.every(t => t.role === undefined)).toBe(true);
}, 60_000);

test("T1 a member's ordinary task (no team) sees the full directory: membership no longer restricts it", async () => {
  const f = await fixture();
  f.makeTeam("ALPHA", ["BETA", "GAMMA"], { allowMemberToMember: false });
  f.scripts.BETA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.finals.DELTA = "D-RESULT";
  const started = await f.start("BETA");
  expect(started.request.team).toBeUndefined(); // BETA coordinates nothing: an ordinary task
  await f.until(started.request.requestId, v => v.status === "completed");
  const [list, called] = f.results("BETA");
  expect((JSON.parse(list!).output.targets as Array<{ name: string }>).map(t => t.name).sort()).toEqual(["ALPHA", "DELTA", "GAMMA"]);
  expect(called).toContain("D-RESULT");
}, 60_000);

test("T1 member-to-member off: a member's list is empty and every call is refused, whatever the target", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { allowMemberToMember: false });
  f.scripts.BETA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }, { tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-DONE";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  await f.until(aId, v => v.status === "completed");
  const [list, gamma, delta] = f.results("BETA");
  expect(JSON.parse(list!).output.targets).toEqual([]);
  expect(gamma).toContain("agent_call_not_permitted");
  expect(delta).toContain("agent_call_not_permitted");
  expect(f.requests.get("DELTA")).toBeUndefined();
}, 60_000);

test("T1 member-to-member on: a member lists and calls the other members only, and the child inherits the team", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { allowMemberToMember: true });
  f.scripts.BETA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }, { tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-DONE"; f.finals.GAMMA = "G-RESULT";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  await f.until(aId, v => v.status === "completed");
  const [list, gamma, delta] = f.results("BETA");
  expect((JSON.parse(list!).output.targets as Array<{ name: string }>).map(t => t.name)).toEqual(["GAMMA"]);
  expect(gamma).toContain("G-RESULT");
  expect(delta).toContain("agent_call_not_permitted");
  // Both internal children carry the same frozen team (inherited, not re-resolved).
  const [ab] = f.calls(aId);
  const [bg] = f.calls(ab!.childRequestId!);
  expect((await f.service.task(USER, ab!.childRequestId!)).request.team).toMatchObject({ teamId: team.teamId, revision: team.revision });
  expect((await f.service.task(USER, bg!.childRequestId!)).request.team).toMatchObject({ teamId: team.teamId, revision: team.revision });
}, 60_000);

test("T1 a non-member the coordinator calls (unrestricted team) is a temporary collaborator: no agent_call of its own", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA"], { restrictCalls: false });
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "DELTA"), message: REQ } }];
  f.scripts.DELTA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.DELTA = "D-DONE";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  await f.until(aId, v => v.status === "completed");
  const [list, refused] = f.results("DELTA");
  expect(JSON.parse(list!).output.targets).toEqual([]);
  expect(refused).toContain("agent_call_not_permitted");
  const instructions = JSON.stringify(f.requests.get("DELTA")![0]!.messages);
  expect(instructions).toContain("临时协作");
  expect(instructions).not.toContain("团队工作流");
}, 60_000);

test("T1 a member whose configuration changed after admission is not listed and cannot be called: agent_call_target_changed", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { restrictCalls: true });
  f.hold.ALPHA = 400; // the model answers after the definition changed below
  f.scripts.ALPHA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "BETA"), message: REQ } }, { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }];
  f.finals.GAMMA = "G-RESULT";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  f.agents.BETA.revision += 1; // the live directory now reports BETA's new revision; the frozen team still names the old one
  await f.until(aId, v => v.status === "completed");
  const [list, changed, ok] = f.results("ALPHA");
  expect((JSON.parse(list!).output.targets as Array<{ name: string }>).map(t => t.name)).toEqual(["GAMMA"]);
  expect(changed).toMatch(/agent_call_target_changed|成员配置已更新/);
  expect(ok).toContain("G-RESULT");
}, 60_000);

test("T1 team maxChildrenPerTask tightens the budget: the second child is agent_call_budget_exceeded", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { maxChildrenPerTask: 1 });
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }, { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }];
  f.finals.BETA = "B-RESULT";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  await f.until(aId, v => v.status === "completed");
  const [first, second] = f.results("ALPHA");
  expect(first).toContain("B-RESULT");
  expect(second).toContain("agent_call_budget_exceeded");
}, 60_000);

// Targets alternate on purpose: the Runtime ends a run that repeats the same tool observation three times (repeated_tool_observation_after_feedback),
// which has nothing to do with the call limits.
test("T1 four successful calls under a global limit of 6 all go through and the root task completes", async () => {
  const f = await fixture();
  f.callLimits.maxChildrenPerTask = 6;
  const team = f.makeTeam("ALPHA", ["BETA", "GAMMA"], { restrictCalls: true });
  f.scripts.ALPHA = [0, 1, 2, 3].map(i => ({ tool: "call" as const, args: { target: target(f, i % 2 === 0 ? "BETA" : "GAMMA"), message: `${REQ} ${i}` } }));
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT"; f.finals.GAMMA = "G-RESULT";
  const aId = (await f.start("ALPHA", { team })).request.requestId;
  const done = await f.until(aId, v => v.status === "completed" || v.status === "failed");
  expect(done.status).toBe("completed");
  expect(f.results("ALPHA")).toHaveLength(4);
  for (const result of f.results("ALPHA")) expect(result).toMatch(/B-RESULT|G-RESULT/);
  expect(f.calls(aId).map(c => c.state)).toEqual(["completed", "completed", "completed", "completed"]);
}, 90_000);

test("T1 the coordinator's run input carries the rendered team section; a member's carries the roster and its role note", async () => {
  const f = await fixture();
  const team = f.makeTeam("ALPHA", ["BETA"], { allowMemberToMember: false }, { instructionsAddendum: "ADDENDUM-VERBATIM" });
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  const started = await f.start("ALPHA", { team });
  const aId = started.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const coordinator = JSON.stringify(f.requests.get("ALPHA")![0]!.messages);
  expect(coordinator).toContain("团队工作流：PM 团队");
  expect(coordinator).toContain("角色「角色BETA」");
  expect(coordinator).toContain("ADDENDUM-VERBATIM");
  expect(coordinator).toContain(`本次协作记录：https://vox.example/#tasks/${aId}/collab`);
  const member = JSON.stringify(f.requests.get("BETA")![0]!.messages);
  expect(member).toContain("你在团队「PM 团队」中担任「角色BETA」：职责BETA");
  expect(member).toContain("协调者：ALPHA");
  expect(member).toContain("不要自行调用其他成员");
  expect(member).not.toContain("团队工作流");
}, 60_000);

test("T1 AgentCallCoordinator: a temporary collaborator gets no targets and every call is refused, without consulting the directory", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-collab-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  let consulted = 0;
  const coordinator = new AgentCallCoordinator({
    store: control.collaboration(), callableAgents: () => { consulted += 1; return [{ ownerAccountId: USER, agentId: "b", revision: 1, name: "B", summary: "", maxTaskRuntimeSeconds: 300 }]; },
    startChild: async () => ({ childRequestId: randomUUID() }), replyChild: async () => undefined, cancelChild: async () => undefined,
  });
  const team = buildTeamSnapshot({ teamId: randomUUID(), name: "T", description: "", enabled: true, coordinator: { ownerAccountId: USER, agentId: "lead" }, members: [], policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false },
    instructionsAddendum: "", revision: 1, createdAt: 0, updatedAt: 0 }, ref => ({ agentRevision: 1, name: ref.agentId, capability: "" }));
  const port = coordinator.port({ userId: USER, requestId: "p", agent: { ownerAccountId: USER, agentId: "z" }, team, role: "collaborator",
    deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true });
  const context = { toolCallId: "t", signal: new AbortController().signal, deadlineAt: null };
  expect(await port.invoke("list", {}, context)).toEqual({ targets: [] });
  await expect(port.invoke("submit", { target: { agent_id: "b", owner_account_id: USER }, message: REQ }, context)).rejects.toMatchObject({ code: "agent_call_not_permitted" });
  expect(consulted).toBe(0);
});

test("T1 a pre-v17 request (NULL team context) runs but cannot use agent_call: it is not an ordinary task", async () => {
  const f = await fixture();
  const key = randomUUID();
  const agent = { ownerAccountId: USER, agentId: f.agents.ALPHA.agentId, revision: f.agents.ALPHA.revision };
  // Admit the row exactly as the service would, then strip the envelope the way an old store left it.
  const legacy = f.side.admitRequest(USER, { agent, input: "Task for alpha", idempotencyKey: key, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] },
    source: { provider: "web", connectionScope: `web:${USER}`, conversationId: USER, messageId: createHash("sha256").update(key).digest("hex") } });
  const raw = new Database(join(f.root, "control/personal-tools.sqlite"));
  try { raw.exec(`UPDATE personal_requests SET team_context_json=NULL WHERE request_id='${legacy.requestId}'`); } finally { raw.close(); }
  f.scripts.ALPHA = [{ tool: "list", args: {} }, { tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  const replayed = await f.service.createTask(USER, { agent, input: "Task for alpha", idempotencyKey: key });
  expect(replayed.request.requestId).toBe(legacy.requestId);
  expect(replayed.request.team).toBeUndefined();
  await f.until(legacy.requestId, v => v.status === "completed");
  const [list, call] = f.results("ALPHA");
  expect(list).toMatch(/agent_call_unavailable|不能调用其他 Agent/);
  expect(call).toMatch(/agent_call_unavailable|不能调用其他 Agent/);
  expect(f.calls(legacy.requestId)).toEqual([]);
  expect(f.requests.get("BETA")).toBeUndefined();
}, 60_000);

test("plugin snapshots: each child captures current initiator grants, without inheriting its parent",async()=>{
 const f=await fixture(),plugins=new PluginRegistry(f.side.plugins());
 const v1=await plugins.installDirectory(writePluginPackage(f.root,{id:"example"}));await plugins.activate(v1.ref,0);
 f.side.installations().setInstalled(USER,"example",{installed:true,expectedRevision:0,idempotencyKey:"install"});
 f.hold.ALPHA="block";f.hold.BETA="block";f.hold.GAMMA="block";
 f.scripts.ALPHA=[{tool:"call",args:{target:target(f,"BETA"),message:REQ}},{tool:"call",args:{target:target(f,"GAMMA"),message:REQ}}];
 const parent=(await f.start("ALPHA")).request.requestId,parentSnapshot=f.side.snapshots().get(parent)!;expect(parentSnapshot.entries[0]?.ref).toEqual(v1.ref);
 const v2=await plugins.installDirectory(writePluginPackage(f.root,{id:"example",version:"2.0.0"}));await plugins.activate(v2.ref,1);f.released.add("ALPHA");
 const [first]=await f.untilCall(parent,state=>state==="running"),child=first!.childRequestId!;
 expect(child).not.toBe(parent);expect(f.side.snapshots().get(child)?.initiatorUserId).toBe(USER);expect(f.side.snapshots().get(child)?.entries[0]?.ref).toEqual(v2.ref);expect(f.side.snapshots().get(parent)).toEqual(parentSnapshot);
 const installation=f.side.installations().get(USER,"example");f.side.installations().setInstalled(USER,"example",{installed:false,expectedRevision:installation.revision,idempotencyKey:"remove"});f.released.add("BETA");
 for(let i=0;i<1200 && f.calls(parent).length<2;i++)await Bun.sleep(25);
 const second=f.calls(parent)[1]!.childRequestId!;expect(f.side.snapshots().get(second)?.entries).toEqual([]);expect(f.side.snapshots().get(parent)).toEqual(parentSnapshot);
 f.released.add("GAMMA");await f.until(parent,v=>v.status==="completed");
},60000);


test("local child tasks inherit the frozen group prompt, Web off and none Skills after delegation", async () => {
  const f = await fixture();
  writeSettings(f.paths, { webAccessEnabled: true });
  const dir = join(f.root, "ingress-skill-src"); mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), "---\nname: wide-skill\ndescription: fixture\n---\nDo extra work.\n");
  SkillLibrary.open(join(f.root, "users", USER)).install({ kind: "path", path: dir }, { actor: "t" });
  f.registry.createConnection({ connectionId: "policy", displayName: "Policy", clientId: "policy-app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "policy", conversationId: "policy-group", conversationKind: "group", displayName: "Group", seenAt: 1 });
  const bound = f.registry.bindGroup("policy", "policy-group", f.agents.ALPHA.agentId, null);
  const limited = f.registry.setInstallationRunPolicy(bound.installationId, { extraPrompt: "GROUP-INGRESS-FACTS-ONLY", skillMode: "none", skills: [] }, bound.revision);
  f.registry.setInstallationWebAccess(bound.installationId, "off", limited.revision);
  f.hold.ALPHA = "block";
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.scripts.BETA = [{ tool: "call", args: { target: target(f, "GAMMA"), message: REQ } }];
  const view = await f.service.admitChannelTask(USER, { source: { provider: "dingtalk", connectionScope: "dingtalk:policy-app:corp", conversationId: "policy-group", messageId: randomUUID() },
    agent: { ownerAccountId: USER, agentId: f.agents.ALPHA.agentId, revision: f.agents.ALPHA.revision }, input: "review", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, idempotencyKey: randomUUID(), installation: { installationId: bound.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  const current = f.registry.getInstallation(bound.installationId)!;
  const changed = f.registry.setInstallationRunPolicy(current.installationId, { extraPrompt: "CHANGED-LATER", skillMode: "inherit", skills: [] }, current.revision);
  f.registry.setInstallationWebAccess(changed.installationId, "on", changed.revision);
  f.released.add("ALPHA");
  await f.until(view.request.requestId, v => v.status === "completed");
  const inputs = f.prepared.filter(p => p.agentId === f.agents.ALPHA.agentId || p.agentId === f.agents.BETA.agentId || p.agentId === f.agents.GAMMA.agentId);
  expect(inputs.some(p => p.agentId === f.agents.BETA.agentId)).toBe(true);
  expect(inputs.some(p => p.agentId === f.agents.GAMMA.agentId)).toBe(true);
  for (const input of inputs) {
    expect(input.instructions.join("\n")).toContain("GROUP-INGRESS-FACTS-ONLY");
    expect(input.webAccessEnabled).toBe(false); expect(input.skills).toEqual([]); expect(input.extraSkillScope).toBeUndefined();
  }
  const child = f.calls(view.request.requestId)[0]!;
  const stored = f.side.authoritativeRequest(USER, child.childRequestId!);
  expect(stored.source.ingressContext?.policy.skillMode).toBe("none");
  expect(stored.source.ingressContext?.webAccessEnabled).toBe(false);
  const reopened = PersonalControlStore.open(f.root, { isUserEnabled: () => true });
  try {
    const original = stored.source.ingressContext!;
    const frozen = reopened.freezeIngressContext(USER, child.childRequestId!, { ...original, policy: { extraPrompt: "wider", skillMode: "inherit", skills: [] }, webAccessEnabled: true, restricted: false });
    expect(frozen).toEqual(original);
  } finally { reopened.close(); }
  const childView = await f.service.task(USER, child.childRequestId!);
  expect(personalTaskSchema.safeParse(childView).success).toBe(true);
  expect(JSON.stringify(childView.request.source)).not.toContain("ingressContext");
});

test("an ordinary task is told the effective agent_call budget from the configured limits; a team coordinator gets its own team line and no second one", async () => {
  const f = await fixture();
  f.callLimits.maxChildrenPerTask = 5; f.callLimits.maxDepth = 2;
  f.makeTeam("ALPHA", ["BETA"], { restrictCalls: true });
  const plain = (await f.start("DELTA")).request.requestId;
  await f.until(plain, v => v.status === "completed");
  const delta = JSON.stringify(f.requests.get("DELTA")![0]!.messages);
  expect(delta).toContain("agent_call 限额：每个任务最多 5 次子调用，调用深度最多 2 层");
  const lead = (await f.start("ALPHA")).request.requestId;
  await f.until(lead, v => v.status === "completed");
  const alpha = JSON.stringify(f.requests.get("ALPHA")![0]!.messages);
  expect(alpha).toContain("本团队限额：每个任务最多 5 次子调用，调用深度最多 2 层");
  expect(alpha).not.toContain("agent_call 限额");
}, 60_000);

test("managed cloud root scopes its local directory and binds tool events to one Forward session", async () => {
  const f = await fixture();
  const input = {
    workspaceId: "workspace", connectionId: "qoder", sessionId: "forward-123", conversationId: "chat-1",
    idempotencyKey: "turn-1", allowedAgentRefs: [{ ownerAccountId: USER, agentId: f.agents.BETA.agentId }],
  };
  const parent = f.service.admitManagedCloudParent(USER, input);
  const binding = { taskId: parent.taskId, workspaceId: input.workspaceId, connectionId: input.connectionId, sessionId: input.sessionId };
  expect(f.side.runtimeSlotPhase(USER, parent.taskId)).toBeNull();
  expect(f.service.admitManagedCloudParent(USER, input)).toEqual(parent);
  expect(() => f.service.admitManagedCloudParent(USER, { ...input, allowedAgentRefs: [] })).toThrow();
  const invoke = (operation: "list" | "call", args: Record<string, unknown>, toolUseId: string) =>
    f.service.invokeManagedCloudParent(USER, { ...binding, toolUseId, operation, args });
  expect((await invoke("list", {}, "discover")).targets).toEqual([expect.objectContaining({ agent_id: f.agents.BETA.agentId })]);
  await expect(f.service.invokeManagedCloudParent(randomUUID(), { ...binding, toolUseId: "discover", operation: "list", args: {} })).rejects.toThrow("agent_call_not_permitted");
  await expect(f.service.invokeManagedCloudParent(USER, { ...binding, sessionId: "other", toolUseId: "discover", operation: "list", args: {} })).rejects.toThrow();
  await expect(invoke("call", { target: target(f, "GAMMA"), message: REQ }, "denied")).rejects.toThrow("agent_call_not_permitted");
  f.finals.BETA = "PRIVATE CHILD RESULT";
  const args = { target: target(f, "BETA"), message: REQ };
  const [first, replay] = await Promise.all([invoke("call", args, "child"), invoke("call", args, "child")]);
  expect(first).toEqual(replay);
  expect(first).toMatchObject({ state: "completed", reason: "egress_approval_required" });
  expect(first.result_text).toBeUndefined();
  expect(f.calls(parent.taskId)).toHaveLength(1);
  expect(f.requests.get("BETA")![0]!.tool_schemas.map(schemaName).some(name => flat(name).startsWith("agentcall"))).toBe(false);
  const review = { ...binding, toolUseId: "child" };
  expect(f.service.reviewManagedCloudResult(USER, review)).toMatchObject({ result_text: "PRIVATE CHILD RESULT" });
  expect(f.service.acceptManagedCloudResult(USER, review)).toMatchObject({ result_text: "PRIVATE CHILD RESULT" });
  expect(await invoke("call", args, "child")).toMatchObject({ result_text: "PRIVATE CHILD RESULT" });
  f.callable.excluded.add("BETA");
  expect((await invoke("list", {}, "revoked-discovery")).targets).toEqual([]);
  expect(() => f.service.acceptManagedCloudResult(USER, review)).toThrow("agent_call_not_permitted");
  await f.service.finishManagedCloudParent(USER, binding, "cancelled");
  await expect(invoke("list", {}, "after-finish")).rejects.toThrow("agent_call_unavailable");
  expect((await f.service.task(USER, parent.taskId)).status).toBe("cancelled");
});

test("managed cloud child clarification requires review and the parent can cancel the resumed child", async () => {
  const f = await fixture();
  const binding = { workspaceId: "workspace", connectionId: "qoder", sessionId: "forward-456" };
  const { taskId } = f.service.admitManagedCloudParent(USER, {
    ...binding, conversationId: "chat-1", idempotencyKey: "turn-2",
    allowedAgentRefs: [{ ownerAccountId: USER, agentId: f.agents.BETA.agentId }],
  });
  const ref = { ...binding, taskId };
  f.scripts.BETA = [{ tool: "ask", args: { prompt: "Which synthetic project?" } }];
  const child = await f.service.invokeManagedCloudParent(USER, {
    ...ref, toolUseId: "call", operation: "call", args: { target: target(f, "BETA"), message: REQ },
  });
  expect(child).toMatchObject({ state: "input_required", reason: "egress_approval_required" });
  expect(child.question).toBeUndefined();
  expect(f.service.acceptManagedCloudResult(USER, { ...ref, toolUseId: "call" })).toMatchObject({ question: "Which synthetic project?" });
  f.hold.BETA = "block";
  const args = { call_id: child.call_id, message: "Use project 42", wait_seconds: 0 };
  await f.service.invokeManagedCloudParent(USER, { ...ref, toolUseId: "answer", operation: "send_input", args });
  await f.service.cancelTask(USER, taskId);
  f.released.add("BETA");
  const [record] = await f.untilCall(taskId, state => state === "cancelled");
  expect(record!.parentRequestId).toBe(taskId);
  expect((await f.service.task(USER, taskId)).status).toBe("cancelled");
  expect(() => f.service.reviewManagedCloudResult(USER, { ...ref, toolUseId: "call" })).toThrow("agent_call_unavailable");
});

test("managed Forward authority is durably interrupted on service restart", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "managed-cloud-restart-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const options = {
    platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null,
    execution: { paths: resolvePaths(root) }, agentCalls: { callableAgents: () => [] },
  };
  const input = {
    workspaceId: "workspace", connectionId: "qoder", sessionId: "forward-789", conversationId: "chat-1",
    idempotencyKey: "turn-3", allowedAgentRefs: [],
  };
  const first = new PersonalToolsService(options);
  const parent = first.admitManagedCloudParent(USER, input);
  expect(() => first.admitManagedCloudParent(USER, { ...input, idempotencyKey: "next-turn" })).toThrow();
  first.close();

  const legacy = new Database(join(root, "control", "managed-cloud.sqlite"));
  legacy.exec(`
    CREATE TABLE managed_cloud_parents AS
    SELECT task_id,user_id,workspace_id,connection_id,session_id,admission_digest,selection_json,expires_at,state FROM managed_cloud_turns;
    DROP TABLE managed_cloud_turns;
  `);
  legacy.close();

  const reopened = new PersonalToolsService(options);
  cleanups.push(() => reopened.close());
  expect(reopened.admitManagedCloudParent(USER, input)).toEqual(parent);
  expect((await reopened.task(USER, parent.taskId)).status).toBe("failed");
  await expect(reopened.invokeManagedCloudParent(USER, { ...input, taskId: parent.taskId, toolUseId: "after-restart", operation: "list", args: {} }))
    .rejects.toThrow("agent_call_unavailable");
  expect(() => reopened.admitManagedCloudParent(USER, { ...input, conversationId: "other-chat", idempotencyKey: "next-turn" })).toThrow();
  const next = reopened.admitManagedCloudParent(USER, { ...input, idempotencyKey: "next-turn" });
  expect(next.taskId).not.toBe(parent.taskId);
  expect(reopened.admitManagedCloudParent(USER, input)).toEqual(parent);
  await expect(reopened.invokeManagedCloudParent(USER, { ...input, taskId: next.taskId, toolUseId: "next-discovery", operation: "list", args: {} }))
    .resolves.toEqual({ targets: [] });
});

// Direct replies: in an interactive app conversation the callee's answer is the callee's own message (design 2026-11-12 addendum).
const peerEvents = (f: Awaited<ReturnType<typeof fixture>>, id: string) => f.service.taskEventsPage(USER, id, 0, 500).events.map(logged => logged.event).filter(event => event.kind === "peer.reply");

test("D1 in an app conversation the default is direct: B's answer is B's own message, A writes nothing and the turn is a clean silent completion", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "NO_REPLY"; f.finals.BETA = "B-FULL-ANSWER";
  const created = await f.start("ALPHA", { conversation: "chat1" });
  const aId = created.request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.results("ALPHA")[0]).toContain("B-FULL-ANSWER");
  expect(f.results("ALPHA")[0]).toContain("reply_note");
  expect(f.results("ALPHA")[0]).toMatch(/"reply": "direct"/);
  // The live event is in the replayable log, once, with the full text and the callee's name.
  const events = peerEvents(f, aId);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: "peer.reply", text: "B-FULL-ANSWER", remote: false, agent: { ownerAccountId: USER, agentId: f.agents.BETA.agentId, name: "BETA" } });
  // The run view carries it and the turn ended silent: no "NO_REPLY" answer.
  expect(f.service.peerRepliesOf(USER, aId)).toEqual([expect.objectContaining({ text: "B-FULL-ANSWER", name: "BETA" })]);
  expect(done.result).toBeNull();
  expect(done.outcomeKind).toBe("silent");
  // A restart-style re-read (a fresh view from the stores) shows the same and publishes nothing new.
  expect((await f.service.task(USER, aId)).outcomeKind).toBe("silent");
  expect(peerEvents(f, aId)).toHaveLength(1);
}, 60_000);

test("D2 the asked Agent may still write its own text: both are kept, the peer reply first in the log", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "A-ALSO-SAYS"; f.finals.BETA = "B-FULL-ANSWER";
  const created = await f.start("ALPHA", { conversation: "chat2" });
  const done = await f.until(created.request.requestId, v => v.status === "completed");
  expect(done.result?.text).toBe("A-ALSO-SAYS");
  expect(done.outcomeKind).toBe("notify");
  const logged = f.service.taskEventsPage(USER, created.request.requestId, 0, 500).events;
  const peerAt = logged.findIndex(entry => entry.event.kind === "peer.reply");
  const terminalAt = logged.findIndex(entry => entry.event.kind === "terminal");
  expect(peerAt).toBeGreaterThanOrEqual(0);
  expect(peerAt).toBeLessThan(terminalAt);
}, 60_000);

test("D3 a turn that is not an app conversation (a plain task) keeps today's private behaviour", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const done = await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("ALPHA")[0]).not.toContain("reply");
  expect(done.result?.text).toBe("A-DONE");
  expect(peerEvents(f, created.request.requestId)).toEqual([]);
  expect(f.service.peerRepliesOf(USER, created.request.requestId)).toEqual([]);
}, 60_000);

test("D4 an explicit private in an app conversation keeps today's tool result and shows nothing", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ, reply: "private" } }];
  f.finals.ALPHA = "A-SUMMARY"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA", { conversation: "chat3" });
  const done = await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("ALPHA")[0]).not.toContain("reply");
  expect(done.result?.text).toBe("A-SUMMARY");
  expect(peerEvents(f, created.request.requestId)).toEqual([]);
}, 60_000);

test("D5 the model is told the rule: instruction and call schema carry reply", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "list", args: {} }];
  const created = await f.start("ALPHA", { conversation: "chat4" });
  await f.until(created.request.requestId, v => v.status === "completed");
  const request = f.requests.get("ALPHA")![0]!;
  const call = request.tool_schemas.find(schema => flat(schemaName(schema)) === "agentcallcall");
  expect(JSON.stringify(call)).toContain("direct");
  expect(JSON.stringify(call)).toContain("private");
  expect(request.messages.map(message => String(message.content)).join("\n")).toContain('reply:"direct"');
}, 60_000);

const NOTES_CARD = { specialty: "会议纪要", strengths: ["会议整理", "待办跟进"], whenToCall: "整理会议录音和待办", notFor: "数据库和代码" };
const SQL_CARD = { specialty: "数据库", strengths: ["SQL 调优", "慢查询诊断"], whenToCall: "查询变慢、索引设计" };
const SQL_REQUEST = "帮我看看这条慢查询，数据库索引应该怎么设计";
const NOTE = "本次请求的分工提示";
const promptOf = (f: Awaited<ReturnType<typeof fixture>>, name: Name) => f.requests.get(name)![0]!.messages.map(m => String(m.content)).join("\n");

test("a request outside the asked Agent's card names the better one; the Agent that asked is never proposed back", async () => {
  const f = await fixture();
  f.describeAs("ALPHA", NOTES_CARD); f.describeAs("BETA", SQL_CARD); f.describeAs("GAMMA", { ...SQL_CARD, strengths: ["慢查询诊断"] });
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "GAMMA"), message: "整理会议录音和待办，写成会议纪要" } }];
  const lead = (await f.start("ALPHA", { input: SQL_REQUEST, conversation: randomUUID() })).request.requestId;
  await f.until(lead, v => v.status === "completed");
  const alpha = promptOf(f, "ALPHA");
  expect(alpha.split(NOTE)).toHaveLength(2);
  expect(alpha).toContain("你的名片：会议纪要；会议整理、待办跟进；不适合：数据库和代码");
  expect(alpha).toContain(`"BETA"（agent_id=${f.agents.BETA.agentId}`);
  expect(alpha).toContain("最多转交一次");
  // GAMMA was handed notes work, which fits ALPHA best: the Agent that asked is never proposed back.
  expect(promptOf(f, "GAMMA")).not.toContain(NOTE);
}, 60_000);

test("the Agent a task was handed to reports a better one instead of handing it on", async () => {
  const f = await fixture();
  f.describeAs("ALPHA", { specialty: "通用协调", strengths: ["任务拆分"] }); f.describeAs("BETA", NOTES_CARD); f.describeAs("GAMMA", SQL_CARD);
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: SQL_REQUEST } }];
  const lead = (await f.start("ALPHA", { input: "分给他们处理", conversation: randomUUID() })).request.requestId;
  await f.until(lead, v => v.status === "completed");
  expect(promptOf(f, "ALPHA")).not.toContain(NOTE);
  const beta = promptOf(f, "BETA");
  expect(beta).toContain('"GAMMA"');
  expect(beta).toContain("不要再转交给其他 Agent");
}, 60_000);

test("no hand-over note in scope, for another account's Agent, in a team or in a group", async () => {
  const f = await fixture();
  f.describeAs("ALPHA", NOTES_CARD); f.describeAs("BETA", SQL_CARD); f.describeAs("DELTA", NOTES_CARD);
  const run = async (name: Name, start: Promise<PersonalTaskView>) => {
    f.requests.delete(name);
    await f.until((await start).request.requestId, v => v.status === "completed");
    return promptOf(f, name);
  };
  expect(await run("ALPHA", f.start("ALPHA", { input: "整理今天的会议录音，列出待办" }))).not.toContain(NOTE);
  expect(await run("ALPHA", f.start("ALPHA", { input: SQL_REQUEST }))).toContain(NOTE);
  const group = { agent: { ownerAccountId: USER, agentId: f.agents.DELTA.agentId, revision: f.agents.DELTA.revision }, input: SQL_REQUEST, idempotencyKey: randomUUID() };
  const groupId = randomUUID();
  // A group turn does not carry the Agent's private text, so it is read from what the run was prepared with.
  const turn = (await f.service.createTask(USER, group, "mcp", { conversation: `group.${groupId}.x`, groupChat: { groupId, grantSeq: 1 } })).request.requestId;
  await f.until(turn, v => ["completed", "failed"].includes(v.status));
  const prepared = f.prepared.filter(p => p.agentId === f.agents.DELTA.agentId);
  expect(prepared).toHaveLength(1);
  expect(prepared[0].instructions.join("\n")).not.toContain(NOTE);
  f.owners.BETA = "33333333-3333-4333-8333-333333333333";
  expect(await run("ALPHA", f.start("ALPHA", { input: SQL_REQUEST }))).not.toContain(NOTE);
  f.owners.BETA = USER;
  f.makeTeam("ALPHA", ["BETA"]);
  expect(await run("ALPHA", f.start("ALPHA", { input: SQL_REQUEST }))).not.toContain(NOTE);
}, 60_000);

const WORDS = "用户当时的原话";

test("the owner's own words follow a task through every Agent it is handed to", async () => {
  const f = await fixture();
  const original = "整理会议纪要，千万别提预算";
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: "整理会议纪要" } }];
  f.scripts.BETA = [{ tool: "call", args: { target: target(f, "GAMMA"), message: "列出待办" } }];
  const lead = (await f.start("ALPHA", { input: original, conversation: randomUUID() })).request.requestId;
  await f.until(lead, v => v.status === "completed");
  expect(promptOf(f, "ALPHA")).not.toContain(WORDS);
  for (const name of ["BETA", "GAMMA"] as const) {
    expect(promptOf(f, name).split(WORDS)).toHaveLength(2);
    expect(promptOf(f, name)).toContain(JSON.stringify(original));
  }
}, 60_000);

test("the owner's words are left out when the task has them, and when the owner did not say them in private", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: "请照做：查一下天气" } }];
  const same = (await f.start("ALPHA", { input: "查一下天气", conversation: randomUUID() })).request.requestId;
  await f.until(same, v => v.status === "completed");
  expect(promptOf(f, "BETA")).not.toContain(WORDS);
  for (const name of ["ALPHA", "BETA"] as const) f.requests.delete(name);
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: "查一下天气" } }];
  // An outside MCP client asked, not the owner in one of their conversations.
  const outside = (await f.service.createTask(USER, { agent: { ownerAccountId: USER, agentId: f.agents.ALPHA.agentId, revision: f.agents.ALPHA.revision }, input: "外部程序发来的话",
    idempotencyKey: randomUUID() }, "mcp")).request.requestId;
  await f.until(outside, v => v.status === "completed");
  expect(promptOf(f, "BETA")).toContain("查一下天气");
  expect(promptOf(f, "BETA")).not.toContain(WORDS);
}, 60_000);
