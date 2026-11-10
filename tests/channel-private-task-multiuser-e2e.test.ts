import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
// M4: multi-user acceptance for DingTalk private tasks in `dedicated_executors` isolation mode. REAL: Dispatcher, ledger, ChannelTaskCoordinator with the
// REAL decideChannelAdmission, PrivateTaskDeliveryPump, PersonalToolsService, and one REAL agent-executor child per bound user
// (wired through `execution.executor.dedicated(userId)`). Fakes: the DingTalk adapter, the upstream model (scripted by a marker), the
// provider action driver (records which user each personal operation ran for). The executors share this test's OS uid
// (VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK), so this proves routing and logical isolation, NOT OS-level isolation.
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, chownSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import type { PersonalActionId } from "../src/accounts/personal-tools/model.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { decideChannelAdmission } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PrivateTaskDeliveryPump, createChannelDeliverySend } from "../src/dispatch/private-task-delivery.ts";
import { createLedgerIntakePort } from "../src/dispatch/private-task-intake.ts";
import type { ChannelEvent } from "../src/domain.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222", C = "33333333-3333-4333-8333-333333333333", E = "55555555-5555-4555-8555-555555555555";
const TENANT = "77777777-7777-4777-8777-777777777777";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-multiuser-9f8e7d6c5b4a39281716";
// Suite-level cleanup: the harness (and its executor children) is shared by every scenario below.
const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };
// Inventory persistent context leaves, retaining the account/Agent prefixes to prove separation.
const listing = (dir: string): string[] => {
  const root = join(dir, "workspaces", "accounts");
  const children = (path: string): string[] => { try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); } catch { return []; } };
  return children(root).flatMap(account => children(join(root, account, "agents")).flatMap(agent =>
    children(join(root, account, "agents", agent, "contexts")).map(context => join(account, "agents", agent, "contexts", context)))).sort();
};

type Step = "search" | "ask" | "create" | "hold";
/** Upstream script per marker found in the conversation text; the final answer is `Done <marker>`. */
function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { requests: [] as string[], deliveries: [] as string[] };
  // One gate per marker, so one held task can be released while another stays held.
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  const gateFor = (marker: string) => { let g = gates.get(marker); if (g === undefined) { let open!: () => void; g = { promise: new Promise<void>((r) => { open = r; }), open }; gates.set(marker, g); } return g; };
  const release = (marker: string) => gateFor(marker).open();
  cleanups.push(() => { for (const g of gates.values()) g.open(); });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const checkedAnswer = checkedDeliveryAnswer(body.messages, body.tools);
      if (checkedAnswer !== null) {
        log.deliveries.push(JSON.stringify(body.messages));
        const message = { role: "assistant", content: checkedAnswer };
        if (body.stream === false) return Response.json({ id: "delivery", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
        const chunk = { id: "delivery", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const text = JSON.stringify(body.messages);
      log.requests.push(text);
      const marker = Object.keys(scripts).filter((m) => text.includes(m)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0];
      const plan = marker === undefined ? undefined : scripts[marker]!;
      const index = body.messages.filter((m) => m.role === "tool").length;
      const step = plan?.[index];
      if (step === "hold") await gateFor(marker!).promise;
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === "search" ? names.find((n) => n.startsWith("personal_tools_execute")) : step === "ask" ? names.find((n) => n.startsWith("ask_user_question")) : step === "create" ? names.find((n) => n.startsWith("personal_tools_execute")) : undefined;
      const args = step === "search" ? { actionId: "dws.doc.search", arguments: { query: "roadmap" } } : step === "create" ? { actionId: "dws.todo.self.create", arguments: { title: "Review" } } : { prompt: "Which project?" };
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: `Done ${marker ?? "plain"}` }, null), chunk({}, "stop")];
      if (body.stream === false) return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: chunks[0]!.choices[0]!.delta, finish_reason: name ? "tool_calls" : "stop" }] });
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log, release };
}



async function buildHarness() {
  const dispatch = makeDispatchFixture({ provider: "dingtalk" });
  const root = tmp("multiuser-e2e-");
  const paths = resolvePaths(root);
  const upstream = fakeUpstream({
    "M-A1": ["search", "ask"], "M-B1": ["search", "ask"], "M-B-PLAIN": [], "M-A-WRITE": ["create"], "M-A-HOLD": ["hold"], "M-B-HOLD": ["hold"], "M-A-PUB": ["search"],
    "M-C1": [], "M-E1": [], "M-A-GATE": [], "M-T1": [], "M-T2": [], "M-A-LATE": [],
  });
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = dispatch.registry;
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const tenantAgent = registry.createAgent({ displayName: "Tenant Assistant", modelId: "fixture.model", instructions: "Be brief, tenant." });
  const driverLog: Array<{ userId: string; actionId: string }> = [];
  const driver: PersonalActionDriver = { async *execute(input) { driverLog.push({ userId: input.userId, actionId: (input.action as { actionId: string }).actionId }); yield { kind: "completed", payload: { ok: true } }; } };
  const servers = new Map<string, ExecutorLinkServer>();
  const roots = new Map<string, string>();
  const noDedicated = new Set<string>();
  const verified = new Map<string, boolean>();
  const actionIds: PersonalActionId[] = ["dws.doc.search", "dws.todo.self.create"];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds }),
    execution: { paths, driver, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: {
      link: () => null, boundaryVerified: () => true, requireDedicated: () => true,
      dedicated: (userId) => servers.has(userId) && !noDedicated.has(userId) ? { link: () => servers.get(userId) ?? null, boundaryVerified: () => verified.get(userId) !== false } : null,
    } },
  });
  cleanups.push(() => service.close());
  const startExecutor = async (userId: string) => {
    const linkDir = tmp("mu-link-");
    // macOS temporary directories inherit the parent group; use the configured link group.
    chownSync(linkDir, process.getuid!(), GID); chmodSync(linkDir, 0o750);
    const executorRoot = tmp("mu-root-"); chmodSync(executorRoot, 0o700);
    const secretFile = join(tmp("mu-sec-"), "secret"); writeFileSync(secretFile, `secret-for-${userId}-0123456789abcdef\n`, { mode: 0o600 });
    const server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root, principal: `agent-executor:${userId}` });
    expect(server).not.toBeNull();
    cleanups.push(() => server!.stop());
    const stderr = { text: "" };
    const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc.kill("SIGKILL"); });
    void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
    servers.set(userId, server!); roots.set(userId, executorRoot);
  };
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const connectFor = (userId: string) => {
    installAccountTestPlugin(side, userId, "dws");
    const claim = side.claimProvider(userId, "dws", "auth");
    const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, { subjectId: `person-${userId}`, organizationId: "org", displayName: userId }, [{ id: "dws", ready: true, reason: null }]);
    side.releaseClaim(claim);
  };

  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const connection = registry.getConnection("c1")!;
  const known = new Map<string, string>();
  const settings = { isolation: { mode: "dedicated_executors" as "shared_host" | "dedicated_executors", localExecution: "disabled" as "allowed" | "disabled" } };
  /** The accounts' task-permission rows (absent = no row = enabled by default). */
  const permissions = new Map<string, boolean>();
  const flags = { ingress: true };
  const identKey = (s: ChannelSender) => [s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|");
  const keyFor = (who: string, corp = "corp") => identKey({ clientId: connection.clientId, corpId: corp, subjectKind: "staff", subjectId: who, displayName: who });
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "mu",
    resolveSender: (s) => { const u = known.get(identKey(s)); return u === undefined ? null : { userId: u }; },
    // The REAL decision, wired exactly as the Console wires it.
    admission: async ({ userId, intake }) => {
      const dedicated = settings.isolation.mode === "dedicated_executors";
      return decideChannelAdmission({
        userId, intake, settings, consoleIsolated: true, accountTaskPermission: permissions.get(userId) ?? null,
        isolation: dedicated ? await service.executorIsolation(userId) : { dedicated: false, live: false, boundaryVerified: false },
      });
    },
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds }),
  });
  service.setChannelPublisher(coordinator);
  const send = createChannelDeliverySend(dispatch.channel, undefined, undefined, id => registry.getConnection(id));
  const pumps = [PLATFORM_OWNER_ACCOUNT_ID, TENANT].map((host) => new PrivateTaskDeliveryPump({ ledger, hostAccountId: host, send, owner: `mu-pump-${host}` }));
  // R6-2: the host vouches for the sender: a registered identity runs as itself, every other one gets the read-only shared run (no auto-provisioning here).
  const inspectSender = (input: { sender: ChannelSender }) => known.has(identKey(input.sender))
    ? { bound: true, personalExecution: true, selfRoute: "sender_registered" as const } : { bound: false, personalExecution: false, selfRoute: "provision_disabled" as const };
  const dispatcher = new Dispatcher({ ...dispatch.dependencies, privateTaskIntake: { port: createLedgerIntakePort(ledger, inspectSender), hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, get ingressIsolated() { return flags.ingress; } } });
  let n = 0;
  const bindGroup = (conversationId: string, ag = agent) => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
    const bound = registry.bindGroup("c1", conversationId, ag.agentId, null, {});
    return registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision);
  };
  const group = bindGroup("g1");
  const say = (sender: string, text: string, corp = "corp", conversationId = "g1") =>
    registry.acceptEvent({
      provider: "dingtalk", connectionId: "c1", transportEventId: `e-${++n}`, conversationId, conversationKind: "group", conversationTitle: conversationId,
      recipientClientId: connection.clientId, recipientRobotCode: connection.robotCode,
      senderId: sender, senderDisplayName: sender, senderCorpId: corp, senderSubjectKind: "staff", mentioned: true, messageType: "text", text, occurredAt: 0, receivedAt: 0,
    } as ChannelEvent);
  const sends = () => dispatch.channel.sent.map((s) => ({ target: JSON.stringify(s.target), kind: (s.target as { conversationKind?: string }).conversationKind ?? "", text: s.message.text }));
  const tick = async () => { await dispatcher.tick(); await coordinator.tick(); for (const p of pumps) await p.tick(); };
  const settle = async (done: () => boolean | Promise<boolean>, ms = 45_000) => {
    const end = Date.now() + ms;
    for (;;) { await tick(); if (await done()) return; if (Date.now() > end) throw new Error("timeout; sends=" + JSON.stringify(sends())); await Bun.sleep(25); }
  };
  const quiet = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) { await tick(); await Bun.sleep(25); } };
  const intakes = () => ledger.listIntake({ limit: 200 });
  const tasksOf = (userId: string) => intakes().filter((r) => r.outcome === "task" && r.userId === userId && r.requestId !== null).map((r) => r.requestId!);
  const allTasks = () => intakes().map((r) => r.requestId).filter((id): id is string => id !== null);
  const status = async (userId: string, id: string) => (await service.task(userId, id)).status;
  const trace = async (userId: string, id: string) => (await service.trace(userId, id, { after: 0, limit: 500 })).steps;
  const user = (who: string, userId: string, corp = "corp") => { known.set(keyFor(who, corp), userId); };
  return { dispatch, registry, service, ledger, upstream, say, sends, settle, quiet, tick, intakes, tasksOf, allTasks, status, trace, user, connectFor, startExecutor,
    roots, servers, noDedicated, verified, settings, permissions, flags, driverLog, agent, tenantAgent, group, bindGroup, connection, root, pumps };
}
type H = Awaited<ReturnType<typeof buildHarness>>;

let h: H;
// Messages addressed to one person (a 1:1 send names the member), and to the group.
const toUser = (who: string) => h.sends().filter((s) => s.kind === "direct" && s.target.includes(`"${who}"`)).map((s) => s.text);
const toGroup = () => h.sends().filter((s) => s.kind === "group").map((s) => s.text);
const listings = () => ({ a: listing(h.roots.get(A)!), b: listing(h.roots.get(B)!) });
const added = (before: string[], after: string[]) => after.filter((p) => !before.includes(p));
// The task a user gets from the next message(s): the one they did not own before. Ledger order is not relied upon.
const freshTask = (userId: string, before: Set<string>) => h.tasksOf(userId).find((id) => !before.has(id)) ?? "";
const snapshot = () => ({ a: new Set(h.tasksOf(A)), b: new Set(h.tasksOf(B)) });
const rowsFor = (conversation: string) => h.intakes().filter((r) => r.conversationId === conversation);

describe("multi-user acceptance (routing and logical isolation; executors share this test's OS uid)", () => {
  // The dispatch fixture disposes its registry after every test, so the shared harness lives in ONE test; each scenario is a named
  // step. A failing step is recorded and the next one still runs, so a single run reports every failing scenario.
  const scenarios: Array<{ name: string; run: () => Promise<void> }> = [];
  const scenario = (name: string, run: () => Promise<void>, _timeout?: number) => { scenarios.push({ name, run }); };
  const setup = async () => {
    h = await buildHarness();
    // A and B are bound users, each with their OWN real executor child and their own connected account. C, D, E are not set up yet.
    await h.startExecutor(A); await h.startExecutor(B);
    h.connectFor(A); h.connectFor(B); h.connectFor(C);
    h.user("A", A); h.user("B", B); h.user("E", E);
  };

  scenario("1. concurrent start: each task is owned by its sender, runs in its sender's executor, reads with its sender's account, and both wait for input", async () => {
    const before = listings();
    h.say("A", "M-A1 find the roadmap"); h.say("B", "M-B1 find the roadmap");
    await h.settle(async () => h.tasksOf(A).length === 1 && h.tasksOf(B).length === 1
      && await h.status(A, h.tasksOf(A)[0]!) === "waiting_for_input" && await h.status(B, h.tasksOf(B)[0]!) === "waiting_for_input");
    expect(h.permissions.size).toBe(0);
    // Owned by the sender: each user can read only their own task.
    const [ta, tb] = [h.tasksOf(A)[0]!, h.tasksOf(B)[0]!];
    await expect(h.service.task(B, ta)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(h.service.task(A, tb)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Each personal read ran for its own sender only.
    expect(h.driverLog.filter((d) => d.actionId === "dws.doc.search").map((d) => d.userId).sort()).toEqual([A, B].sort());
    // Routing: both executor roots gained workspace entries, and nothing that one gained appears in the other.
    const after = listings();
    const gainA = added(before.a, after.a), gainB = added(before.b, after.b);
    expect(gainA).toHaveLength(1); expect(gainB).toHaveLength(1);
    expect(gainA.filter((p) => gainB.includes(p))).toEqual([]);
    for (const [uid, id] of [[A, ta], [B, tb]] as const) {
      const kinds = (await h.trace(uid, id)).map((s) => s.kind);
      for (const k of ["channel.ingress", "task.admitted"]) expect(kinds).toContain(k);
      expect(kinds.some((k) => k.startsWith("executor."))).toBe(true);
    }
  }, 180_000);

  scenario("2. answers do not cross: B's answer completes only B's task; A answers later; results go 1:1 and never to the other user or the group", async () => {
    const [ta, tb] = [h.tasksOf(A)[0]!, h.tasksOf(B)[0]!];
    h.say("B", "Project B-ANSWER");
    await h.settle(async () => await h.status(B, tb) === "completed");
    expect(await h.status(A, ta)).toBe("waiting_for_input");
    h.say("A", "Project A-ANSWER");
    await h.settle(async () => await h.status(A, ta) === "completed");
    await h.settle(() => toUser("A").some((t) => t.includes("Done M-A1")) && toUser("B").some((t) => t.includes("Done M-B1")));
    await h.quiet();
    // The result text is delivered 1:1 to its own sender, and appears in no other send.
    for (const [owner, other, marker, otherMarker] of [["A", "B", "M-A1", "M-B1"], ["B", "A", "M-B1", "M-A1"]] as const) {
      expect(toUser(owner).filter((t) => t.includes(`Done ${marker}`))).toHaveLength(1);
      expect(toUser(other).join("\n")).not.toContain(marker);
      expect(toUser(owner).join("\n")).not.toContain(otherMarker);
    }
    for (const t of toGroup()) { expect(t).not.toContain("Done M-"); expect(t).not.toContain("roadmap"); expect(t).not.toContain("ANSWER"); }
    expect(toGroup().some((t) => t.includes("完整结果已私信"))).toBe(true);
    // The questions went to their own askers only.
    expect(toUser("A").join("\n")).toContain("Which project?");
    expect(toUser("B").join("\n")).toContain("Which project?");
  }, 180_000);

  scenario("3. write confirmation does not cross: B cannot decide A's approval; B's own task is unaffected; A's approval writes exactly once for A", async () => {
    const seen = snapshot();
    h.say("A", "M-A-WRITE add a todo"); h.say("B", "M-B-PLAIN say hi");
    let ta = "";
    await h.settle(async () => { ta = freshTask(A, seen.a); return ta !== "" && await h.status(A, ta) === "waiting_for_approval"; });
    await h.settle(() => freshTask(B, seen.b) !== "");
    const tb = freshTask(B, seen.b);
    await h.settle(async () => await h.status(B, tb) === "completed");
    expect(h.driverLog.filter((d) => d.actionId === "dws.todo.self.create")).toHaveLength(0);
    const approval = (await h.service.task(A, ta)).approvals[0]!;
    await expect(h.service.decideApproval(B, ta, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await h.quiet(6);
    expect(await h.status(A, ta)).toBe("waiting_for_approval");
    expect(h.driverLog.filter((d) => d.actionId === "dws.todo.self.create")).toHaveLength(0);
    await h.service.decideApproval(A, ta, approval.approvalId, approval.revision, "approve");
    await h.settle(async () => await h.status(A, ta) === "completed");
    expect(h.driverLog.filter((d) => d.actionId === "dws.todo.self.create")).toEqual([{ userId: A, actionId: "dws.todo.self.create" }]);
    await h.settle(() => toUser("B").some((t) => t.includes("Done M-B-PLAIN")) || toGroup().some((t) => t.includes("Done M-B-PLAIN")));
  }, 180_000);

  scenario("4. cancel does not cross: B cancels only B's held task; A's continues and completes", async () => {
    const seen = snapshot();
    h.say("A", "M-A-HOLD long"); h.say("B", "M-B-HOLD long");
    let ta = "", tb = "";
    await h.settle(() => { ta = freshTask(A, seen.a); tb = freshTask(B, seen.b); return ta !== "" && tb !== ""; });
    await h.settle(async () => await h.status(A, ta) === "running" && await h.status(B, tb) === "running");
    await h.quiet(8);
    h.say("B", "取消");
    await h.settle(async () => await h.status(B, tb) === "cancelled", 60_000);
    expect(await h.status(A, ta)).toBe("running");
    h.upstream.release("M-A-HOLD");
    await h.settle(async () => await h.status(A, ta) === "completed");
    expect(await h.status(B, tb)).toBe("cancelled");
    h.upstream.release("M-B-HOLD");
    await h.quiet(6);
    expect((await h.service.task(B, tb)).status).toBe("cancelled");
  }, 180_000);

  scenario("5. publish is the initiator's alone", async () => {
    const seen = snapshot();
    h.say("A", "M-A-PUB look at the roadmap");
    let ta = "";
    await h.settle(async () => { ta = freshTask(A, seen.a); return ta !== "" && await h.status(A, ta) === "completed" && toUser("A").some((t) => t.includes("Done M-A-PUB")); });
    const text = (await h.service.channelTaskOutcome(A, ta)).resultText!;
    expect(text).toContain("Done M-A-PUB");
    const digest = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    expect(await h.service.channelPublishState(A, ta)).toMatchObject({ available: true, tainted: true, digest });
    await expect(h.service.channelPublishState(B, ta)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(h.service.publishChannelResult(B, ta, { target: "conversation", digest })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await h.quiet(6);
    expect(toGroup().filter((t) => t === text)).toHaveLength(0);
    const mark = h.sends().length;
    await h.service.publishChannelResult(A, ta, { target: "conversation", digest });
    await h.settle(() => h.sends().slice(mark).some((s) => s.kind === "group" && s.text === text));
    expect(h.sends().slice(mark).filter((s) => s.text === text)).toHaveLength(1);
    expect((await h.trace(A, ta)).map((s) => s.kind)).toContain("channel.published");
  }, 180_000);

  scenario("6. gates fail closed one at a time, each with its own reason text and no task", async () => {
    const reasonFor = async (sender: string, marker: string, code: string) => {
      const tasks = h.allTasks().length, groupBefore = toGroup().length;
      h.say(sender, marker);
      await h.settle(() => toGroup().slice(groupBefore).some((t) => t.includes(`（${code}）`)), 60_000);
      await h.quiet(6);
      expect(h.allTasks().length).toBe(tasks);
      expect(toGroup().slice(groupBefore).filter((t) => t.includes("（"))).toHaveLength(1);
    };
    // (a) E is bound but has no dedicated executor
    await reasonFor("E", "M-E1 hi", "dedicated_executor_required");
    // (b) the intake was stamped as not isolated
    h.flags.ingress = false;
    await reasonFor("A", "M-A-GATE b", "ingress_not_isolated");
    h.flags.ingress = true;
    // (c) local execution allowed in settings
    h.settings.isolation.localExecution = "allowed";
    await reasonFor("A", "M-A-GATE c", "local_execution_enabled");
    h.settings.isolation.localExecution = "disabled";
    // (d) dedicated boundary verifier false
    h.verified.set(A, false);
    await reasonFor("A", "M-A-GATE d", "dedicated_executor_unverified");
    h.verified.delete(A);
    // (e) an installation hosted by ANOTHER account (admitted without any approval). The worker IPC path would validate and write this row; it is written to the
    // ledger directly here, with the host account and Agent owner set to a tenant account.
    const inst = h.bindGroup("g-tenant", h.tenantAgent);
    const submit = (messageId: string, revision: number, text: string) => h.ledger.submitIntake({
      provider: "dingtalk", hostAccountId: TENANT, connectionId: "c1", installationId: inst.installationId, conversationId: "g-tenant", conversationKind: "group", messageId,
      sender: { clientId: h.connection.clientId, corpId: "corp", subjectKind: "staff", subjectId: "A", displayName: "A" },
      agentOwnerId: TENANT, agentId: h.tenantAgent.agentId, agentRevision: revision, text, ingressIsolated: true,
    });
    const tenantRows = () => h.intakes().filter((r) => r.hostAccountId === TENANT);
    // No per-installation approval exists any more: another account's Agent installed by the operator runs as the sender.
    submit("tm-1", h.tenantAgent.revision, "M-T1 hello");
    await h.settle(() => tenantRows().some((r) => r.state === "settled"));
    const admitted = tenantRows().find((r) => r.messageId === "tm-1")!;
    expect(admitted).toMatchObject({ outcome: "task", userId: A });
    await h.settle(async () => await h.status(A, admitted.requestId!) === "completed");
    // A new Agent revision needs nothing either.
    const updated = h.registry.updateAgent(h.tenantAgent.agentId, h.tenantAgent.revision, { instructions: "Be brief, tenant, v2." });
    submit("tm-2", updated.revision, "M-T2 after the change");
    await h.settle(() => tenantRows().filter((r) => r.state === "settled").length === 2);
    expect(tenantRows().find((r) => r.messageId === "tm-2")).toMatchObject({ outcome: "task", userId: A });
  }, 240_000);

  scenario("7. an unbound colleague is not a task (the read-only shared run answers); once bound and given an executor their next message is their own task, and the same subject id from another corp stays open", async () => {
    const tasks = h.allTasks().length, runs = h.dispatch.runtime.calls.length;
    h.say("C", "M-C1 hello"); h.say("C", "M-C1 hello", "other-corp");
    await h.settle(() => h.dispatch.runtime.calls.length === runs + 2);
    expect(h.dispatch.runtime.calls.slice(runs).every((call) => call.requestedCapabilities?.join() === "read")).toBe(true);
    expect(rowsFor("g1").filter((r) => r.sender.subjectId === "C")).toEqual([]);
    expect(h.allTasks().length).toBe(tasks);
    // C binds (exact identity) and gets a dedicated executor: the next message is C's own task.
    h.user("C", C);
    await h.startExecutor(C);
    h.say("C", "M-C1 hello again");
    await h.settle(() => h.tasksOf(C).length === 1);
    const mine = h.tasksOf(C)[0]!;
    await h.settle(async () => await h.status(C, mine) === "completed");
    expect(toUser("C").some((t) => t.includes("Done M-C1")) || toGroup().some((t) => t.includes("Done M-C1"))).toBe(true);
    // The same subject id from another corp is another identity: still open, still no task.
    const runsAfter = h.dispatch.runtime.calls.length;
    h.say("C", "M-C1 hello", "other-corp");
    await h.settle(() => h.dispatch.runtime.calls.length === runsAfter + 1);
    expect(rowsFor("g1").filter((r) => r.sender.subjectId === "C" && r.sender.corpId === "other-corp")).toEqual([]);
    expect(h.tasksOf(C)).toEqual([mine]);
  }, 240_000);

  scenario("8. a disabled task-permission row is rejected as sender_not_allowed in dedicated mode; enabling it again restores the task path", async () => {
    h.permissions.set(A, false);
    const tasks = h.allTasks().length, before = toGroup().length;
    h.say("A", "M-A-LATE hello");
    await h.settle(() => toGroup().slice(before).some((t) => t.includes("管理员已关闭你的钉钉任务权限")));
    await h.quiet(6);
    expect(h.allTasks().length).toBe(tasks);
    expect(h.intakes().filter((r) => r.reason === "sender_not_allowed")).toHaveLength(1);
    expect(h.intakes().find((r) => r.reason === "sender_not_allowed")).toMatchObject({ state: "settled", outcome: "rejected", requestId: null });
    h.permissions.set(A, true);
  }, 120_000);

  test("scenarios 1-8 against one shared harness", async () => {
    await setup();
    const failures: string[] = [];
    for (const { name, run } of scenarios) {
      try { await run(); } catch (error) { failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    expect(failures).toEqual([]);
    // Across every scenario, each executor still holds only its own user's context roots.
    const roots = [A, B, C].map((u) => listing(h.roots.get(u)!));
    // A has two contexts (the group and the tenant-hosted installation of scenario 6e); B and C one each; no root is shared.
    expect(roots.map((r) => r.length)).toEqual([2, 1, 1]);
    expect(new Set(roots.flat()).size).toBe(4);
  }, 1_200_000);
});
