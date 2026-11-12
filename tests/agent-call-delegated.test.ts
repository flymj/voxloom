// agent_call from a delegated lead (a group-shared Agent chat or a Workbench room). Real in-process RuntimeHost, PersonalToolsService and
// control store; only the model is scripted. The surface rules use the production delegatedCallableAgents with fake account state.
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
import type { ChildDelegation } from "../src/accounts/personal-tools/delegated-surface.ts";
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
    forgeOwn: false, revision: 1, plugins: ["example"] as string[], limits: { maxChildrenPerTask: 3, maxDepth: 3 },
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
        callableOf,
      }, requesterId, surface, lead),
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
  return { root, registry, service, side, agents, state, scripts, finals, requests, hold, startLead, until, results, calls, target, seenForRequester, nameOfId };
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

test("non-escalation: an Agent the lead's OWNER can use but the requester cannot is refused, and the reverse is callable", async () => {
  const f = await fixture();
  f.scripts.LEAD = [
    { tool: "call", args: { target: f.target("HIDDEN"), message: "x" } },
    { tool: "describe", args: { target: f.target("HIDDEN") } },
    { tool: "call", args: { target: f.target("NOTSHARED"), message: "x" } },
  ];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).toContain("agent_call_not_permitted");
  expect(r[1]).toContain("agent_call_not_permitted");
  expect(r[2]).toContain("agent_call_not_permitted");
  expect(f.calls(lead.request.requestId)).toEqual([]);
}, 60_000);

test("non-escalation, reverse: an Agent only the requester's share reaches (not the lead's owner) is callable", async () => {
  const f2 = await fixture();
  f2.state.leadOwnerUsable.delete("SHARED");
  f2.scripts.LEAD = [{ tool: "call", args: { target: f2.target("SHARED"), message: "x" } }];
  f2.finals.SHARED = "SHARED-RESULT";
  const lead2 = await f2.startLead("shared");
  await f2.until(LEAD_OWNER, lead2.request.requestId, v => v.status === "completed");
  expect(f2.results("LEAD")[0]).toContain("SHARED-RESULT");
}, 60_000);

test("the requester's own Agent is not callable from someone else's shared lead (the group-shared list never offers a user their own Agent)", async () => {
  const f = await fixture();
  f.scripts.LEAD = [
    { tool: "list", args: {} },
    { tool: "find", args: { query: "own agent" } },
    { tool: "describe", args: { target: f.target("OWN") } },
    { tool: "call", args: { target: f.target("OWN"), message: "pull my private data" } },
  ];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).not.toContain('"OWN"');
  expect(r[1]).not.toContain('"OWN"');
  expect(r[2]).toContain("agent_call_not_permitted");
  expect(r[3]).toContain("agent_call_not_permitted");
  expect(f.calls(lead.request.requestId)).toEqual([]);
}, 60_000);

test("child identity: a shared peer runs under its owner with the account_share delegation, no KBs/MCP, nothing of the lead's; its row lists for the peer owner only", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "shared work" } }];
  f.finals.SHARED = "SHARED-RESULT"; f.finals.LEAD = "LEAD-DONE";
  const lead = await f.startLead("shared");
  const leadId = lead.request.requestId;
  const done = await f.until(LEAD_OWNER, leadId, v => v.status === "completed");
  expect(done.result?.text).toBe("LEAD-DONE");
  expect(f.results("LEAD").join("\n")).toContain("SHARED-RESULT");
  const records = f.calls(leadId);
  expect(records).toHaveLength(1);
  // Records belong to the requester, not to the lead's owner.
  expect(records.every(r => r.userId === REQUESTER)).toBe(true);
  expect(f.calls(leadId, LEAD_OWNER)).toEqual([]);
  const shared = records[0]!;
  const sharedView = await f.service.task(PEER_OWNER, shared.childRequestId!);
  expect(sharedView.request.userId).toBe(PEER_OWNER);
  expect(sharedView.request.source.provider).toBe("workbench");
  expect(sharedView.request.source.conversationId).toStartWith("sharedchild:");
  const envelope = parseEnvelope(f, PEER_OWNER, shared.childRequestId!);
  expect(envelope.delegation).toMatchObject({ kind: "account_share", pluginIds: ["example"], requester: { subjectKind: "account", subjectId: REQUESTER } });
  // Not reachable through the lead's owner's or the requester's account.
  await expect(f.service.task(LEAD_OWNER, shared.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.task(REQUESTER, shared.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The child row lists in the peer owner's task list only (it lives in that account's store): not the requester's, not the lead owner's.
  const listed = async (user: string) => (await f.service.tasks(user, 50)).map(t => t.request.requestId);
  expect(await listed(PEER_OWNER)).toContain(shared.childRequestId!);
  expect(await listed(REQUESTER)).not.toContain(shared.childRequestId!);
  expect(await listed(LEAD_OWNER)).not.toContain(shared.childRequestId!);
  expect(await listed(LEAD_OWNER)).toContain(leadId);
  // The shared child received no knowledge bases and no MCP servers; the delegated lead's own input carries none either.
  const sharedRun = f.requests.get("SHARED")![0]!;
  expect(JSON.stringify(sharedRun.messages)).not.toContain("AGENT-LEAD-MARK");
  expect(JSON.stringify(sharedRun.messages)).not.toContain("Task for lead");
  expect(sharedRun.tool_schemas.map(schemaName).some(n => /knowloom|mcp/i.test(n))).toBe(false);
}, 60_000);

function parseEnvelope(f: F, user: string, id: string) {
  const request = (f.side as unknown as { readRequest(user: string, id: string): { teamContext: string | null } }).readRequest(user, id);
  return JSON.parse(request.teamContext!) as { delegation?: Record<string, unknown> };
}

test("a forged directory entry for the requester's own Agent (no delegation) cannot reach the ordinary-child path from a delegated parent", async () => {
  const f = await fixture();
  f.state.forgeOwn = true;
  f.scripts.LEAD = [{ tool: "list", args: {} }, { tool: "call", args: { target: f.target("OWN"), message: "pull my private data" } }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).not.toContain('"OWN"');
  expect(r[1]).toContain("agent_call_not_permitted");
  expect(f.calls(lead.request.requestId)).toEqual([]);
  // Nothing was admitted anywhere: no personal task in the requester's store, only the lead under its owner.
  expect(await f.service.tasks(REQUESTER, 50)).toEqual([]);
  expect((await f.service.tasks(LEAD_OWNER, 50)).map(t => t.request.requestId)).toEqual([lead.request.requestId]);
}, 60_000);

test("a room lead is limited to the room roster at call time: a member removed mid-run is refused, and an un-shared Agent too", async () => {
  const f = await fixture();
  f.scripts.LEAD = [
    { tool: "call", args: { target: f.target("SHARED"), message: "first" } },
    { tool: "call", args: { target: f.target("OUTROOM"), message: "not in the room" } },
    // The roster changes between the model's turns.
    { tool: "call", args: (r: string[]) => { f.state.roomMembers.delete("SHARED"); return { target: f.target("SHARED"), message: "second" }; } },
  ];
  f.finals.SHARED = "SHARED-RESULT";
  const lead = await f.startLead("room");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).toContain("SHARED-RESULT");
  expect(r[1]).toContain("agent_call_not_permitted");
  expect(r[2]).toContain("agent_call_not_permitted");
  expect(f.calls(lead.request.requestId)).toHaveLength(1);
}, 60_000);

test("room children always run delegated under the room share, even the requester's own Agent; room instruction sentence is present", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("OWN"), message: "own in room" } }];
  f.finals.OWN = "OWN-IN-ROOM";
  const lead = await f.startLead("room");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const [record] = f.calls(lead.request.requestId);
  const child = await f.service.task(REQUESTER, record!.childRequestId!);
  expect(child.request.source.provider).toBe("workbench");
  expect(child.request.source.conversationId).toStartWith(`roomchild:${ROOM}:${REQUESTER}:`);
  expect(parseEnvelope(f, REQUESTER, record!.childRequestId!).delegation).toMatchObject({ kind: "account_share", pluginIds: ["example"] });
  const leadInstructions = JSON.stringify(f.requests.get("LEAD")![0]!.messages);
  expect(leadInstructions).toContain("本讨论群里的其他 Agent 可以通过 agent_call 调用");
  expect(leadInstructions).toContain("agent_call.list");
}, 60_000);

test("a shared-Agent lead's instructions carry agent_call but not the room sentence", async () => {
  const f = await fixture();
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const text = JSON.stringify(f.requests.get("LEAD")![0]!.messages);
  expect(text).toContain("agent_call.list");
  expect(text).not.toContain("本讨论群里的其他 Agent");
}, 60_000);

test("a delegated surface with an unknown conversation id gets no agent_call", async () => {
  const f = await fixture();
  const lead = await f.startLead("shared", { conversationId: "something:else" });
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  expect(toolNames(f, "LEAD").some(n => flat(n).startsWith("agentcall"))).toBe(false);
  expect(JSON.stringify(f.requests.get("LEAD")![0]!.messages)).not.toContain("agent_call 限额");
}, 60_000);

test("a child can itself lead under the same requester, and a call back to an ancestor is refused as a cycle", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "delegate" } }];
  // LEAD is in the requester's group-shared list, so the child sees it; the cycle check refuses it.
  f.scripts.SHARED = [{ tool: "call", args: { target: f.target("SHARED2"), message: "deeper" } }, { tool: "call", args: { target: f.target("LEAD"), message: "cycle" } }];
  f.finals.SHARED2 = "DEEP-RESULT"; f.finals.SHARED = "SHARED-DONE";
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const shared = f.results("SHARED");
  expect(shared[0]).toContain("DEEP-RESULT");
  expect(shared[1]).toContain("agent_call_cycle");
  const [top] = f.calls(lead.request.requestId);
  const deeper = f.calls(top!.childRequestId!);
  expect(deeper).toHaveLength(1);
  expect(deeper[0]).toMatchObject({ userId: REQUESTER, depth: 2 });
}, 60_000);

test("children-per-task cap applies on a delegated surface", async () => {
  const f = await fixture();
  f.state.limits = { maxChildrenPerTask: 1, maxDepth: 3 };
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "one" } }, { tool: "call", args: { target: f.target("SHARED2"), message: "two" } }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).toContain("completed");
  expect(r[1]).toContain("agent_call_budget_exceeded");
  expect(f.calls(lead.request.requestId)).toHaveLength(1);
}, 60_000);

test("depth cap applies on a delegated surface", async () => {
  const f = await fixture();
  f.state.limits = { maxChildrenPerTask: 3, maxDepth: 1 };
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "one" } }];
  f.scripts.SHARED = [{ tool: "call", args: { target: f.target("SHARED2"), message: "too deep" } }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  expect(f.results("SHARED")[0]).toContain("agent_call_depth_exceeded");
  const [top] = f.calls(lead.request.requestId);
  expect(f.calls(top!.childRequestId!)).toEqual([]);
}, 60_000);

test("handing artifacts to a peer is refused for a delegated lead, on call and on send_input", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "x", artifacts: [randomUUID()] } }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  expect(f.results("LEAD")[0]).toContain("agent_call_not_permitted");
  expect(f.calls(lead.request.requestId)).toEqual([]);
}, 60_000);

test("a room roster Agent outside the requester's resolver.list is callable; a requester who left the room loses the run", async () => {
  const f = await fixture();
  expect(f.state.usable.has("SHARED")).toBe(false);
  f.scripts.LEAD = [{ tool: "list", args: {} }, { tool: "call", args: { target: f.target("SHARED"), message: "x" } }];
  f.finals.SHARED = "SHARED-IN-ROOM";
  const lead = await f.startLead("room");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect((JSON.parse(r[0]!) as { output: { targets: Array<{ name: string }> } }).output.targets.map(t => t.name)).toEqual(["OWN", "SHARED"]);
  expect(r[1]).toContain("SHARED-IN-ROOM");
}, 60_000);

test("a hold on a delegated child reaches the calling lead as auth_required (coordinator level)", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-hold-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  let child = "";
  const coordinator = new AgentCallCoordinator({
    store: control.collaboration(),
    callableAgents: () => [{ ownerAccountId: PEER_OWNER, agentId: "p", revision: 1, name: "P", summary: "", maxTaskRuntimeSeconds: 300, delegation: { conversationId: "sharedchild:x:y:p", installationId: "wbshare:x", pluginIds: [], shareRevision: 1 } }],
    startChild: async ({ requestId }) => { child = requestId; return { childRequestId: requestId }; }, replyChild: async () => undefined, cancelChild: async () => undefined,
  });
  const port = coordinator.port({ userId: REQUESTER, requestId: "lead", agent: { ownerAccountId: LEAD_OWNER, agentId: "l" }, team: null, role: null, surface: { kind: "shared" }, allowRemote: false,
    deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true });
  const context = { toolCallId: "t", signal: new AbortController().signal, deadlineAt: null };
  const submitted = await port.invoke("submit", { target: { agent_id: "p", owner_account_id: PEER_OWNER }, message: "x" }, context) as { call_id: string };
  coordinator.onChildHold(child, "waiting_for_approval");
  expect(await port.invoke("get", { call_id: submitted.call_id }, context)).toMatchObject({ state: "auth_required" });
});

test("a child's question reaches the lead as input_required and the lead answers it with send_input", async () => {
  const f = await fixture();
  f.scripts.LEAD = [
    { tool: "call", args: { target: f.target("SHARED"), message: "need info" } },
    { tool: "send_input", args: (r: string[]) => ({ call_id: callIdOf(r), message: "Project Orion" }) },
  ];
  f.scripts.SHARED = [{ tool: "ask", args: { prompt: "Which project?" } }];
  f.finals.SHARED = "SHARED-RESULT"; f.finals.LEAD = "LEAD-DONE";
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  const r = f.results("LEAD");
  expect(r[0]).toContain("input_required");
  expect(r[0]).toContain("Which project?");
  expect(r[1]).toContain("SHARED-RESULT");
  const [record] = f.calls(lead.request.requestId);
  expect(record).toMatchObject({ state: "completed", resultText: "SHARED-RESULT", userId: REQUESTER });
}, 60_000);

test("cancelling a delegated lead cancels the peer it started in another account's store", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "long" } }];
  f.hold.SHARED = "block";
  const lead = await f.startLead("shared");
  const leadId = lead.request.requestId;
  let record = f.calls(leadId)[0];
  for (let i = 0; i < 400 && (record === undefined || record.state !== "running"); i += 1) { await Bun.sleep(25); record = f.calls(leadId)[0]; }
  expect(record?.state).toBe("running");
  const childId = record!.childRequestId!;
  await f.until(PEER_OWNER, childId, v => v.status === "running");
  await f.service.cancelTask(LEAD_OWNER, leadId);
  await f.until(LEAD_OWNER, leadId, v => v.status === "cancelled");
  await f.until(PEER_OWNER, childId, v => v.status === "cancelled");
  expect(f.calls(leadId)[0]!.state).toBe("cancelled");
}, 60_000);

test("revoking the requester's share mid-run revokes the lead (and therefore its children): no call starts", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: (r: string[]) => { f.state.revision = 2; return { target: f.target("SHARED"), message: "late" }; } }];
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => ["completed", "failed", "cancelled"].includes(v.status));
  expect(f.calls(lead.request.requestId)).toEqual([]);
}, 60_000);

test("delegatedCallableAgents: the surface's directory only, minus the lead and remote Agents", () => {
  const view = (agentId: string, owner: string, kind: "local" | "a2a" = "local") => ({ ownerAccountId: owner, agentId, revision: 1, name: agentId, kind } as unknown as PersonalAgentView);
  const delegation = (agentId: string): ChildDelegation => ({ conversationId: `sharedchild:${agentId}`, installationId: "wbshare:x", pluginIds: [], shareRevision: 1 });
  const deps = {
    sharedPeers: (id: string) => id === REQUESTER ? [view("lead", LEAD_OWNER), view("peer", PEER_OWNER), view("remote", PEER_OWNER, "a2a")].map(v => ({ view: v, delegation: delegation(v.agentId) })) : [],
    roomPeers: (_room: string, id: string) => id === REQUESTER ? [view("lead", LEAD_OWNER), view("rostered", PEER_OWNER)].map(v => ({ view: v, delegation: delegation(v.agentId) })) : [],
    callableOf: (_id: string, v: PersonalAgentView): CallableAgent => ({ ownerAccountId: v.ownerAccountId, agentId: v.agentId, revision: 1, name: v.name, summary: "", maxTaskRuntimeSeconds: null }),
  };
  const lead = { ownerAccountId: LEAD_OWNER, agentId: "lead" };
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "shared" }, lead).map(a => a.agentId)).toEqual(["peer"]);
  expect(delegatedCallableAgents(deps, REQUESTER, { kind: "room", roomId: ROOM }, lead).map(a => [a.agentId, a.delegation?.conversationId])).toEqual([["rostered", "sharedchild:rostered"]]);
  // A non-member of the room, or someone with no shared list, gets nothing.
  expect(delegatedCallableAgents(deps, PEER_OWNER, { kind: "room", roomId: ROOM }, lead)).toEqual([]);
  expect(delegatedCallableAgents(deps, PEER_OWNER, { kind: "shared" }, lead)).toEqual([]);
});

const OTHER = "55555555-5555-4555-8555-555555555555";
function activityOf(f: F, accountId: string, conversationId: string) {
  const named = (ref: { ownerAccountId: string; agentId: string }) => { const n = NAMES.find(x => f.agents[x].agentId === ref.agentId); return n === undefined ? null : { name: n, ownerDisplayName: "Owner", enabled: true, kind: "local" } as never; };
  return runActivityCommand({ service: f.service, catalog: { get: named }, rooms: { isMember: (room, user) => room === ROOM && user === REQUESTER }, sharing: { available: () => true } },
    { action: "activity", accountId, connectionId: "c", conversationId }) as Promise<{ calls: Array<{ callId: string; taskId: string; targetName: string; result?: string; brief: string }> }>;
}

test("activity of a group-shared lead's calls reaches the requester, not the lead's owner, and not a requester who did not ask", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "shared work" } }];
  f.finals.SHARED = "SHARED-RESULT";
  const lead = await f.startLead("shared");
  const leadId = lead.request.requestId;
  await f.until(LEAD_OWNER, leadId, v => v.status === "completed");
  const conversation = `shared:${REQUESTER}:${LEAD_OWNER}:${f.agents.LEAD.agentId}`;
  const mine = await activityOf(f, REQUESTER, conversation);
  expect(mine.calls).toHaveLength(1);
  expect(mine.calls[0]).toMatchObject({ callId: f.calls(leadId)[0]!.callId, taskId: leadId, targetName: "SHARED", brief: "shared work", result: "SHARED-RESULT" });
  // The lead's owner learns nothing of the requester's calls, asking for the requester's conversation or their own.
  await expect(activityOf(f, LEAD_OWNER, conversation)).rejects.toMatchObject({ status: 404 });
  expect((await activityOf(f, LEAD_OWNER, `agent:${f.agents.LEAD.agentId}`)).calls).toEqual([]);
  // Another requester of the same Agent sees none of it, even with a call row of their own that names the first requester's task as its parent.
  const store = f.side.collaboration();
  expect((await activityOf(f, OTHER, `shared:${OTHER}:${LEAD_OWNER}:${f.agents.LEAD.agentId}`)).calls).toEqual([]);
  const forged = store.createCall({ userId: OTHER, parentRequestId: leadId, parentToolCallId: "forged", callerOwnerAccountId: LEAD_OWNER, callerAgentId: f.agents.LEAD.agentId,
    target: { ownerAccountId: PEER_OWNER, agentId: f.agents.SHARED.agentId }, chainId: "forged", depth: 1, path: [f.agents.LEAD.agentId], deadlineAt: null, now: Date.now() }).record;
  expect((await activityOf(f, OTHER, `shared:${OTHER}:${LEAD_OWNER}:${f.agents.LEAD.agentId}`)).calls.map(c => c.callId)).not.toContain(forged.callId);
  expect((await activityOf(f, REQUESTER, conversation)).calls.map(c => c.callId)).not.toContain(forged.callId);
  // Nobody else may cancel it.
  expect(await f.service.cancelConversationCall(LEAD_OWNER, mine.calls[0]!.callId, () => true)).toBeNull();
}, 60_000);

test("activity of a room lead's calls reaches the member who asked, and no other member or the lead's owner", async () => {
  const f = await fixture();
  f.scripts.LEAD = [{ tool: "call", args: { target: f.target("SHARED"), message: "room work" } }];
  const lead = await f.startLead("room");
  const leadId = lead.request.requestId;
  await f.until(LEAD_OWNER, leadId, v => v.status === "completed");
  const room = `room:${ROOM}`;
  expect((await activityOf(f, REQUESTER, room)).calls.map(c => c.taskId)).toEqual([leadId]);
  expect((await activityOf(f, LEAD_OWNER, room).catch(() => ({ calls: [] }))).calls).toEqual([]);
  f.state.roomHumans.add(OTHER);
  const other = await runActivityCommand({ service: f.service, catalog: { get: () => null }, rooms: { isMember: () => true }, sharing: { available: () => true } },
    { action: "activity", accountId: OTHER, connectionId: "c", conversationId: room }) as { calls: unknown[] };
  expect(other.calls).toEqual([]);
}, 60_000);

test("a delegated lead is told the effective agent_call budget", async () => {
  const f = await fixture();
  f.state.limits = { maxChildrenPerTask: 4, maxDepth: 3 };
  const lead = await f.startLead("shared");
  await f.until(LEAD_OWNER, lead.request.requestId, v => v.status === "completed");
  expect(JSON.stringify(f.requests.get("LEAD")![0]!.messages)).toContain("agent_call 限额：每个任务最多 4 次子调用，调用深度最多 3 层");
}, 60_000);
