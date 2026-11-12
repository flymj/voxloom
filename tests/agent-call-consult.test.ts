// A group-shared lead consulting the requester's OWN Agents under the requester's consent. Real in-process RuntimeHost, PersonalToolsService and
// control store; only the model is scripted. The directory rules use the production delegatedCallableAgents with fake consent state.
// What an executor-run consulted Agent can reach (MCP, self, schedules, artifacts, workspace) is in tests/personal-executor-agent-call.test.ts.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { llmGateway } from "@aerie/agent-core";
import { runActivityCommand } from "../src/channels/workbench/activity.ts";
import { sharedAgentsOf, sharedChildDelegation } from "../src/channels/workbench/group-sharing.ts";
import { personalAgentView } from "../src/accounts/personal-tools/agents.ts";
import { AgentCallCoordinator } from "../src/accounts/personal-tools/agent-calls.ts";
import { delegatedCallableAgents } from "../src/accounts/personal-tools/delegated-callables.ts";
import type { CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { consultConversationId, type ChildDelegation } from "../src/accounts/personal-tools/delegated-surface.ts";
import type { PersonalAgentView, PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { TaskDelegation } from "../src/accounts/personal-tools/team-snapshot.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const REQUESTER = "11111111-1111-4111-8111-111111111111";
const LEAD_OWNER = "22222222-2222-4222-8222-222222222222";
const PEER_OWNER = "33333333-3333-4333-8333-333333333333";
const ROOM = "44444444-4444-4444-8444-444444444444";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// LEAD is owned by LEAD_OWNER; OWN by the requester; SHARED by PEER_OWNER (shared to the requester); HIDDEN by LEAD_OWNER (usable by
// the lead's owner only); NOTSHARED by PEER_OWNER (granted to the requester but never shared for delegated use); OUTROOM by PEER_OWNER.
const NAMES = ["LEAD", "OWN", "SHARED", "SHARED2", "HIDDEN", "NOTSHARED", "OUTROOM"] as const;
type Name = (typeof NAMES)[number];
const OWNER: Record<Name, string> = { LEAD: LEAD_OWNER, OWN: REQUESTER, SHARED: PEER_OWNER, HIDDEN: LEAD_OWNER, NOTSHARED: PEER_OWNER, OUTROOM: PEER_OWNER, SHARED2: PEER_OWNER };
type Step = { tool: "call" | "list" | "find" | "describe" | "send_input" | "submit" | "ask"; args: Record<string, unknown> | ((results: string[]) => Record<string, unknown>) };
const marker = (n: Name) => `AGENT-${n}-MARK`;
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
const callIdOf = (results: string[]): string => /"call_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "")![1]!;

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-delegated-")));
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
  const requests = new Map<Name, llmGateway.ModelRequest[]>();
  const hold: Partial<Record<Name, "block">> = {};
  const released = new Set<Name>();
  const nameOfId = (id: string) => NAMES.find(n => agents[n].agentId === id)!;
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) { yield { kind: "model.content.delta", payload: { delta: delivery } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      const text = JSON.stringify(request.messages);
      const name = NAMES.find(n => text.includes(marker(n)));
      if (name === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      requests.set(name, [...(requests.get(name) ?? []), request]);
      if (hold[name] === "block") { for (let i = 0; i < 400 && !released.has(name) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25); }
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const step = scripts[name]?.[results.length];
      if (!step) { yield { kind: "model.content.delta", payload: { delta: finals[name] ?? "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      const names = request.tool_schemas.map(schemaName);
      const wanted = step.tool === "ask" ? "ask_user_question" : names.find(n => flat(n) === `agentcall${step.tool.replace(/_/g, "")}`);
      expect(wanted).toBeDefined();
      yield* toolCall(wanted!, typeof step.args === "function" ? step.args(results) : step.args, `call-${name}-${results.length}`);
    },
  };
  let host: RuntimeHost | null = null;
  // Mutable account state the production callable set reads at every call. `granted` is what the Workbench share table says the
  // requester's Groups received (it includes the requester's own shared Agent, as the real query does); `usable` is resolver.list.
  const state = {
    roomMembers: new Set<Name>(["LEAD", "OWN", "SHARED"]), roomHumans: new Set<string>([REQUESTER]),
    granted: new Set<Name>(["LEAD", "OWN", "SHARED", "SHARED2"]),
    usable: new Set<Name>(["LEAD", "OWN", "NOTSHARED", "OUTROOM"]),
    leadOwnerUsable: new Set<Name>(["LEAD", "HIDDEN", "OWN", "SHARED", "NOTSHARED", "OUTROOM"]),
    forgeOwn: false, consented: new Set<Name>(), consentRevision: 1, forgeConsult: false, revision: 1, plugins: ["example"] as string[], limits: { maxChildrenPerTask: 3, maxDepth: 3 },
  };
  const refOf = (n: Name) => ({ ownerAccountId: OWNER[n], agentId: agents[n].agentId });
  const row = (n: Name) => ({ ...refOf(n), revision: agents[n].revision, name: n, enabled: true, kind: "local", pzoneAccess: "private", serviceProfile: { intro: `${n} agent` },
    a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: 300, ownerDisplayName: "Owner" });
  const catalog = { get: (ref: { ownerAccountId: string; agentId: string }) => { const n = NAMES.find(x => agents[x].agentId === ref.agentId); return n === undefined ? null : row(n) as never; } };
  const accounts = {
    workbenchAgentsGrantedTo: (id: string) => id === REQUESTER ? [...state.granted].map(refOf) : [],
    workbenchShareFor: (id: string, ref: { ownerAccountId: string; agentId: string }) => id === REQUESTER && state.granted.has(nameOfId(ref.agentId)) ? { pluginIds: [...state.plugins].sort(), revision: state.revision } : null,
  };
  const callableOf = (_viewer: string, v: PersonalAgentView): CallableAgent => ({ ownerAccountId: v.ownerAccountId, agentId: v.agentId, revision: v.revision, name: v.name, summary: `${v.name} agent`, kind: "local", maxTaskRuntimeSeconds: 300 });
  const roomDelegation = (n: Name, requester: string): ChildDelegation => ({ conversationId: `roomchild:${ROOM}:${requester}:${OWNER[n]}:${agents[n].agentId}`, installationId: `wbroom:${n}`, pluginIds: state.plugins, shareRevision: state.revision });
  const listFor = (requester: string): PersonalAgentView[] => NAMES.filter(n => (requester === REQUESTER ? state.usable : state.leadOwnerUsable).has(n)).map(n => personalAgentView(row(n) as never));
  const seenForRequester: string[] = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, callLimits: () => state.limits,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    workbenchConsult: {
      revision: (requesterId, lead, ownAgentId) => requesterId === REQUESTER && lead.agentId === agents.LEAD.agentId && state.consented.has(nameOfId(ownAgentId)) ? state.consentRevision : null,
      count: (requesterId, lead) => requesterId === REQUESTER && lead.agentId === agents.LEAD.agentId ? state.consented.size : 0,
    },
    isWorkbenchShareLive: (request, delegation) => {
      const n = nameOfId(request.agent.agentId), conversation = request.source.conversationId;
      if (conversation.startsWith("roomtask:") || conversation.startsWith("roomchild:")) return state.roomHumans.has(delegation.requester.subjectId) && state.roomMembers.has(n) && delegation.shareRevision === state.revision;
      const share = accounts.workbenchShareFor(delegation.requester.subjectId, request.agent);
      return share !== null && share.revision === delegation.shareRevision;
    },
    agentCalls: {
      callableAgents: (userId) => { seenForRequester.push(userId); return listFor(userId).map(v => callableOf(userId, v)); },
      delegatedCallables: (requesterId, surface, lead) => [...delegatedCallableAgents({
        sharedPeers: id => sharedAgentsOf(accounts, catalog, id).flatMap(({ ref, row: r }) => { const d = sharedChildDelegation(accounts, id, ref); return d === null ? [] : [{ view: personalAgentView(r), delegation: d }]; }),
        roomPeers: (roomId, id) => roomId === ROOM && state.roomHumans.has(id) ? [...state.roomMembers].map(n => ({ view: personalAgentView(row(n) as never), delegation: roomDelegation(n, id) })) : [],
        consultPeers: (id, leadRef) => id === REQUESTER && leadRef.agentId === agents.LEAD.agentId
          ? [...state.consented].map(n => ({ view: personalAgentView(row(n) as never), consult: { conversationId: consultConversationId(id, leadRef), consentRevision: state.consentRevision } })) : [],
        callableOf,
      }, requesterId, surface, lead),
      // A forged directory entry carrying the consult marker while no consent holds: the host must refuse it when it starts the child.
      ...(state.forgeConsult ? [{ ...callableOf(requesterId, personalAgentView(row("OWN") as never)), consult: { conversationId: consultConversationId(requesterId, lead), consentRevision: 1 } }] : []),
      // A forged directory entry for the requester's own Agent, with no delegation: it must still never start an ordinary personal task.
      ...(state.forgeOwn ? [callableOf(requesterId, personalAgentView(row("OWN") as never))] : [])],
    },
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
  cleanups.push(() => { for (const n of NAMES) released.add(n); }, () => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());

  /** Opens LEAD the way the coordinator does: under its owner's account with the account_share delegation, requester = REQUESTER. */
  const startLead = (kind: "room" | "shared", over: { conversationId?: string } = {}) => {
    const conversationId = over.conversationId ?? (kind === "room" ? `roomtask:${ROOM}:${REQUESTER}:${LEAD_OWNER}:${agents.LEAD.agentId}` : `shared:${REQUESTER}:${LEAD_OWNER}:${agents.LEAD.agentId}`);
    const delegation: TaskDelegation = { kind: "account_share", installationId: kind === "room" ? "wbroom:lead" : "wbshare:lead", pluginIds: state.plugins, shareRevision: state.revision,
      requester: { subjectKind: "account", subjectId: REQUESTER, displayName: "Requester" } };
    return service.admitChannelTask(LEAD_OWNER, {
      source: { provider: "workbench", connectionScope: `workbench:c:${REQUESTER}`, conversationId, messageId: randomUUID() },
      agent: { ownerAccountId: LEAD_OWNER, agentId: agents.LEAD.agentId, revision: agents.LEAD.revision },
      input: "Task for lead", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, idempotencyKey: randomUUID(), delegation,
    });
  };
  const until = async (owner: string, id: string, pick: (v: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 1200; i += 1) { const v = await service.task(owner, id); if (pick(v)) return v; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(owner, id)).status);
  };
  const results = (n: Name): string[] => (requests.get(n) ?? []).at(-1)?.messages.filter(m => m.role === "tool").map(m => String(m.content)) ?? [];
  const calls = (parentId: string, user = REQUESTER) => side.collaboration().listByParent(user, parentId);
  const target = (n: Name) => ({ agent_id: agents[n].agentId, owner_account_id: OWNER[n] });
  return { root, registry, service, side, agents, state, scripts, finals, requests, hold, released, startLead, until, results, calls, target, seenForRequester, nameOfId };
}
type F = Awaited<ReturnType<typeof fixture>>;
const toolNames = (f: F, n: Name) => (f.requests.get(n)?.[0]?.tool_schemas ?? []).map(schemaName);

test("a shared-Agent lead gets the agent_call tools, lists only the requester's reachable set and never itself", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "list", args: {} }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  expect(toolNames(f, "LEAD").some(n => flat(n) === "agentcalllist")).toBe(true);
  const listed = (JSON.parse(f.results("LEAD")[0]!) as { output: { targets: Array<{ name: string }> } }).output;
  // The group-shared list minus the lead: SHARED is NOT in the requester's resolver.list and is still listed; the requester's own OWN is
  // never in the group-shared list; HIDDEN (lead owner's only) and NOTSHARED (admin grant, no Workbench share) are absent.
  expect(f.state.usable.has("SHARED")).toBe(false);
  expect(listed.targets.map(t => t.name).sort()).toEqual(["SHARED", "SHARED2"]);
  expect(f.seenForRequester).toEqual([]);
}, 60_000);


function parseEnvelope(f: F, user: string, id: string) {
  const request = (f.side as unknown as { readRequest(user: string, id: string): { teamContext: string | null } }).readRequest(user, id);
  return JSON.parse(request.teamContext!) as { team: unknown; delegation?: Record<string, unknown> };
}
const leadRef = (f: F) => ({ ownerAccountId: LEAD_OWNER, agentId: f.agents.LEAD.agentId });
const runLead = async (f: F) => {
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => ["completed", "failed", "cancelled"].includes(v.status));
  return lead.request.requestId;
};

test("with the requester's consent the lead lists, finds, describes and calls the requester's own Agent, which runs as their read-only consult task", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "list", args: {} }, { tool: "find", args: { query: "own agent" } }, { tool: "describe", args: { target: f.target("OWN") } },
    { tool: "call", args: { target: f.target("OWN"), message: "What do my notes say?" } }];
  f.finals.OWN = "OWN-ANSWER"; f.finals.LEAD = "LEAD-DONE";
  const leadId = await runLead(f);
  const r = f.results("LEAD");
  expect((JSON.parse(r[0]!) as { output: { targets: Array<{ name: string }> } }).output.targets.map(t => t.name).sort()).toEqual(["OWN", "SHARED", "SHARED2"]);
  expect(r[1]).toContain('"OWN"');
  expect(r[2]).not.toContain("agent_call_not_permitted");
  expect(r[3]).toContain("OWN-ANSWER");
  expect(f.calls(leadId, LEAD_OWNER)).toEqual([]);
  const [record] = f.calls(leadId);
  expect(record).toMatchObject({ userId: REQUESTER, state: "completed", resultText: "OWN-ANSWER", targetOwnerAccountId: REQUESTER, targetAgentId: f.agents.OWN.agentId });
  // The child is the requester's own task: their store, the consult id, the consent revision, no team, nothing of the lead's.
  const child = await f.service.task(REQUESTER, record!.childRequestId!);
  expect(child.request.userId).toBe(REQUESTER);
  expect(child.request.source.provider).toBe("workbench");
  expect(child.request.source.conversationId).toBe(`consult:${REQUESTER}:${LEAD_OWNER}:${encodeURIComponent(f.agents.LEAD.agentId)}`);
  const envelope = parseEnvelope(f, REQUESTER, record!.childRequestId!);
  expect(envelope.team).toBeNull();
  expect(envelope.delegation).toMatchObject({ kind: "own_consult", pluginIds: [], shareRevision: 1, requester: { subjectKind: "account", subjectId: REQUESTER } });
  expect((await f.service.tasks(REQUESTER, 50)).map(t => t.request.requestId)).toContain(record!.childRequestId!);
  expect((await f.service.tasks(LEAD_OWNER, 50)).map(t => t.request.requestId)).not.toContain(record!.childRequestId!);
  await expect(f.service.task(LEAD_OWNER, record!.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // It cannot dispatch, and it is told it is read-only and answering another Agent.
  expect(toolNames(f, "OWN").some(n => flat(n).startsWith("agentcall"))).toBe(false);
  const brief = JSON.stringify(f.requests.get("OWN")![0]!.messages);
  expect(brief).toContain("只读");
  expect(brief).not.toContain("Task for lead");
  expect(brief).not.toContain("AGENT-LEAD-MARK");
  // The lead learns of the consent in one sentence; without a consent it would not (see the next test).
  expect(JSON.stringify(f.requests.get("LEAD")![0]!.messages)).toContain("发起人另外同意你通过 agent_call 咨询");
}, 60_000);

test("without a consent the lead's instructions say nothing of the requester's Agents and the call is refused", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "x" } }];
  await runLead(f);
  expect(f.results("LEAD")[0]).toContain("agent_call_not_permitted");
  expect(JSON.stringify(f.requests.get("LEAD")![0]!.messages)).not.toContain("发起人另外同意你通过 agent_call 咨询");
  expect(await f.service.tasks(REQUESTER, 50)).toEqual([]);
}, 60_000);

test("the requester's own Agents are in the set only for the requester, only on the group-shared surface and only for the lead they consented", () => {
  const view = (agentId: string, owner: string) => ({ ownerAccountId: owner, agentId, revision: 1, name: agentId, kind: "local" } as unknown as PersonalAgentView);
  const consult = { conversationId: "consult:x", consentRevision: 1 };
  const deps = {
    sharedPeers: () => [], roomPeers: () => [],
    consultPeers: (id: string, lead: { agentId: string }) => id === REQUESTER && lead.agentId === "lead" ? [{ view: view("mine", REQUESTER), consult }, { view: view("foreign", PEER_OWNER), consult }] : [],
    callableOf: (_id: string, v: PersonalAgentView): CallableAgent => ({ ownerAccountId: v.ownerAccountId, agentId: v.agentId, revision: 1, name: v.name, summary: "", maxTaskRuntimeSeconds: null }),
  };
  const lead = { ownerAccountId: LEAD_OWNER, agentId: "lead" };
  // An entry that is not the requester's own is dropped even if a host bug offered it.
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "shared" }, lead).map(a => [a.agentId, a.consult?.conversationId])).toEqual([["mine", "consult:x"]]);
  expect(delegatedCallableAgents(deps, PEER_OWNER, { kind: "shared" }, lead)).toEqual([]);
  expect(delegatedCallableAgents(deps, LEAD_OWNER, { kind: "shared" }, lead)).toEqual([]);
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "shared" }, { ownerAccountId: LEAD_OWNER, agentId: "other" })).toEqual([]);
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "shared", nested: true }, lead)).toEqual([]);
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "room", roomId: ROOM }, lead)).toEqual([]);
});

test("a forged consult entry without a live consent is refused when the child would start: nothing is admitted", async () => {
  const f = await fixture();
  f.state.forgeConsult = true;
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "pull my private data" } }];
  const leadId = await runLead(f);
  expect(f.results("LEAD")[0]).toContain("failed");
  expect(f.calls(leadId).map(c => c.state)).toEqual(["failed"]);
  expect(await f.service.tasks(REQUESTER, 50)).toEqual([]);
}, 60_000);

test("a consent withdrawn between two calls refuses the second at once", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "first" } },
    { tool: "call", args: () => { f.state.consented.delete("OWN"); return { target: f.target("OWN"), message: "second" }; } }];
  f.finals.OWN = "OWN-ANSWER";
  const leadId = await runLead(f);
  const r = f.results("LEAD");
  expect(r[0]).toContain("OWN-ANSWER");
  expect(r[1]).toContain("agent_call_not_permitted");
  expect(f.calls(leadId)).toHaveLength(1);
}, 60_000);

test("a consent withdrawn while the Agent is running cancels it and its call", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "long" } }];
  f.hold.OWN = "block";
  const lead = await f.startLead("shared");
  const leadId = lead.request.requestId;
  let record = f.calls(leadId)[0];
  for (let i = 0; i < 400 && (record === undefined || record.state !== "running"); i += 1) { await Bun.sleep(25); record = f.calls(leadId)[0]; }
  expect(record?.state).toBe("running");
  const childId = record!.childRequestId!;
  await f.until(REQUESTER, childId, v => v.status === "running");
  // Another Agent staying allowed does not save this one; a different lead's consents are not touched.
  expect(await f.service.cancelConsultedRuns(REQUESTER, { ownerAccountId: LEAD_OWNER, agentId: "someone-else" }, new Set())).toBe(0);
  expect(await f.service.cancelConsultedRuns(REQUESTER, leadRef(f), new Set([f.agents.OWN.agentId]))).toBe(0);
  f.state.consented.delete("OWN");
  expect(await f.service.cancelConsultedRuns(REQUESTER, leadRef(f), new Set())).toBe(1);
  await f.until(REQUESTER, childId, v => v.status === "cancelled");
  for (let i = 0; i < 400 && f.calls(leadId)[0]!.state !== "cancelled"; i += 1) await Bun.sleep(25);
  expect(f.calls(leadId)[0]!.state).toBe("cancelled");
  f.released.add("OWN"); f.released.add("LEAD");
}, 60_000);

test("a consulted Agent that is stopped by a withdrawn consent does not complete even if the cancel never arrives", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "long" } }];
  f.hold.OWN = "block";
  const lead = await f.startLead("shared");
  let record = f.calls(lead.request.requestId)[0];
  for (let i = 0; i < 400 && (record === undefined || record.state !== "running"); i += 1) { await Bun.sleep(25); record = f.calls(lead.request.requestId)[0]; }
  const childId = record!.childRequestId!;
  await f.until(REQUESTER, childId, v => v.status === "running");
  f.state.consented.delete("OWN");
  f.released.add("OWN");
  const settled = await f.until(REQUESTER, childId, v => ["completed", "failed", "cancelled"].includes(v.status));
  expect(settled.status).not.toBe("completed");
  f.released.add("LEAD");
}, 60_000);

test("the consulted Agent's question reaches the lead as input_required and the lead's send_input reaches it", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "need info" } },
    { tool: "send_input", args: (r: string[]) => ({ call_id: callIdOf(r), message: "Project Orion" }) }];
  f.scripts.OWN = [{ tool: "ask", args: { prompt: "Which project?" } }];
  f.finals.OWN = "OWN-ANSWER"; f.finals.LEAD = "LEAD-DONE";
  const leadId = await runLead(f);
  const r = f.results("LEAD");
  expect(r[0]).toContain("input_required");
  expect(r[0]).toContain("Which project?");
  expect(r[1]).toContain("OWN-ANSWER");
  expect(f.calls(leadId)[0]).toMatchObject({ state: "completed", userId: REQUESTER });
  // No approval was raised to anyone: the only holds a consulted run can reach are questions to its lead.
  expect(await f.service.tasks(REQUESTER, 50).then(list => list.every(t => t.status !== "waiting_for_approval"))).toBe(true);
}, 60_000);

test("revoking the share mid-run still ends the lead and starts no consulted Agent", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: () => { f.state.revision = 2; return { target: f.target("OWN"), message: "late" }; } }];
  const leadId = await runLead(f);
  expect(f.calls(leadId)).toEqual([]);
  expect(await f.service.tasks(REQUESTER, 50)).toEqual([]);
}, 60_000);

test("a share that changed after the consulted Agent was admitted ends it even though the consent still lists the Agent", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "long" } }];
  f.hold.OWN = "block";
  const lead = await f.startLead("shared");
  let record = f.calls(lead.request.requestId)[0];
  for (let i = 0; i < 400 && (record === undefined || record.state !== "running"); i += 1) { await Bun.sleep(25); record = f.calls(lead.request.requestId)[0]; }
  const childId = record!.childRequestId!;
  await f.until(REQUESTER, childId, v => v.status === "running");
  f.state.consentRevision = 2; // the share (and so the revision the child stands on) moved; the Agent is still consented
  f.released.add("OWN");
  const settled = await f.until(REQUESTER, childId, v => ["completed", "failed", "cancelled"].includes(v.status));
  expect(settled.status).not.toBe("completed");
  f.released.add("LEAD");
}, 60_000);

test("the self-context section of a consulted Agent says it is read-only and answering another Agent", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "q" } }];
  await runLead(f);
  const texts = f.requests.get("OWN")![0]!.messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content));
  const self = texts.find(t => t.includes("关于你自己\n"))!;
  expect(self).toBeDefined();
  // The consult statement sits inside the self-context section itself, not only in the separate instruction sentence.
  const afterSelf = self.slice(self.indexOf("关于你自己\n"));
  expect(afterSelf.slice(0, afterSelf.indexOf("在用户同意下转来的问题") + 20)).not.toContain("本轮插件");
  expect(afterSelf).toContain("在用户同意下转来的问题");
}, 60_000);

test("a consulted own Agent shows in the requester's shared conversation flagged own, and the requester can cancel it", async () => {
  const f = await fixture();
  f.state.consented.add("OWN");
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "What do my notes say?" } }];
  f.hold.OWN = "block";
  const lead = await f.startLead("shared");
  const leadId = lead.request.requestId;
  let record = f.calls(leadId)[0];
  for (let i = 0; i < 400 && (record === undefined || record.state !== "running"); i += 1) { await Bun.sleep(25); record = f.calls(leadId)[0]; }
  expect(record?.state).toBe("running");
  const conversation = `shared:${REQUESTER}:${LEAD_OWNER}:${f.agents.LEAD.agentId}`;
  const deps = { service: f.service, catalog: { get: (ref: { ownerAccountId: string; agentId: string }) => ({ name: ref.agentId === f.agents.OWN.agentId ? "OWN" : "Agent", ownerDisplayName: "Owner", enabled: true, kind: "local" }) as never },
    rooms: { isMember: () => false }, sharing: { available: () => true } };
  const command = (accountId: string, action: "activity" | "activity_cancel" = "activity") => ({ action, accountId, connectionId: "c", conversationId: conversation, callId: record!.callId });
  const listed = (await runActivityCommand(deps, command(REQUESTER)) as { calls: Array<Record<string, unknown>> }).calls;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ callId: record!.callId, taskId: leadId, own: true, canCancel: true, targetName: "OWN", brief: "What do my notes say?" });
  await expect(runActivityCommand(deps, command(LEAD_OWNER))).rejects.toMatchObject({ status: 404 });
  await expect(runActivityCommand(deps, command(LEAD_OWNER, "activity_cancel"))).rejects.toMatchObject({ status: 404 });
  const cancelled = await runActivityCommand(deps, command(REQUESTER, "activity_cancel")) as { call: { state: string; own?: boolean } };
  expect(cancelled.call.own).toBe(true);
  await f.until(REQUESTER, record!.childRequestId!, v => v.status === "cancelled");
  for (let i = 0; i < 400 && f.calls(leadId)[0]!.state !== "cancelled"; i += 1) await Bun.sleep(25);
  expect(f.calls(leadId)[0]!.state).toBe("cancelled");
  f.released.add("OWN"); f.released.add("LEAD");
}, 60_000);
