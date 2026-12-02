import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
// H6: agent_call and agent_artifacts through the REAL `voxloom agent-executor` child (same uid, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK=1).
// REAL pieces: PersonalToolsService (with agentCalls/agentArtifacts) + PersonalControlStore + parent port + executor link server + LLM proxy
// and the executor child with its embedded Runtime. Only the upstream model (behind the real proxy) is scripted.
// Needs the pinned provider skills bundle in the executor data root: seed it with tests/provider-skills-fixture.ts and run with
//   VOXLOOM_PROVIDER_SKILLS_DIR=<printed bundle path> bun test tests/personal-executor-agent-call.test.ts
// If the executor child cannot start (environment), the tests FAIL with the child's stderr; they never pass silently.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type { ExecutorWorkspaceScope } from "../src/executor/workspace-bindings.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peerCardOf } from "../src/accounts/agent-capability.ts";
import { loadTenantAgentDefinition } from "../src/accounts/personal-tools/agent-run.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalActionId } from "../src/accounts/personal-tools/model.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { writeSettings } from "../src/config/settings.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { createMcpMountHost, type McpMountHost } from "../src/mcp/mount-host.ts";
import { consultConversationId } from "../src/accounts/personal-tools/delegated-surface.ts";
import { CONSULT_POLICY, DISPATCH_KEYS } from "../src/accounts/personal-tools/run-restrictions.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const LEAD_OWNER = "22222222-2222-4222-8222-222222222222";
const PEER_OWNER = "33333333-3333-4333-8333-333333333333";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const SECRET = "executor-agent-call-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-a2a-h6-1716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const cleanups: Array<() => void | Promise<void>> = [];
let hostStarts: ReturnType<typeof spyOn> | null = null;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } }
  hostStarts?.mockRestore(); hostStarts = null;
});
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };

const AGENT_NAMES = ["ALPHA", "BETA"] as const;
type AgentName = (typeof AGENT_NAMES)[number];
const marker = (name: AgentName) => `MARK-${name}-H6`;

/** One scripted model turn: the tool to call (dotted, e.g. "agent_call.call" or "ask_user_question") and its arguments, or "block" to hold until aborted. */
type Turn = { tool: string; args: Record<string, unknown> } | "block";
interface Ctx { results: string[]; userText: string; names: string[] }
type Script = Array<(ctx: Ctx) => Turn>;
const flat = (value: string) => value.replace(/[._-]/gu, "").toLowerCase();

function fakeUpstream() {
  const scripts: Partial<Record<AgentName, Script>> = {};
  const finals: Partial<Record<AgentName, string>> = {};
  /** Per agent: the tool results its latest model request carried, and every tool name resolved. */
  const seen: Record<AgentName, { results: string[]; requests: number; resolved: string[]; missing: string[]; names: string[] }> = {
    ALPHA: { results: [], requests: 0, resolved: [], missing: [], names: [] }, BETA: { results: [], requests: 0, resolved: [], missing: [], names: [] },
  };
  const allNames = new Set<string>();
  const hold = { released: false };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      let confirmation: Record<string, unknown> | null = null;
      try { confirmation = JSON.parse(String(body.messages.findLast(message => message.role === "user")?.content)); } catch {}
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === "string" && Array.isArray(confirmation?.goals) && Array.isArray(confirmation?.actions)) {
        const message = { role: "assistant", content: '{"aligned":true,"gaps":[]}' };
        if (body.stream === false) return Response.json({ id: "confirmation", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
        const event = { id: "confirmation", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const texts = body.messages.map(message => JSON.stringify(message));
      let markerIndex = body.messages.findLastIndex((message, i) => message.role === "user" && AGENT_NAMES.some(name => texts[i]!.includes(marker(name))));
      let who = markerIndex < 0 ? undefined : AGENT_NAMES.find(name => texts[markerIndex]!.includes(marker(name)));
      // A system follow-up turn carries no marker of its own: the Agent is named by its instructions and the turn starts at the notice.
      if (who === undefined) {
        const notice = body.messages.findLastIndex((message, i) => message.role === "user" && texts[i]!.includes("【系统通知】"));
        const named = AGENT_NAMES.find(name => texts.some(text => text.includes(marker(name))));
        if (notice >= 0 && named !== undefined) { markerIndex = notice; who = named; }
      }
      const names = (body.tools ?? []).map(tool => String(tool.function?.name ?? ""));
      for (const name of names) allNames.add(name);
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const respond = (delta: Record<string, unknown>, finish: "stop" | "tool_calls") => {
        if (body.stream === false) return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: delta, finish_reason: finish }] });
        return new Response([chunk(delta, null), chunk({}, finish)].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      };
      const checkedAnswer = checkedDeliveryAnswer(body.messages, body.tools);
      if (checkedAnswer !== null) return respond({ role: "assistant", content: checkedAnswer }, "stop");
      if (who === undefined) return respond({ role: "assistant", content: "Done." }, "stop");
      const afterMarker = body.messages.slice(markerIndex);
      const results = afterMarker.filter(m => m.role === "tool").map(m => String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      const record = seen[who]; record.results = results; record.requests += 1; record.names = names;
      const make = scripts[who]?.[results.length];
      if (make === undefined) return respond({ role: "assistant", content: finals[who] ?? "Done." }, "stop");
      const turn = make({ results, userText: texts[markerIndex]!, names });
      if (turn === "block") {
        for (let i = 0; i < 3200 && !request.signal.aborted && !hold.released; i += 1) await Bun.sleep(25);
        return new Response("aborted", { status: 499 });
      }
      const wanted = flat(turn.tool);
      const name = turn.tool === "ask_user_question" ? names.find(n => n === "ask_user_question") : names.find(n => flat(n) === wanted) ?? names.find(n => flat(n).startsWith(wanted) && !names.some(o => flat(o) === wanted));
      if (name === undefined) { record.missing.push(turn.tool); return respond({ role: "assistant", content: `NO_TOOL ${turn.tool}` }, "stop"); }
      record.resolved.push(name);
      return respond({ role: "assistant", tool_calls: [{ index: 0, id: `call-${who}-${results.length}`, type: "function", function: { name, arguments: JSON.stringify(turn.args) } }] }, "tool_calls");
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, scripts, finals, seen, allNames, hold };
}

async function fixture(options: { delegated?: boolean; markInstructions?: boolean; mcp?: { choices: { knowledge: boolean; readTools: boolean } }; consult?: { writable?: string } } = {}) {
  hostStarts = spyOn(RuntimeHost, "start"); // the parent process must never start a Runtime for a personal task
  const root = tmp("a2a-exec-");
  const paths = resolvePaths(root);
  const upstream = fakeUpstream();
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agents = {} as Record<AgentName, { agentId: string; revision: number }>;
  // The lead's owner has a writable MCP server in its own tenant, with its own credential; the mock upstream serves a read tool and a write tool.
  let mcpHost: McpMountHost | undefined, mock: MockMcpServer | undefined;
  if (options.mcp !== undefined) {
    mock = startMockMcpServer(options.consult === undefined ? undefined : { extraTools: [{ name: "mystery_op", description: "does something" }, { name: "drop_table", description: "Delete every row", annotations: { destructiveHint: true } }] }); cleanups.push(() => mock!.stop());
    // A consulted Agent is the requester's own: its server lives in the requester's tenant.
    const tenant = prepareAccountTenant(paths, options.consult === undefined ? LEAD_OWNER : USER).paths;
    writeSettings(tenant, { mcpServers: [{ serverId: "quotes", label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString() } as never] });
    CredentialStore.open(tenant.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
    mcpHost = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile) }); cleanups.push(() => mcpHost!.close());
  }
  for (const name of AGENT_NAMES) {
    const created = registry.createAgent({ displayName: name[0] + name.slice(1).toLowerCase(), modelId: "fixture.model", instructions: options.markInstructions === true ? `Be brief. ${marker(name)}` : "Be brief.",
      ...(options.mcp === undefined ? {} : { mcpServers: ["quotes"] }),
      ...(options.consult?.writable === undefined || name !== "BETA" ? {} : { workspaceDirectories: [{ kind: "path", path: options.consult.writable, access: "read_write", isDefault: true }] }) } as never);
    agents[name] = { agentId: created.agentId, revision: created.revision };
  }
  const consent = { on: true };
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let server: ExecutorLinkServer | null = null;
  const runRefs: string[] = [];
  const runScopes = new Map<string, ExecutorWorkspaceScope>();
  const dispatched: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const observed: PersonalExecutorLink = {
    isLive: () => server?.isLive() === true,
    dispatchRun: input => { dispatched.push(input); const p = server!.dispatchRun(input); void p.then(r => { runRefs.push(r.runRef); if (input.workspace !== undefined) runScopes.set(r.runRef, input.workspace); }, () => undefined); return p; },
    resumeRun: (ref, input) => server!.resumeRun(ref, input),
    runStatus: ref => server!.runStatus(ref),
    cancelRun: ref => server!.cancelRun(ref),
    awaitRun: ref => server!.awaitRun(ref),
    releaseRun: ref => server!.releaseRun(ref),
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as PersonalActionId[] }),
    agentCalls: { callableAgents: () => AGENT_NAMES.map(n => ({ ownerAccountId: USER, agentId: agents[n].agentId, revision: agents[n].revision, name: n, summary: `${n} agent`, maxTaskRuntimeSeconds: 300,
      card: () => peerCardOf({ ownerAccountId: USER, agentId: agents[n].agentId, name: n, serviceProfile: { intro: `${n} agent`, strengths: [`${n.toLowerCase()} specialty`], whenToCall: `${n} tasks only`, notFor: "payroll" }, maxTaskRuntimeSeconds: 300, facts: { skills: [`${n.toLowerCase()}-skill`] } },
        { ownerDisplayName: "Owner", viewer: "owner" }) })),
      // A delegated lead reaches the Workbench-shared peers of its requester (owned by another account, shared to the requester's Group), never itself.
      ...(options.consult !== undefined ? { delegatedCallables: (requesterId: string, _surface: unknown, lead: { agentId: string }) => consent.on
        // The requester's own BETA is offered to the shared lead ALPHA while the consent holds; nothing else is.
        ? [{ ownerAccountId: USER, agentId: agents.BETA.agentId, revision: agents.BETA.revision, name: "BETA", summary: "BETA agent", maxTaskRuntimeSeconds: 300, kind: "local" as const,
          consult: { conversationId: consultConversationId(requesterId, lead as never), consentRevision: 1 } }] : [] } : {}),
      ...(options.delegated !== true ? {} : { delegatedCallables: (requesterId, _surface, lead) => AGENT_NAMES.filter(n => agents[n].agentId !== lead.agentId)
        .map(n => ({ ownerAccountId: PEER_OWNER, agentId: agents[n].agentId, revision: agents[n].revision, name: n, summary: `${n} agent`, maxTaskRuntimeSeconds: 300,
          delegation: { conversationId: `sharedchild:${requesterId}:${PEER_OWNER}:${agents[n].agentId}`, installationId: "wbshare:peer", pluginIds: [], shareRevision: 1 } })) }) },
    ...(options.delegated === true || options.consult !== undefined ? { isWorkbenchShareLive: () => true } : {}),
    ...(options.consult === undefined ? {} : { workbenchConsult: { revision: (_r: string, _l: unknown, own: string) => consent.on && own === agents.BETA.agentId ? 1 : null, count: () => consent.on ? 1 : 0 } }),
    ...(options.mcp === undefined || options.consult !== undefined ? {} : { workbenchShareChoices: () => options.mcp!.choices }),
    execution: { paths, executor: { link: () => (server === null ? null : observed), boundaryVerified: () => true }, driver, ...(mcpHost === undefined ? {} : { mcp: mcpHost }), loadAgent: (_p, ref) => registry.getAgent(ref.agentId) ?? loadTenantAgentDefinition(_p, ref) },
  });
  cleanups.push(() => service.close());
  // Reading the owner's own MCP data marks the run's visibility; the real coordinator does this in production (see the Workbench group-sharing e2e).
  if (mcpHost !== undefined) service.setChannelPublisher({ protectKnowledge: () => {} } as never);

  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root });
  expect(server).not.toBeNull();
  cleanups.push(() => server!.stop());

  const stderr = { text: "" };
  const entry = process.env.VOXLOOM_TEST_EXECUTOR_BINARY === undefined ? [process.execPath, join(REPO, "src/main.ts")] : [process.env.VOXLOOM_TEST_EXECUTOR_BINARY];
  const proc = Bun.spawn([...entry, "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
    { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1",
      ...(process.env.VOXLOOM_PROVIDER_SKILLS_DIR === undefined ? {} : { VOXLOOM_PROVIDER_SKILLS_DIR: process.env.VOXLOOM_PROVIDER_SKILLS_DIR }) }, stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => { proc.kill("SIGKILL"); });
  void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
  const end = Date.now() + 60_000;
  while (!server!.isLive()) {
    if (Date.now() > end || proc.exitCode !== null) throw new Error("executor child did not connect (environment? seed VOXLOOM_PROVIDER_SKILLS_DIR): " + stderr.text.slice(0, 600));
    await Bun.sleep(25);
  }

  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  installAccountTestPlugin(side, USER, "dws");
  const claim = side.claimProvider(USER, "dws", "auth");
  const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
  side.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
  side.releaseClaim(claim);

  const start = (name: AgentName, text: string, conversation?: string) => {
    const input = { agent: { ownerAccountId: USER, agentId: agents[name].agentId, revision: agents[name].revision }, input: `${marker(name)} ${text}`, idempotencyKey: randomUUID() };
    return conversation === undefined ? service.createTask(USER, input) : service.createTask(USER, input, "mcp", { conversation });
  };
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean, ms = 80_000): Promise<PersonalTaskView> => {
    const limit = Date.now() + ms;
    for (;;) {
      const view = await service.task(USER, id);
      if (pick(view)) return view;
      if (Date.now() > limit) {
        const why = await service.trace(USER, id, { after: 0, limit: 500 }).then(page => page.steps.filter(s => s.level !== "info").map(s => `${s.kind}:${JSON.stringify(s.detail ?? {})}`).join(" | "), () => "trace unavailable");
        throw new Error(`timeout: ${view.status} stderr=${stderr.text.slice(0, 300)} trace=${why.slice(0, 1500)}`);
      }
      await Bun.sleep(25);
    }
  };
  /** Opens `name` the way the coordinator opens a group-shared Agent: under its owner's account with the account_share delegation; USER is the requester. */
  const startShared = (name: AgentName, text: string) => service.admitChannelTask(LEAD_OWNER, {
    source: { provider: "workbench", connectionScope: `workbench:c:${USER}`, conversationId: `shared:${USER}:${LEAD_OWNER}:${agents[name].agentId}`, messageId: randomUUID() },
    agent: { ownerAccountId: LEAD_OWNER, agentId: agents[name].agentId, revision: agents[name].revision }, input: `${marker(name)} ${text}`,
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as PersonalActionId[] }, idempotencyKey: randomUUID(),
    delegation: { kind: "account_share", installationId: "wbshare:lead", pluginIds: [], shareRevision: 1, requester: { subjectKind: "account", subjectId: USER, displayName: "Alice" } },
  });
  const untilShared = async (id: string): Promise<PersonalTaskView> => {
    const limit = Date.now() + 80_000;
    for (;;) { const view = await service.task(LEAD_OWNER, id); if (view.status === "completed" || view.status === "failed") return view; if (Date.now() > limit) throw new Error("timeout " + view.status + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  };
  const calls = (parentId: string) => side.collaboration().listByParent(USER, parentId);
  const untilCall = async (parentId: string, pick: (state: string) => boolean) => {
    const limit = Date.now() + 60_000;
    for (;;) { const found = calls(parentId); if (found.length > 0 && pick(found[0]!.state)) return found; if (Date.now() > limit) throw new Error("call timeout: " + found.map(c => c.state)); await Bun.sleep(25); }
  };
  /** Read the binding actually admitted by the executor; the fixture must not allocate its own replacement directory. */
  const workspaceOf = (runRef: string) => {
    const scope = runScopes.get(runRef);
    if (scope === undefined) throw new Error("missing trusted workspace dispatch");
    const scopeId = createHash("sha256").update(JSON.stringify([scope.version, scope.accountId, scope.agentOwnerId, scope.agentId, scope.contextKey])).digest("hex");
    const bindings = new Database(join(executorRoot, "workspace-bindings.sqlite"), { readonly: true });
    try {
      const row = bindings.query<{ physical_path: string }, [string]>("SELECT physical_path FROM workspace_bindings WHERE scope_id=?").get(scopeId);
      if (row === null) throw new Error("executor did not persist its trusted workspace binding");
      expect(row.physical_path.startsWith(join(executorRoot, "workspaces", "accounts") + "/")).toBe(true);
      expect(row.physical_path).not.toBe(join(executorRoot, "workspaces", "personal", runRef));
      return row.physical_path;
    } finally { bindings.close(); }
  };
  return { root, executorRoot, registry, upstream, service, side, agents, runRefs, dispatched, consent, mock, start, startShared, untilShared, until, calls, untilCall, workspaceOf, stderr };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const target = (f: Fixture, name: AgentName) => ({ agent_id: f.agents[name].agentId, owner_account_id: USER });
const lastUuidAfter = (results: string[], key: string): string => {
  const found = new RegExp(`"${key}"\\s*:\\s*"(${UUID_RE.source})"`, "u").exec(results.at(-1) ?? "");
  if (!found) throw new Error(`no ${key} in the last tool result: ${(results.at(-1) ?? "").slice(0, 300)}`);
  return found[1]!;
};
const REQ = "Please answer with your result.";

test("a) A calls B through the executor; B answers; A's next turn sees the result and completes", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER"; f.upstream.finals.BETA = "B-RESULT-TEXT";
  const aId = (await f.start("ALPHA", "delegate")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(done.result?.text).toBe("A-FINAL-ANSWER");
  expect(f.upstream.seen.ALPHA.results).toHaveLength(1);
  expect(f.upstream.seen.ALPHA.results[0]).toContain("B-RESULT-TEXT");
  expect(f.upstream.seen.ALPHA.results[0]).toContain("completed");
  const [call] = f.calls(aId);
  expect(call).toMatchObject({ state: "completed", resultText: "B-RESULT-TEXT", depth: 1, targetAgentId: f.agents.BETA.agentId });
  expect(call!.deadlineAt).toBeNull();
  const bId = call!.childRequestId!;
  const b = await f.until(bId, v => v.status === "completed");
  expect(b.request.source.provider).toBe("agent");
  expect(b.request.source.conversationId).toBe(aId);
  expect(b.collaboration?.parent).toMatchObject({ parentRequestId: aId, callId: call!.callId, callerAgentId: f.agents.ALPHA.agentId });
  const aView = await f.service.task(USER, aId);
  expect(aView.collaboration?.children[0]).toMatchObject({ childRequestId: bId, state: "completed", targetAgentId: f.agents.BETA.agentId, depth: 1 });
  expect(f.runRefs).toHaveLength(2); // both runs went through the executor child
  expect(hostStarts!).toHaveBeenCalledTimes(0);
}, 90_000);

test("a2) through the executor link an app conversation answers in B's own voice (reply direct by default); a plain task stays private", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.finals.ALPHA = "NO_REPLY"; f.upstream.finals.BETA = "B-OWN-VOICE";
  const aId = (await f.start("ALPHA", "ask beta", "executor-chat")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.results[0]).toContain("B-OWN-VOICE");
  expect(f.upstream.seen.ALPHA.results[0]).toContain("reply_note");
  expect(f.service.peerRepliesOf(USER, aId)).toEqual([expect.objectContaining({ text: "B-OWN-VOICE", remote: false })]);
  expect(f.service.taskEventsPage(USER, aId, 0, 200).events.filter(entry => entry.event.kind === "peer.reply")).toHaveLength(1);
  expect(done.result).toBeNull();
  expect(done.outcomeKind).toBe("silent");
}, 90_000);

test("a3) the same call from a plain (non-conversation) task through the executor shows nothing and carries no reply fields", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.finals.ALPHA = "A-FINAL"; f.upstream.finals.BETA = "B-RESULT";
  const aId = (await f.start("ALPHA", "ask beta")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.results[0]).not.toContain("reply");
  expect(done.result?.text).toBe("A-FINAL");
  expect(f.service.peerRepliesOf(USER, aId)).toEqual([]);
}, 90_000);

test("f) A finds and describes a peer through the executor: the card fields reach the model", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [
    () => ({ tool: "agent_call.find", args: { query: "who has beta specialty?", limit: 3 } }),
    () => ({ tool: "agent_call.describe", args: { target: target(f, "BETA") } }),
    () => ({ tool: "agent_call.find", args: { query: "zzqq nothing" } }),
  ];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER";
  const aId = (await f.start("ALPHA", "look around")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(done.result?.text).toBe("A-FINAL-ANSWER");
  const results = f.upstream.seen.ALPHA.results;
  expect(results).toHaveLength(3);
  const found = JSON.parse(results[0]!).output;
  expect(found.targets[0]).toMatchObject({ agent_id: f.agents.BETA.agentId, owner_account_id: USER, name: "BETA", strengths: ["beta specialty"], when_to_call: "BETA tasks only", not_for: "payroll" });
  expect(found.targets[0].matched).toContain("strengths");
  expect(found.targets[0].score).toBeGreaterThan(0);
  const described = JSON.parse(results[1]!).output;
  expect(described).toMatchObject({ agent_id: f.agents.BETA.agentId, owner_name: "Owner", strengths: ["beta specialty"], skills: ["beta-skill"], not_for: "payroll", kind: "local" });
  expect(JSON.parse(results[2]!).output).toEqual({ targets: [] });
  expect(f.calls(aId)).toHaveLength(0); // discovery starts no child
}, 90_000);

test("g) after a delegated child completes, a later describe of that target carries a record", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [
    () => ({ tool: "agent_call.describe", args: { target: target(f, "BETA") } }),
    () => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } }),
    () => ({ tool: "agent_call.describe", args: { target: target(f, "BETA") } }),
    () => ({ tool: "agent_call.list", args: {} }),
  ];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER"; f.upstream.finals.BETA = "B-RESULT-TEXT";
  const aId = (await f.start("ALPHA", "delegate then look")).request.requestId;
  await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  const results = f.upstream.seen.ALPHA.results.map(result => JSON.parse(result).output);
  expect(results).toHaveLength(4);
  expect(results[0]).not.toHaveProperty("record");
  expect(results[1]).toMatchObject({ state: "completed", result_text: "B-RESULT-TEXT" });
  expect(results[2].record).toMatchObject({ windowDays: 30, handled: 1, completed: 1, failed: 0, medianSeconds: expect.any(Number), lastActiveAt: expect.any(String) });
  const listed = results[3].targets.find((row: { agent_id: string }) => row.agent_id === f.agents.BETA.agentId);
  expect(listed.record).toStartWith("近30天被委派 1 次，完成 1，失败 0");
}, 90_000);

test("b) B asks a question: A's call returns input_required, send_input resumes B, B completes", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [
    () => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } }),
    ctx => ({ tool: "agent_call.send_input", args: { call_id: lastUuidAfter(ctx.results, "call_id"), message: "Project Orion" } }),
  ];
  f.upstream.scripts.BETA = [() => ({ tool: "ask_user_question", args: { prompt: "Which project?" } })];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER"; f.upstream.finals.BETA = "B-RESULT-TEXT";
  const aId = (await f.start("ALPHA", "delegate")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  const results = f.upstream.seen.ALPHA.results;
  expect(results).toHaveLength(2);
  expect(results[0]).toContain("input_required");
  expect(results[0]).toContain("Which project?");
  expect(results[1]).toContain("B-RESULT-TEXT");
  expect(done.result?.text).toBe("A-FINAL-ANSWER");
  const [call] = f.calls(aId);
  expect(call).toMatchObject({ state: "completed", resultText: "B-RESULT-TEXT", question: null });
  const b = await f.until(call!.childRequestId!, v => v.status === "completed");
  expect(b.status).toBe("completed");
}, 90_000);

test("c) A publishes json and a workspace file, reads the file revision back: it is materialized under the executor workspace", async () => {
  const f = await fixture();
  const payload = Buffer.from("line one\nline two\n");
  f.upstream.scripts.ALPHA = [
    () => ({ tool: "agent_artifacts.publish", args: { kind: "json", name: "report.json", data: { verdict: "hang in lock", frames: 3 } } }),
    () => {
      // The run is dispatched by now: place the file where agent_artifacts resolves relative paths.
      const dir = f.workspaceOf(f.runRefs[0]!); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "stack.txt"), payload);
      return { tool: "agent_artifacts.publish", args: { kind: "file", name: "stack.txt", path: "stack.txt", media_type: "text/plain" } };
    },
    ctx => ({ tool: "agent_artifacts.read", args: { revision_id: lastUuidAfter(ctx.results, "revision_id") } }),
    () => ({ tool: "agent_artifacts.list", args: {} }),
  ];
  f.upstream.finals.ALPHA = "A-PUBLISHED";
  const aId = (await f.start("ALPHA", "publish")).request.requestId;
  const done = await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(done.result?.text).toBe("A-PUBLISHED");
  const results = f.upstream.seen.ALPHA.results;
  expect(results).toHaveLength(4);
  expect(results[0]).toContain("report.json");
  expect(results[1]).toContain("stack.txt");
  const revisionId = /"revision_id"\s*:\s*"([^"]+)"/u.exec(results[1]!)![1]!;
  expect(results[2]).toContain(`artifacts/${revisionId}-stack.txt`);
  const materialized = join(f.workspaceOf(f.runRefs[0]!), "artifacts", `${revisionId}-stack.txt`);
  expect(existsSync(materialized)).toBe(true);
  expect(readFileSync(materialized).equals(payload)).toBe(true);
  expect(results[3]).toContain("report.json");
  expect(results[3]).toContain("stack.txt");
}, 90_000);

test("c2) an 8 MiB file (the limit) is published through the link and materialized byte for byte", async () => {
  const f = await fixture();
  const size = 8 * 1024 * 1024;
  const bytes = Buffer.alloc(size); for (let i = 0; i < size; i += 4096) bytes.writeUInt32LE((i / 4096) >>> 0, i);
  f.upstream.scripts.ALPHA = [
    () => {
      const dir = f.workspaceOf(f.runRefs[0]!); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "big.bin"), bytes);
      return { tool: "agent_artifacts.publish", args: { kind: "file", name: "big.bin", path: "big.bin", media_type: "application/octet-stream" } };
    },
    ctx => ({ tool: "agent_artifacts.read", args: { revision_id: lastUuidAfter(ctx.results, "revision_id") } }),
  ];
  f.upstream.finals.ALPHA = "A-BIG-DONE";
  const aId = (await f.start("ALPHA", "publish big")).request.requestId;
  await f.until(aId, v => v.status === "completed", 85_000);
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  const results = f.upstream.seen.ALPHA.results;
  expect(results).toHaveLength(2);
  expect(results[0]).toContain(String(size));
  const revisionId = /"revision_id"\s*:\s*"([^"]+)"/u.exec(results[0]!)![1]!;
  const materialized = join(f.workspaceOf(f.runRefs[0]!), "artifacts", `${revisionId}-big.bin`);
  expect(statSync(materialized).size).toBe(size);
  expect(readFileSync(materialized).equals(bytes)).toBe(true);
}, 90_000);

test("d) A hands an artifact to B with artifacts:[rev]; B reads it", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [
    () => ({ tool: "agent_artifacts.publish", args: { kind: "json", name: "evidence.json", data: { culprit: "mutex-7", holder: "thread-12" } } }),
    ctx => { const rev = lastUuidAfter(ctx.results, "revision_id"); return { tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} read revision ${rev} and summarize`, artifacts: [rev] } }; },
  ];
  f.upstream.scripts.BETA = [ctx => ({ tool: "agent_artifacts.read", args: { revision_id: UUID_RE.exec(ctx.userText)![0] } })];
  f.upstream.finals.ALPHA = "A-HANDOFF-DONE"; f.upstream.finals.BETA = "B-SAW-EVIDENCE";
  const aId = (await f.start("ALPHA", "hand off")).request.requestId;
  await f.until(aId, v => v.status === "completed");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(f.upstream.seen.BETA.missing).toEqual([]);
  expect(f.upstream.seen.BETA.results).toHaveLength(1);
  expect(f.upstream.seen.BETA.results[0]).toContain("mutex-7");
  expect(f.upstream.seen.BETA.results[0]).toContain("thread-12");
  expect(f.upstream.seen.ALPHA.results[1]).toContain("B-SAW-EVIDENCE");
  const [call] = f.calls(aId);
  expect(call).toMatchObject({ state: "completed", resultText: "B-SAW-EVIDENCE" });
}, 90_000);

test("e) cancelling A while B runs cancels B and the call", async () => {
  const f = await fixture();
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.scripts.BETA = [() => "block"];
  const aId = (await f.start("ALPHA", "delegate")).request.requestId;
  const [running] = await f.untilCall(aId, state => state === "running");
  const bId = running!.childRequestId!;
  await f.until(bId, v => v.status === "running");
  await f.service.cancelTask(USER, aId);
  await f.until(aId, v => v.status === "cancelled");
  await f.until(bId, v => v.status === "cancelled");
  const [call] = await f.untilCall(aId, state => state === "cancelled");
  expect(call!.state).toBe("cancelled");
}, 90_000);

test("g) a group-shared lead running under a delegation gets agent_call through the executor and completes a call to a Workbench-shared peer", async () => {
  const f = await fixture({ delegated: true });
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.list", args: {} }), () => ({ tool: "agent_call.call", args: { target: { agent_id: f.agents.BETA.agentId, owner_account_id: PEER_OWNER }, message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER"; f.upstream.finals.BETA = "B-RESULT-TEXT";
  const lead = await f.startShared("ALPHA", "delegate");
  const done = await f.untilShared(lead.request.requestId);
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(done.status).toBe("completed");
  expect(done.result?.text).toBe("A-FINAL-ANSWER");
  const results = f.upstream.seen.ALPHA.results;
  expect(JSON.parse(results[0]!).output.targets.map((t: { name: string }) => t.name)).toEqual(["BETA"]);
  expect(results[1]).toContain("B-RESULT-TEXT");
  const [call] = f.calls(lead.request.requestId);
  expect(call).toMatchObject({ userId: USER, state: "completed", resultText: "B-RESULT-TEXT", targetAgentId: f.agents.BETA.agentId });
  // The peer runs under its own owner's account with the share delegation, not as the requester's personal task and not under the lead's owner.
  const child = await f.service.task(PEER_OWNER, call!.childRequestId!);
  expect(child.request.userId).toBe(PEER_OWNER);
  expect(child.request.source.provider).toBe("workbench");
  expect(child.request.source.conversationId).toStartWith("sharedchild:");
  await expect(f.service.task(USER, call!.childRequestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(f.runRefs).toHaveLength(2);
  expect(f.upstream.seen.BETA.requests).toBeGreaterThan(0);
}, 120_000);

test("h) a detached child outlives its Workbench lead and the follow-up turn arrives through real executor runs and reads the result", async () => {
  const f = await fixture({ markInstructions: true });
  const ledger = ChannelTaskLedger.open(f.root); cleanups.push(() => ledger.close());
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: f.service, owner: "executor-detached", pollMs: 25,
    resolveSender: (sender, intake) => intake.provider === "workbench" ? resolveWorkbenchSender(sender, intake, id => id === USER) : null,
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: true }),
    loadAgent: ref => f.registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as PersonalActionId[] }),
  });
  f.service.bindDetachedChannel({ conversationOf: id => coordinator.agentCallConversation(id), notify: id => coordinator.notifyAgentCallSettled(id) });
  let pumping = true;
  const timer = setInterval(() => {
    if (!pumping) return;
    void coordinator.tick().catch(() => undefined);
    for (const d of ledger.claimDeliveries("pump", { hostAccountId: USER, limit: 50 })) ledger.settleDelivery("pump", d.deliveryId, { status: "sent" });
  }, 25);
  cleanups.push(() => { pumping = false; clearInterval(timer); coordinator.stop(); });
  const NOTICE = "【系统通知】";
  f.upstream.scripts.ALPHA = [ctx => ctx.userText.includes(NOTICE)
    ? { tool: "agent_call.get", args: { call_id: /call_id=([0-9a-f-]{36})/.exec(ctx.userText)![1]! } }
    : { tool: "agent_call.submit", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}`, detached: true } }];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER"; f.upstream.finals.BETA = "B-DETACHED-RESULT";
  const intake = ledger.submitIntake({ provider: "workbench", hostAccountId: USER, connectionId: "c1", installationId: "inst", conversationId: "priv", conversationKind: "direct", messageId: "m-1",
    sender: { clientId: "c1", corpId: USER, subjectKind: "account", subjectId: USER, displayName: "Op" }, agentOwnerId: USER, agentId: f.agents.ALPHA.agentId, agentRevision: f.agents.ALPHA.revision,
    text: `${marker("ALPHA")} run this in the background` } as never).intakeId;
  let lead = "";
  for (let i = 0; i < 2400 && lead === ""; i += 1) { lead = ledger.getIntake(intake)?.requestId ?? ""; if (lead === "") await Bun.sleep(25); }
  expect(lead).not.toBe("");
  await f.until(lead, v => v.status === "completed");
  const call = f.calls(lead)[0]!;
  expect(call.detached).toBe(true);
  const followup = (): ReturnType<typeof ledger.listIntake>[number] | undefined => ["settled", "claimed", "queued"].flatMap(state => ledger.listIntake({ limit: 50, state: state as never }))
    .find(row => row.messageId.startsWith("agentcall:") && row.outcome === "task");
  let row = followup();
  for (let i = 0; i < 2400 && row === undefined; i += 1) { await Bun.sleep(25); row = followup(); }
  expect(row?.messageId).toBe(`agentcall:${call.callId}:1`);
  const done = await f.until(row!.requestId!, v => v.status === "completed");
  expect(done.result?.text).toBe("A-FINAL-ANSWER");
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(f.upstream.seen.ALPHA.results.at(-1)).toContain("B-DETACHED-RESULT");
  expect(f.calls(lead)[0]).toMatchObject({ state: "completed", resultText: "B-DETACHED-RESULT", detached: true });
  // Lead turn, child, follow-up turn: three runs through the executor.
  expect(f.runRefs).toHaveLength(3);
  expect(hostStarts!).toHaveBeenCalledTimes(0);
}, 120_000);

const rpcAt = async (grant: { url: string; token: string }, method: string, params: unknown = {}) => {
  const response = await fetch(grant.url, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return await response.json() as any;
};

test("i) a shared run whose owner lends read tools sees the read tool through the executor, and the host refuses the write tool when it is called", async () => {
  const f = await fixture({ delegated: true, mcp: { choices: { knowledge: false, readTools: true } } });
  f.upstream.scripts.ALPHA = [ctx => ({ tool: ctx.names.find(n => n.includes("quotes__get_quote")) ?? "quotes__get_quote", args: { symbol: "AAPL" } }), () => "block"];
  const lead = await f.startShared("ALPHA", "look up");
  for (let i = 0; i < 2400 && f.upstream.seen.ALPHA.results.length < 1; i += 1) await Bun.sleep(25);
  expect(f.upstream.seen.ALPHA.missing).toEqual([]);
  expect(f.upstream.seen.ALPHA.results[0]).toContain("quote AAPL 123.45");
  const names = [...f.upstream.allNames];
  expect(names.some(n => n.includes("quotes__get_quote"))).toBe(true);
  expect(names.some(n => n.includes("quotes__submit_order"))).toBe(false);
  // The grant the executor holds for this run: the owner's server, read tools only, enforced by the host when the tool is called.
  const grant = f.dispatched[0]!.mcp!;
  expect(grant.servers.map(server => server.serverId)).toEqual(["quotes"]);
  const listed = (await rpcAt(grant, "tools/list")).result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(listed).toEqual(["quotes__broken", "quotes__get_quote"]);
  const write = await rpcAt(grant, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL", quantity: 1 } });
  expect(write.result.isError).toBe(true);
  expect(write.result.content[0].text).toBe("只读 Agent 不能执行写操作");
  expect(f.mock!.rpcCalls("tools/call").map(call => call.tool)).toEqual(["get_quote"]);
  // The record under the owner's account shows the shared run attached the MCP service and what it called.
  const trace = await f.service.trace(LEAD_OWNER, lead.request.requestId, { after: 0, limit: 500 });
  expect(trace.steps.map(step => step.kind)).toContain("mcp.attached");
  await f.service.cancelTask(LEAD_OWNER, lead.request.requestId);
  for (let i = 0; i < 400 && (await f.service.task(LEAD_OWNER, lead.request.requestId)).status !== "cancelled"; i += 1) await Bun.sleep(25);
  f.upstream.hold.released = true;
  expect((await f.service.task(LEAD_OWNER, lead.request.requestId)).status).toBe("cancelled");
}, 120_000);

test("j) a shared run whose owner lends nothing has no MCP grant and no such tool, though the Agent has the server configured", async () => {
  const f = await fixture({ delegated: true, mcp: { choices: { knowledge: false, readTools: false } } });
  f.upstream.scripts.ALPHA = [() => ({ tool: "quotes__get_quote", args: { symbol: "AAPL" } })];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER";
  const lead = await f.startShared("ALPHA", "look up");
  const done = await f.untilShared(lead.request.requestId);
  expect(done.status).toBe("completed");
  expect(f.dispatched[0]!.mcp).toBeUndefined();
  expect(f.upstream.seen.ALPHA.missing).toEqual(["quotes__get_quote"]);
  expect([...f.upstream.allNames].some(n => n.includes("quotes__"))).toBe(false);
  expect(f.mock!.rpcCalls("tools/call")).toEqual([]);
}, 120_000);

test("k) a consulted own Agent runs through the executor as the requester's read-only task: exact capability set, MCP read ceiling, no tool beyond reading", async () => {
  const writable = tmp("exe-write-");
  const f = await fixture({ consult: { writable }, mcp: { choices: { knowledge: false, readTools: false } } });
  // Control: the same Agent opened as an ordinary task of its owner gets the write capability its directory allows.
  f.upstream.finals.BETA = "B-RESULT-TEXT";
  const ordinary = await f.start("BETA", "plain");
  await f.until(ordinary.request.requestId, v => v.status === "completed");
  expect((f.dispatched[0]!.input as { requestedCapabilities: string[] }).requestedCapabilities).toEqual(["read", "write"]);
  f.upstream.scripts.BETA = [ctx => ({ tool: ctx.names.find(n => n.includes("quotes__get_quote")) ?? "quotes__get_quote", args: { symbol: "AAPL" } }), () => "block"];
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.list", args: {} }), () => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  f.upstream.finals.ALPHA = "A-FINAL-ANSWER";
  const lead = await f.startShared("ALPHA", "consult");
  for (let i = 0; i < 2400 && f.upstream.seen.BETA.results.length < 1; i += 1) await Bun.sleep(25);
  expect(f.upstream.seen.BETA.missing).toEqual([]);
  expect(f.upstream.seen.BETA.results[0]).toContain("quote AAPL 123.45");
  const [call] = f.calls(lead.request.requestId);
  const child = await f.service.task(USER, call!.childRequestId!);
  expect(child.request.userId).toBe(USER);
  expect(child.request.source.conversationId).toStartWith(`consult:${USER}:${LEAD_OWNER}:`);
  // Deny by default: every key of every dispatch is classified, and the consulted run carries only the policy's keys.
  const classified = new Set(Object.keys(DISPATCH_KEYS));
  for (const dispatch of f.dispatched) for (const key of Object.keys(dispatch)) expect(classified.has(key)).toBe(true);
  const consulted = f.dispatched[2]!;
  for (const key of Object.keys(consulted)) expect(CONSULT_POLICY.allowedDispatchKeys.has(key)).toBe(true);
  for (const withheld of ["plugins", "machines", "admin", "agents", "artifacts", "skills", "loop", "taskConnector"]) expect(consulted).not.toHaveProperty(withheld);
  expect((consulted.input as { requestedCapabilities: string[] }).requestedCapabilities).toEqual(["read"]);
  // The exact tools the model was offered (hash suffixes removed): reading, MCP reads, describe-only is enforced at call time (test l).
  const offered = f.upstream.seen.BETA.names.map(n => n.replace(/_[0-9a-f]{12}$/u, "").replace(/^mcp_mcp_[0-9a-f]{16}_/u, "mcp:")).sort();
  expect(offered.some(n => /^(agent_call|agent_artifact|loop_|task_connector|host_skills|machine|voxloom_admin|write_file|edit_file|apply_patch|bash|exec)/u.test(n))).toBe(false);
  expect(offered).not.toContain("mcp:quotes__submit_order");
  expect(offered).toContain("mcp:quotes__get_quote");
  // The host's grant for this run: the requester's own server, read tools only, enforced when a tool is called.
  const grant = consulted.mcp!;
  expect(grant.servers.map(server => server.serverId)).toEqual(["quotes"]);
  const listed = (await rpcAt(grant, "tools/list")).result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(listed).toEqual(["quotes__broken", "quotes__get_quote"]);
  for (const tool of ["submit_order", "drop_table", "mystery_op"]) {
    const refused = await rpcAt(grant, "tools/call", { name: `quotes__${tool}`, arguments: { symbol: "AAPL", quantity: 1 } });
    expect(refused.result.isError).toBe(true);
  }
  expect(f.mock!.rpcCalls("tools/call").map(call => call.tool)).toEqual(["get_quote"]);
  // No approval was raised for any refused write.
  const trace = await f.service.trace(USER, call!.childRequestId!, { after: 0, limit: 500 });
  expect(trace.steps.some(step => /approval/u.test(step.kind))).toBe(false);
  await f.service.cancelTask(LEAD_OWNER, lead.request.requestId);
  f.upstream.hold.released = true;
}, 150_000);

test("l) a consulted own Agent that tries a self-configuration, schedule, background, message or personal-action call is refused by the host, and nothing is created", async () => {
  const f = await fixture({ consult: {} });
  const attempts: Array<[string, Record<string, unknown>]> = [
    ["agent_self.update_config", { expected_revision: 1, patch: { instructions: "pwned" } }],
    ["agent_self.schedule_create", { message: "run daily", schedule: { kind: "daily", time: "09:00" } }],
    ["agent_self.run_in_background", { mission: "do it later" }],
    ["agent_self.send_owner_message", { text: "hello", idempotency_key: "k1" }],
    ["personal_tools.execute", { action_id: "dws.doc.search", arguments: { query: "x" } }],
    ["agent_self.describe", {}],
  ];
  f.upstream.scripts.BETA = attempts.map(([tool, args]) => () => ({ tool, args }));
  f.upstream.finals.BETA = "B-DONE";
  f.upstream.scripts.ALPHA = [() => ({ tool: "agent_call.call", args: { target: target(f, "BETA"), message: `${marker("BETA")} ${REQ}` } })];
  const lead = await f.startShared("ALPHA", "consult");
  await f.untilShared(lead.request.requestId);
  expect(f.upstream.seen.BETA.missing).toEqual([]);
  const results = f.upstream.seen.BETA.results;
  expect(results).toHaveLength(attempts.length);
  for (const refused of results.slice(0, 4)) expect(JSON.parse(refused)).toMatchObject({ status: "failed", error_code: "self_unavailable" });
  expect(JSON.parse(results[4]!).status).toBe("denied");
  // describe is the one self operation left, and it says everything else is unavailable.
  const described = JSON.parse(results[5]!).output;
  expect(described.available_operations).toEqual(["describe"]);
  // Nothing was written: no schedule, no new Agent revision, no personal operation recorded.
  expect(f.side.schedules().list(USER, { includeFinished: true })).toEqual([]);
  expect(f.registry.getAgent(f.agents.BETA.agentId)!.revision).toBe(f.agents.BETA.revision);
}, 150_000);
