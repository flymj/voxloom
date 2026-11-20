// Inbound MCP endpoint end to end: real parent console + real account workers, real PersonalToolsService and
// RuntimeHost. Only the model is scripted. The endpoint authenticates personal `mcp`-scoped access tokens,
// never cookies, and forwards tenant-owned Agent writes to the account worker.
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { llmGateway } from "@aerie/agent-core";
import { startAdminConsole } from "../src/admin/console-server.ts";
import type { PersonalHostOptions, PersonalRuntimePort } from "../src/accounts/personal-tools/service.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { runMcpServe } from "../src/cli/mcp-bridge/command.ts";
import { writeMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { runLogin } from "../src/cli/login.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const gatewayTexts: string[] = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

interface McpReply { status: number; body: any; sessionId?: string }
interface ToolReply { isError: boolean; payload: any }

async function fixture(options: { kbCreate?: NonNullable<Parameters<typeof startAdminConsole>[0]["kbCreate"]> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-inbound-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const leaves = new Map<string, { origin: string; token: string; root: string; models: { providers: Record<string, unknown>; catalog: Record<string, unknown> } }>();
  const leafRegistries = new Map<string, Registry>();
  const sessions = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ username, password: "Account-password-123" });
    sessions.push(session);
    const leafPaths = resolvePaths(join(paths.root, "users", session.user.userId));
    mkdirSync(leafPaths.root, { recursive: true });
    writeFileSync(join(leafPaths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    const leafRegistry = Registry.open(leafPaths.registryDb);
    cleanups.push(() => leafRegistry.close());
    leafRegistries.set(session.user.userId, leafRegistry);
    const models = {
      providers: { shared: { label: "Shared" } } as Record<string, unknown>,
      catalog: { "shared:gpt-x": { provider: "shared", model: "gpt-x" } } as Record<string, unknown>,
    };
    const previousAccount = process.env.VOXLOOM_ACCOUNT_ID;
    process.env.VOXLOOM_ACCOUNT_ID = session.user.userId;
    const leaf = await startAdminConsole({
      paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-console-token`,
      qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
      runtimeConfig: async (method) => method === "runtime.config.get" ? { config: models } : { ok: true },
    });
    if (previousAccount === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previousAccount;
    cleanups.push(() => leaf.stop());
    writeSharedProvisionsRoot(leafPaths.root, {
      schemaVersion: 1, revision: 2, channels: [], knowledge: [], defaultModel: { providerId: "shared", model: "gpt-x" },
      providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["gpt-x"] }],
    });
    // Match a provisioned tenant: the catalog alone does not prove this is a managed shared model.
    writeProvisionsStateRoot(leafPaths.root, {
      digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
      providers: { shared: { digest: "fixture", models: ["gpt-x"], runtimeProviderId: "shared", modelIds: { "gpt-x": "shared:gpt-x" } } },
    });
    mkdirSync(join(leafPaths.root, "runtime"), { recursive: true });
    writeFileSync(join(leafPaths.root, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { shared: { base_url: "http://127.0.0.1:9/p/shared", api_key: "secret-key" } },
      catalog: { "shared:gpt-x": { provider: "shared", model: "gpt-x", label: "GPT X", capabilities: ["text_generation"] } },
    }));
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token, root: leafPaths.root, models });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const aliceId = sessions[0]!.user.userId;
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { shared: { label: "Shared" } },
    catalog: { "shared:gpt-x": { id: "shared:gpt-x", provider: "shared", label: "Shared", capabilities: ["text_generation"] } },
  }));
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const text = JSON.stringify(request.messages);
      gatewayTexts.push(text);
      if (text.includes("HOLD")) {
        const signal = (request as { signal?: AbortSignal }).signal;
        while (signal?.aborted !== true) await Bun.sleep(20);
        return;
      }
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  let runtime: RuntimeHost | null = null;
  const parent = await startAdminConsole({
    paths, port: 0, accountWorkers: pool, token: "platform-console-token",
    ...(options.kbCreate === undefined ? {} : { kbCreate: options.kbCreate }),
    personalInProcessFactory: async (host: PersonalHostOptions): Promise<PersonalRuntimePort> => {
      runtime = await RuntimeHost.start({
        paths, sessionStore: leafRegistries.get(aliceId)!, modelGateway: gateway,
        personalExecution: host.personalExecution, generalPersonalTools: host.generalPersonalTools,
        hostCapabilities: host.hostCapabilities ?? [],
      });
      cleanups.push(() => runtime!.close());
      return {
        run: (...args) => runtime!.run(...args),
        runStatus: (id) => runtime!.runStatus(id),
        cancelCodingTask: (input) => runtime!.cancelCodingTask(input),
      };
    },
  });
  cleanups.push(() => parent.stop());
  const [alice, bob] = sessions;
  const cookieCall = (session: NonNullable<typeof alice>, path: string, method = "GET", body?: unknown) => fetch(parent.origin + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const rpc = async (token: string | null, method: string, params: unknown, id: string | number | null = 1, sessionId?: string): Promise<McpReply> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    const response = await fetch(`${parent.origin}/api/mcp/v1`, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), ...(response.headers.get("mcp-session-id") === null ? {} : { sessionId: response.headers.get("mcp-session-id")! }) };
  };
  const call = async (token: string, name: string, args: Record<string, unknown>): Promise<ToolReply> => {
    const reply = await rpc(token, "tools/call", { name, arguments: args });
    const result = reply.body?.result;
    if (result === undefined) throw new Error(`no tools/call result: ${JSON.stringify(reply)}`);
    return { isError: result.isError === true, payload: JSON.parse(result.content[0].text) };
  };
  const mcpToken = async (session: NonNullable<typeof alice>) => {
    const issued = await cookieCall(session, "/api/auth/v1/tokens", "POST", { scope: "mcp" });
    expect(issued.status).toBe(201);
    const body = await issued.json() as { token: string; scope: string };
    expect(body.scope).toBe("mcp");
    return body.token;
  };
  return { root, paths, registry, accounts, leaves, pool, parent, alice: alice!, bob: bob!, cookieCall, rpc, call, mcpToken };
}

test("MCP endpoint rejects missing/chat tokens and serves initialize, notifications and tools/list without internal paths", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const chat = await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", {});
  expect(chat.status).toBe(201);
  const chatToken = (await chat.json() as { token: string }).token;

  const anonymous = await f.rpc(null, "tools/list", {});
  expect(anonymous.status).toBe(200);
  expect(anonymous.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("list_agents");
  const wrongScope = await f.rpc(chatToken, "tools/list", {});
  expect(wrongScope.status).toBe(401);

  const initialized = await f.rpc(aliceToken, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "test", version: "1" } });
  expect(initialized.status).toBe(200);
  expect(initialized.body.result).toMatchObject({
    protocolVersion: "2024-11-05",
    serverInfo: { name: "voxloom-inbound-mcp" },
    capabilities: { tools: {} },
  });
  expect(typeof initialized.body.result.instructions).toBe("string");
  expect((await f.rpc(aliceToken, "notifications/initialized", {}, null)).status).toBe(202);
  expect((await f.rpc(aliceToken, "ping", {})).body.result).toEqual({});

  const listed = await f.rpc(aliceToken, "tools/list", {});
  expect(listed.status).toBe(200);
  const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toEqual(expect.arrayContaining([
    "server_info", "list_agents", "get_agent", "create_agent", "update_agent",
    "submit_task", "get_task", "list_tasks", "task_events", "list_task_artifacts", "get_task_artifact", "reply_task", "cancel_task", "approve_task",
    "list_teams", "list_loops", "control_loop", "list_knowledge_bases", "list_mcp_servers", "test_mcp_server", "add_mcp_server", "remove_mcp_server",
  ]));
  const raw = JSON.stringify(listed.body);
  for (const secret of [f.paths.root, f.root, aliceToken, "vlu_"]) expect(raw).not.toContain(secret);

  const invalid = await fetch(`${f.parent.origin}/api/mcp/v1`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` }, body: "{" });
  expect((await invalid.json() as { error: { code: number } }).error.code).toBe(-32700);
  const unknown = await f.rpc(aliceToken, "resources/list", {});
  expect(unknown.body.error.code).toBe(-32601);

  const info = await f.call(aliceToken, "server_info", {});
  expect(info.isError).toBe(false);
  expect(info.payload.principal).toMatchObject({ userId: f.alice.user.userId, displayName: "alice" });
  expect(info.payload.credential.kind).toBe("mcp_token");
  expect(info.payload.credential.expiresAt).toBeGreaterThan(Date.now());
  const anonymousInfo = await f.rpc(null, "tools/call", { name: "server_info", arguments: {} });
  expect(JSON.parse(anonymousInfo.body.result.content[0].text).credential).toEqual({ kind: "anonymous", expiresAt: null });
  expect(JSON.stringify(info.payload)).not.toContain(f.paths.root);
});

test("create_agent defaults the platform model, is idempotent, updates with expectedRevision and refuses worker impersonation", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const key = randomUUID();
  const missingKey = await f.call(token, "create_agent", { name: "没有幂等键" });
  expect(missingKey.isError).toBe(true);
  expect(missingKey.payload.code).toBe("invalid_arguments");
  const first = await f.call(token, "create_agent", { name: "MCP 助手", idempotencyKey: key });
  expect(first.isError).toBe(false);
  expect(first.payload).toMatchObject({ modelId: "platform:default", effectiveModelId: "shared:gpt-x", modelSource: "platform_default" });
  expect(typeof first.payload.agentId).toBe("string");
  expect(first.payload.revision).toBe(1);
  expect(first.payload.ref).toBe(`${f.alice.user.userId}/${first.payload.agentId}`);

  const again = await f.call(token, "create_agent", { name: "MCP 助手", idempotencyKey: key });
  expect(again.isError).toBe(false);
  expect(again.payload.agentId).toBe(first.payload.agentId);

  // Configuration is part of the request: the same key cannot silently create a differently configured Agent.
  const mismatched = await f.call(token, "create_agent", { name: "MCP 助手", idempotencyKey: key, continuousTask: { enabled: true } });
  expect(mismatched.isError).toBe(true);
  expect(mismatched.payload.code).toBe("idempotency_conflict");
  const withSkills = await f.call(token, "create_agent", { name: "MCP 助手", idempotencyKey: key, skills: [{ name: "review" }] });
  expect(withSkills.isError).toBe(true);
  expect(withSkills.payload.code).toBe("invalid_arguments");

  const agents = await f.call(token, "list_agents", {});
  expect(agents.isError).toBe(false);
  const found = agents.payload.agents.filter((agent: { agentId: string }) => agent.agentId === first.payload.agentId);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ ownerAccountId: f.alice.user.userId, revision: 1, name: "MCP 助手", kind: "local", enabled: true });
  expect(found[0].serviceProfile).toBeDefined();
  expect(found[0].callable).toMatchObject({ submitTask: true });

  const got = await f.call(token, "get_agent", { ref: first.payload.ref });
  expect(got.payload).toMatchObject({ agentId: first.payload.agentId, revision: 1 });

  const conflict = await f.call(token, "update_agent", { ref: first.payload.ref, expectedRevision: 99, name: "改名" });
  expect(conflict.isError).toBe(true);
  expect(conflict.payload.code).toBe("revision_conflict");
  expect((await f.call(token, "get_agent", { ref: first.payload.ref })).payload.name).toBe("MCP 助手");

  const updated = await f.call(token, "update_agent", { ref: first.payload.ref, expectedRevision: 1, name: "改名", instructions: "Be precise." });
  expect(updated.isError).toBe(false);
  expect(updated.payload).toMatchObject({ agentId: first.payload.agentId, revision: 2, name: "改名" });
  expect((await f.call(token, "get_agent", { ref: first.payload.ref })).payload.name).toBe("改名");

  const leaf = f.leaves.get(f.alice.user.userId)!;
  const noHeader = await fetch(`${leaf.origin}/api/mcp/v1`, {
    method: "POST", headers: { authorization: `Bearer ${leaf.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { name: "Worker 助手", idempotencyKey: randomUUID() } } }),
  });
  expect(noHeader.status).toBe(401);
  const wrongPrincipal = await fetch(`${leaf.origin}/api/mcp/v1`, {
    method: "POST", headers: { authorization: `Bearer ${leaf.token}`, "x-voxloom-mcp-principal": f.bob.user.userId, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { name: "Worker 助手", idempotencyKey: randomUUID() } } }),
  });
  expect(wrongPrincipal.status).toBe(403);
});

test("revoking the MCP credential during worker startup prevents the pending write", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const id = f.accounts.listAccessTokens(f.alice.user.userId).find(row => row.scope === "mcp")!.tokenId;
  f.pool.ensure = async accountId => {
    f.accounts.revokeAccessToken(f.alice.user.userId, id);
    return f.leaves.get(accountId)!;
  };
  const response = await f.rpc(token, "tools/call", { name: "create_agent", arguments: { name: "Must not exist", idempotencyKey: randomUUID() } });
  expect(response.status).toBe(401);
  const renewed = await f.mcpToken(f.alice);
  expect((await f.call(renewed, "list_agents", {})).payload.agents).toEqual([]);
});

test("operator tools work for an account listed in the platform operatorAccounts, are refused for others, and read the setting fresh", async () => {
  const f = await fixture();
  const aliceId = f.alice.user.userId, bobId = f.bob.user.userId;
  const aliceToken = await f.mcpToken(f.alice), bobToken = await f.mcpToken(f.bob);
  // Nobody is an operator by default.
  expect((await f.call(aliceToken, "list_users", {})).payload.code).toBe("operator_required");
  writeSettings(f.paths, { operatorAccounts: [aliceId] });
  const listed = await f.call(aliceToken, "list_users", {});
  expect(listed.isError).toBe(false);
  expect(listed.payload.users.map((user: { userId: string }) => user.userId).sort()).toEqual([aliceId, bobId].sort());
  const denied = await f.call(bobToken, "list_users", {});
  expect(denied).toMatchObject({ isError: true, payload: { code: "operator_required" } });
  expect((await f.call(bobToken, "set_user_enabled", { userId: aliceId, enabled: false })).payload.code).toBe("operator_required");
  expect((await f.call(aliceToken, "get_platform_settings", {})).payload).toMatchObject({ operatorAccounts: [aliceId] });
  // Disabling needs the operator's confirmation; over MCP nothing is executed.
  const disable = await f.call(aliceToken, "set_user_enabled", { userId: bobId, enabled: false });
  expect(disable).toMatchObject({ isError: true, payload: { code: "confirmation_required", details: { proposal: { tool: "set_user_enabled", args: { userId: bobId, enabled: false } } } } });
  expect(disable.payload.details.proposal.summary).toBe("停用账号 bobby");
  expect(f.accounts.getUser(bobId)?.enabled).toBe(true);
  // Removing the operator takes effect on the next call without a new token.
  writeSettings(f.paths, { operatorAccounts: [] });
  expect((await f.call(aliceToken, "list_users", {})).payload.code).toBe("operator_required");
});

test("a usage-preset credential can execute and read tasks but cannot alter Agent definitions or publications", async () => {
  const f = await fixture();
  const issued = await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" });
  expect(issued.status).toBe(201);
  const body = await issued.json() as { token: string; preset: string };
  expect(body.preset).toBe("usage");
  const created = await f.call(body.token, "create_agent", { name: "Denied", idempotencyKey: randomUUID() });
  expect(created.payload.code).toBe("scope_required");
  const managed = await f.mcpToken(f.alice);
  const agent = await f.call(managed, "create_agent", { name: "Runtime helper", idempotencyKey: randomUUID() });
  expect(agent.isError).toBe(false);
  const submitted = await f.call(body.token, "submit_task", { agent: agent.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID() });
  expect(submitted.isError).toBe(false);
  expect((await f.call(body.token, "get_task", { taskId: submitted.payload.taskId })).isError).toBe(false);
  expect((await f.call(body.token, "publish_agent", { ref: agent.payload.ref, expectedRevision: 1, audience: "registered" })).payload.code).toBe("scope_required");
  const invalid = await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "chat", preset: "usage" });
  expect(invalid.status).toBe(400);
});

test("list_teams exposes coordinated teams and submit_task requires an exact team selection", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const created = await f.call(aliceToken, "create_agent", { idempotencyKey: randomUUID(), name: "协调者" });
  expect(created.isError).toBe(false);
  const leaf = f.leaves.get(f.alice.user.userId)!;
  const tenant = Registry.open(resolvePaths(leaf.root).registryDb);
  const team = (() => {
    try {
      return tenant.createTeam({ name: "Review team", coordinator: { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId }, members: [] });
    } finally { tenant.close(); }
  })();

  const listed = await f.call(aliceToken, "list_teams", {});
  expect(listed.isError).toBe(false);
  expect(listed.payload.teams).toEqual([expect.objectContaining({ teamId: team.teamId, revision: 1, name: "Review team", enabled: true })]);

  const partial = await f.call(aliceToken, "submit_task", {
    agent: created.payload.ref, input: "x", idempotencyKey: randomUUID(), teamId: team.teamId,
  });
  expect(partial.isError).toBe(true);
  expect(partial.payload.code).toBe("invalid_arguments");
  const stale = await f.call(aliceToken, "submit_task", {
    agent: created.payload.ref, input: "x", idempotencyKey: randomUUID(), teamId: team.teamId, teamRevision: 2,
  });
  expect(stale.isError).toBe(true);
  expect(stale.payload.code).toBe("team_unavailable");

  const submitted = await f.call(aliceToken, "submit_task", {
    agent: created.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID(), teamId: team.teamId, teamRevision: 1,
  });
  expect(submitted.isError).toBe(false);
  expect(submitted.payload.team).toMatchObject({ teamId: team.teamId, revision: 1, name: "Review team" });

  // Publication does not remove the caller's authorized team context. Opening to registered users is owner-confirmed.
  const published = await f.cookieCall(f.alice, `/api/auth/v1/agent-entries/${created.payload.agentId}`, "PUT", {
    expectedRevision: 1, audience: "registered", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [],
  });
  expect(published.status).toBe(200);
  const entryTeam = await f.call(aliceToken, "submit_task", {
    agent: created.payload.ref, input: "x", idempotencyKey: randomUUID(), teamId: team.teamId, teamRevision: 1,
  });
  expect(entryTeam.isError).toBe(false);
  expect(entryTeam.payload.team).toMatchObject({ teamId: team.teamId, revision: 1 });
  const bobToken = await f.mcpToken(f.bob);
  const foreignTeam = await f.call(bobToken, "submit_task", {
    agent: created.payload.ref, input: "x", idempotencyKey: randomUUID(), teamId: team.teamId, teamRevision: 1,
  });
  expect(foreignTeam.isError).toBe(true);
  expect(foreignTeam.payload.code).toBe("team_unavailable");
});

test("submit_task runs on the scripted Runtime, get/list/events expose the owner's task and other accounts cannot read it", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const bobToken = await f.mcpToken(f.bob);
  const created = await f.call(aliceToken, "create_agent", { idempotencyKey: randomUUID(), name: "任务助手" });
  expect(created.isError).toBe(false);

  const missingKey = await f.call(aliceToken, "submit_task", { agent: created.payload.ref, input: "MARK-OK" });
  expect(missingKey.isError).toBe(true);
  expect(missingKey.payload.code).toBe("invalid_arguments");

  const submitted = await f.call(aliceToken, "submit_task", { agent: created.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID() });
  expect(submitted.isError).toBe(false);
  expect(typeof submitted.payload.taskId).toBe("string");
  expect(["queued", "running", "completed"]).toContain(submitted.payload.status);

  const view = async () => {
    for (let i = 0; i < 600; i += 1) {
      const reply = await f.call(aliceToken, "get_task", { taskId: submitted.payload.taskId });
      expect(reply.isError).toBe(false);
      if (["completed", "failed", "cancelled"].includes(reply.payload.status)) return reply.payload;
      await Bun.sleep(25);
    }
    throw new Error("task did not settle");
  };
  const settled = await view();
  expect(settled.status).toBe("completed");
  expect(settled.result?.text).toContain("Done.");

  const list = await f.call(aliceToken, "list_tasks", { limit: 20, filter: "all" });
  expect(list.isError).toBe(false);
  expect(list.payload.tasks.map((task: { taskId: string }) => task.taskId)).toContain(submitted.payload.taskId);

  const events = await f.call(aliceToken, "task_events", { taskId: submitted.payload.taskId, after: 0, limit: 100 });
  expect(events.isError).toBe(false);
  expect(events.payload.events.length).toBeGreaterThan(0);
  expect(events.payload).toHaveProperty("next");
  const done = await f.call(aliceToken, "list_tasks", { limit: 20, filter: "done" });
  expect(done.payload.tasks.map((task: { taskId: string }) => task.taskId)).toContain(submitted.payload.taskId);
  const running = await f.call(aliceToken, "list_tasks", { limit: 20, filter: "running" });
  expect(running.payload.tasks.map((task: { taskId: string }) => task.taskId)).not.toContain(submitted.payload.taskId);

  const foreign = await f.call(bobToken, "get_task", { taskId: submitted.payload.taskId });
  expect(foreign.isError).toBe(true);
  expect(foreign.payload.code).toBe("not_found");
  const foreignList = await f.call(bobToken, "list_tasks", { limit: 20 });
  expect(foreignList.payload.tasks.map((task: { taskId: string }) => task.taskId)).not.toContain(submitted.payload.taskId);
});

test("cancel_task stops a real running task and approve/reply validate expectedRevision", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "取消助手" });

  const submitted = await f.call(token, "submit_task", { agent: created.payload.ref, input: "HOLD please", idempotencyKey: randomUUID() });
  expect(submitted.isError).toBe(false);
  let status = submitted.payload.status as string;
  for (let i = 0; i < 400 && !["running", "waiting_for_input", "waiting_for_approval"].includes(status); i += 1) {
    await Bun.sleep(25);
    status = (await f.call(token, "get_task", { taskId: submitted.payload.taskId })).payload.status;
  }
  expect(["running", "waiting_for_input", "waiting_for_approval"]).toContain(status);

  const cancelled = await f.call(token, "cancel_task", { taskId: submitted.payload.taskId });
  expect(cancelled.isError).toBe(false);
  let final = cancelled.payload.status as string;
  for (let i = 0; i < 400 && final !== "cancelled"; i += 1) {
    await Bun.sleep(25);
    final = (await f.call(token, "get_task", { taskId: submitted.payload.taskId })).payload.status;
  }
  expect(final).toBe("cancelled");

  const reply = await f.call(token, "reply_task", { taskId: submitted.payload.taskId, message: "too late" });
  expect(reply.isError).toBe(true);
  expect(reply.payload.code).toBe("invalid_arguments");
  const approve = await f.call(token, "approve_task", { taskId: submitted.payload.taskId, approvalId: "a", decision: "approve" });
  expect(approve.isError).toBe(true);
  expect(approve.payload.code).toBe("invalid_arguments");
});

test("read-only knowledge base and MCP server listings are available without credentials", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const leaf = f.leaves.get(f.alice.user.userId)!;
  writeFileSync(join(leaf.root, "settings.json"), JSON.stringify({
    schemaVersion: 1,
    mcpServers: [
      { serverId: "kb", label: "Knowledge", url: "https://kb.example/mcp/", profile: "knowloom", auth: { kind: "bearer" }, readOnly: true, createdAt: new Date().toISOString() },
      { serverId: "docs", label: "Docs", url: "https://docs.example/mcp", createdAt: new Date().toISOString() },
    ],
  }));
  const kbs = await f.call(token, "list_knowledge_bases", {});
  expect(kbs.isError).toBe(false);
  expect(Array.isArray(kbs.payload.sources)).toBe(true);
  expect(Array.isArray(kbs.payload.kbs)).toBe(true);
  const servers = await f.call(token, "list_mcp_servers", {});
  expect(servers.isError).toBe(false);
  expect(servers.payload.servers).toEqual([{ serverId: "docs", label: "Docs", transport: "streamable-http", readOnly: true }]);
  const raw = JSON.stringify([kbs.payload, servers.payload]);
  expect(raw).not.toContain("https://");
  expect(raw).not.toContain("token");
});

test("update_agent publishes the Agent and delete_agent removes it with a revision", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "发布助手" });
  const widening = { ref: created.payload.ref, expectedRevision: created.payload.revision, access: "public", a2aPublished: true };
  const refused = await f.call(token, "update_agent", widening);
  expect(refused).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  expect((await f.call(token, "get_agent", { ref: created.payload.ref })).payload.revision).toBe(1);
  const preview = await f.call(token, "update_agent", { ...widening, dryRun: true });
  expect(preview.isError).toBe(false);
  expect(preview.payload.items).toContainEqual(expect.objectContaining({ key: "pzoneAccess", tier: "confirm" }));
  // A caller-supplied acknowledgement is not consent: the model-facing channel refuses it.
  const selfAck = await f.call(token, "update_agent", { ...widening, acknowledged: ["pzoneAccess", "a2aPublished"] });
  expect(selfAck).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  const ownerApplied = await f.cookieCall(f.alice, `/api/admin/v1/agents/${created.payload.agentId}/owner-apply`, "POST", {
    expectedRevision: 1, patch: { pzoneAccess: "public", a2aPublished: true }, acknowledged: ["pzoneAccess", "a2aPublished"],
  });
  expect(ownerApplied.status).toBe(200);
  const updated = await f.call(token, "get_agent", { ref: created.payload.ref });
  expect(updated.payload).toMatchObject({ access: "public", revision: 2, definition: { a2aPublished: true } });
  const denied = await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 });
  expect(denied.isError).toBe(true);
  expect(denied.payload.code).toBe("agent_enabled");
  const disabled = await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: 2, enabled: false });
  expect(disabled.payload).toMatchObject({ enabled: false, revision: 3 });
  const deleted = await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 3 });
  expect(deleted.payload).toEqual({ deleted: true, agentId: created.payload.agentId, ref: created.payload.ref });
  expect((await f.call(token, "get_agent", { ref: created.payload.ref })).payload.code).toBe("not_found");
});

test("Agent create and update configure owned resources through the same preview and acknowledgement rules", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const profile = { portrait: "engineering", specialty: "Review", tagline: "Reviews code", intro: "Reads changes.", example: "Review this" };
  const created = await f.call(token, "create_agent", {
    name: "Configured helper", idempotencyKey: randomUUID(), serviceProfile: profile,
    limits: { maxConcurrentTasks: 2, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: 120, maxChildRuntimeSeconds: null, maxToolCallsPerTask: 12 },
    continuousTask: { enabled: false }, discloseCodePaths: true, thinkingEffort: "low",
  });
  expect(created.isError).toBe(false);
  expect(created.payload).toMatchObject({ serviceProfile: profile, limits: { maxConcurrentTasks: 2, maxTaskRuntimeSeconds: 120 }, continuousTask: { enabled: false } });
  const refusedSkills = await f.call(token, "create_agent", { name: "Skill first", idempotencyKey: randomUUID(), skills: [{ name: "review-helper", digest: "a".repeat(64) }] });
  expect(refusedSkills.payload.code).toBe("invalid_arguments");
  const preview = await f.call(token, "update_agent", {
    ref: created.payload.ref, expectedRevision: 1, dryRun: true,
    workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }, { kind: "path", path: join(f.root, "reviews"), access: "read_only", isDefault: false }],
  });
  expect(preview.isError).toBe(false);
  expect(preview.payload.items).toContainEqual(expect.objectContaining({ field: "workspaceDirectories", tier: "confirm" }));
  const selfAck = await f.call(token, "update_agent", {
    ref: created.payload.ref, expectedRevision: 1,
    workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }, { kind: "path", path: join(f.root, "reviews"), access: "read_only", isDefault: false }],
    acknowledged: preview.payload.items.filter((item: any) => item.tier === "confirm").map((item: any) => item.key),
  });
  expect(selfAck).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  const applied = await f.cookieCall(f.alice, `/api/admin/v1/agents/${created.payload.agentId}/owner-apply`, "POST", {
    expectedRevision: 1,
    patch: { workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }, { kind: "path", path: join(f.root, "reviews"), access: "read_only", isDefault: false }] },
    acknowledged: preview.payload.items.filter((item: any) => item.tier === "confirm").map((item: any) => item.key),
  });
  expect(applied.status).toBe(200);
  const inspected = await f.call(token, "get_agent", { ref: created.payload.ref });
  expect(inspected.payload.definition).toMatchObject({ workspaceDirectories: [{ kind: "home" }, { kind: "path", path: join(f.root, "reviews"), access: "read_only" }], limits: { maxConcurrentTasks: 2 }, discloseCodePaths: true });
});

test("owned Agent inspection retains configuration and disabled revisions without disclosing them to public callers", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice), other = await f.mcpToken(f.bob);
  const created = await f.call(token, "create_agent", { name: "管理助手", instructions: "Private owner instructions", access: "public", idempotencyKey: randomUUID() });
  expect(created.isError).toBe(false);
  const own = await f.call(token, "get_agent", { ref: created.payload.ref });
  expect(own.payload.definition).toMatchObject({ instructions: "Private owner instructions", modelId: "platform:default" });
  const publicView = await f.call(other, "get_agent", { ref: created.payload.ref });
  expect(publicView.payload.definition).toBeUndefined();
  expect(JSON.stringify(publicView.payload)).not.toContain("Private owner instructions");
  const disabled = await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: 1, enabled: false });
  expect(disabled.isError).toBe(false);
  const reread = await f.call(token, "get_agent", { ref: created.payload.ref });
  expect(reread.payload).toMatchObject({ enabled: false, revision: 2, callable: { submitTask: false, update: true } });
  expect((await f.call(token, "list_agents", {})).payload.agents).toContainEqual(expect.objectContaining({ ref: created.payload.ref, enabled: false }));
  expect((await f.call(other, "get_agent", { ref: created.payload.ref })).payload.code).toBe("not_found");
  expect((await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: reread.payload.revision, enabled: true })).isError).toBe(false);
});

test("a published registered entry lets another account submit while the publisher keeps no cross-caller history", async () => {
  const f = await fixture();
  const alice = await f.mcpToken(f.alice), bob = await f.mcpToken(f.bob);
  const created = await f.call(alice, "create_agent", { name: "Published reviewer", idempotencyKey: randomUUID() });
  // The model-facing publish may not widen to registered users; the owner does that in the Console/CLI.
  const selfPublish = await f.call(alice, "publish_agent", {
    ref: created.payload.ref, expectedRevision: 1, audience: "registered",
    plugins: [], mcp: [],
  });
  expect(selfPublish).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  const response = await f.cookieCall(f.alice, `/api/auth/v1/agent-entries/${created.payload.agentId}`, "PUT", {
    expectedRevision: 1, audience: "registered", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [],
  });
  expect(response.status).toBe(200);
  const published = await response.json() as Record<string, any>;
  expect(published).toMatchObject({ audience: "registered", agentRevision: 1, revision: 1, enabled: true });
  const listed = await f.call(bob, "list_agent_entries", {});
  expect(listed.payload.entries).toContainEqual(expect.objectContaining({ ref: created.payload.ref, audience: "registered", ownerLabel: "alice" }));
  const got = await f.call(bob, "get_agent", { ref: created.payload.ref });
  expect(got.payload).toMatchObject({ ref: created.payload.ref, entry: { entryId: published.entryId }, callable: { submitTask: true } });
  const submitted = await f.call(bob, "submit_task", { agent: created.payload.ref, input: "Review this change", idempotencyKey: randomUUID() });
  expect(submitted.isError).toBe(false);
  expect((await f.call(bob, "get_task", { taskId: submitted.payload.taskId })).payload).toMatchObject({ taskId: submitted.payload.taskId });
  expect((await f.call(alice, "get_task", { taskId: submitted.payload.taskId })).payload.code).toBe("not_found");
  expect((await f.call(alice, "list_tasks", {})).payload.tasks).not.toContainEqual(expect.objectContaining({ taskId: submitted.payload.taskId }));
  const withdrawn = await f.call(alice, "unpublish_agent", { ref: created.payload.ref, expectedRevision: published.revision });
  expect(withdrawn.payload).toMatchObject({ enabled: false, revision: 2 });
  expect((await f.call(bob, "list_agent_entries", {})).payload.entries).not.toContainEqual(expect.objectContaining({ ref: created.payload.ref }));
  expect((await f.call(bob, "submit_task", { agent: created.payload.ref, input: "Again", idempotencyKey: randomUUID() })).payload.code).toBe("not_found");
});

test("the personal HTTP entry routes publish, list and withdraw with the same contract", async () => {
  const f = await fixture();
  const created = await f.call(await f.mcpToken(f.alice), "create_agent", { name: "HTTP entry", idempotencyKey: randomUUID() });
  const path = `/api/auth/v1/agent-entries/${created.payload.agentId}`;
  const published = await f.cookieCall(f.alice, path, "PUT", { expectedRevision: 1, audience: "registered", capabilities: { plugins: [], mcp: [] } });
  expect(published.status).toBe(200);
  const body = await published.json() as { entryId: string; revision: number };
  expect(body).toMatchObject({ agentId: created.payload.agentId, audience: "registered", revision: 1 });
  const listed = await f.cookieCall(f.alice, "/api/auth/v1/agent-entries");
  expect(await listed.json()).toContainEqual(expect.objectContaining({ entryId: body.entryId }));
  const withdrawn = await f.cookieCall(f.alice, path, "DELETE", { expectedRevision: body.revision });
  expect(withdrawn.status).toBe(200);
  expect(await withdrawn.json()).toMatchObject({ enabled: false, revision: 2 });
});

test("a group grant lets another account run the owner's Agent as its own task", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const bobToken = await f.mcpToken(f.bob);
  const created = await f.call(aliceToken, "create_agent", { idempotencyKey: randomUUID(), name: "共享审查员" });
  const group = f.accounts.createGroup({ name: "Reviewers" });
  f.accounts.setGroupMembers(group.groupId, [f.bob.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId }]);

  const published = await f.call(aliceToken, "publish_agent", { ref: created.payload.ref, expectedRevision: 1, audience: "granted" });
  expect(published.isError).toBe(false);
  const entries = await f.call(bobToken, "list_agent_entries", {});
  expect(entries.payload.entries).toContainEqual(expect.objectContaining({ ref: created.payload.ref, ownerLabel: "alice" }));
  const listed = await f.call(bobToken, "list_agents", {});
  expect(listed.payload.agents).toContainEqual(expect.objectContaining({
    ref: created.payload.ref, callable: expect.objectContaining({ submitTask: true }), entry: expect.objectContaining({ audience: "granted" }),
  }));
  const submitted = await f.call(bobToken, "submit_task", {
    agent: created.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID(),
  });
  expect(submitted.isError).toBe(false);
  let settled: Record<string, any> | undefined;
  for (let i = 0; i < 400; i += 1) {
    const view = await f.call(bobToken, "get_task", { taskId: submitted.payload.taskId });
    expect(view.isError).toBe(false);
    if (["completed", "failed", "cancelled"].includes(view.payload.status)) {
      settled = view.payload;
      break;
    }
    await Bun.sleep(25);
  }
  expect(settled).toBeDefined();
  expect(settled!.status).toBe("completed");
  expect(settled!.result.text).toContain("Done.");
  expect(settled!.agent).toMatchObject({ ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId });
  // The task belongs to the caller: the publisher cannot read it through MCP.
  const foreign = await f.call(aliceToken, "get_task", { taskId: submitted.payload.taskId });
  expect(foreign.isError).toBe(true);
  expect(foreign.payload.code).toBe("not_found");
});

test("management MCP tokens add and remove a read-only server while the usage preset is refused", async () => {
  const f = await fixture();
  const management = await f.mcpToken(f.alice);
  const added = await f.call(management, "add_mcp_server", { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/mcp" });
  expect(added.isError).toBe(false);
  expect(added.payload).toMatchObject({ serverId: "gitlab", label: "GitLab", readOnly: true });
  const listed = await f.call(management, "list_mcp_servers", {});
  expect(listed.payload.servers).toContainEqual({ serverId: "gitlab", label: "GitLab", transport: "streamable-http", readOnly: true });
  const removed = await f.call(management, "remove_mcp_server", { serverId: "gitlab" });
  expect(removed.isError).toBe(false);
  expect((await f.call(management, "list_mcp_servers", {})).payload.servers).toEqual([]);

  const issued = await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" });
  expect(issued.status).toBe(201);
  const usage = (await issued.json() as { token: string }).token;
  const refused = await f.call(usage, "add_mcp_server", { serverId: "other", label: "Other", url: "https://mcp.example.test/mcp" });
  expect(refused.isError).toBe(true);
  expect(refused.payload.code).toBe("scope_required");
  const refusedRemove = await f.call(usage, "remove_mcp_server", { serverId: "gitlab" });
  expect(refusedRemove.isError).toBe(true);
  expect(refusedRemove.payload.code).toBe("scope_required");
  // Another account's tenant has no such server; removal never crosses accounts.
  const bobManagement = await f.mcpToken(f.bob);
  const foreignRemove = await f.call(bobManagement, "remove_mcp_server", { serverId: "gitlab" });
  expect(foreignRemove.isError).toBe(true);
  expect(foreignRemove.payload.code).toBe("not_found");
});

test("no token discovers published Agents but cannot submit work", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const created = await f.call(aliceToken, "create_agent", { idempotencyKey: randomUUID(), name: "匿名可见" });
  const ownerAccess = await f.cookieCall(f.alice, `/api/admin/v1/agents/${created.payload.agentId}/owner-apply`, "POST", {
    expectedRevision: 1, patch: { pzoneAccess: "public" }, acknowledged: ["pzoneAccess"],
  });
  expect(ownerAccess.status).toBe(200);
  // The model-facing publish tool may not open an Agent to everyone; the owner publishes in the Console/CLI.
  const selfPublish = await f.call(aliceToken, "publish_agent", { ref: created.payload.ref, expectedRevision: 2, audience: "public" });
  expect(selfPublish).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  const published = await f.cookieCall(f.alice, `/api/auth/v1/agent-entries/${created.payload.agentId}`, "PUT", {
    expectedRevision: 2, audience: "public", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [],
  });
  expect(published.status).toBe(200);
  const listed = await f.rpc(null, "tools/call", { name: "list_agents", arguments: {} });
  expect(listed.status).toBe(200);
  const payload = JSON.parse(listed.body.result.content[0].text);
  expect(payload.agents).toContainEqual(expect.objectContaining({
    ref: created.payload.ref, callable: expect.objectContaining({ submitTask: false, reason: "anonymous_execution_required" }),
  }));
  const entries = await f.rpc(null, "tools/call", { name: "list_agent_entries", arguments: {} });
  expect(entries.status).toBe(200);
  expect(JSON.parse(entries.body.result.content[0].text).entries).toContainEqual(expect.objectContaining({ ref: created.payload.ref, ownerLabel: "alice" }));
  const denied = await f.rpc(null, "tools/call", { name: "submit_task", arguments: { agent: created.payload.ref, input: "x", idempotencyKey: randomUUID() } });
  const errorPayload = JSON.parse(denied.body.result.content[0].text);
  expect(errorPayload.code).toBe("auth_required");
  const createDenied = await f.rpc(null, "tools/call", { name: "create_agent", arguments: { name: "匿名创建", idempotencyKey: randomUUID() } });
  expect(JSON.parse(createDenied.body.result.content[0].text).code).toBe("auth_required");
});

test("an explicitly enabled public entry admits a bounded anonymous task through an MCP session capability", async () => {
  const f = await fixture();
  const owner = await f.mcpToken(f.alice);
  const created = await f.call(owner, "create_agent", { name: "Anonymous reviewer", idempotencyKey: randomUUID() });
  const selfPublish = await f.call(owner, "publish_agent", {
    ref: created.payload.ref, expectedRevision: 1, audience: "public", anonymousExecution: true,
  });
  expect(selfPublish).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  const published = await f.cookieCall(f.alice, `/api/auth/v1/agent-entries/${created.payload.agentId}`, "PUT", {
    expectedRevision: 1, audience: "public", anonymousExecution: true, capabilities: { plugins: [], mcp: [] }, knowledge: [],
  });
  expect(published.status).toBe(200);
  const initialized = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "anonymous-test", version: "1" } });
  expect(initialized.sessionId).toMatch(/^vgs_[0-9a-f]{64}$/u);
  const session = initialized.sessionId!;
  const submitted = await f.rpc(null, "tools/call", { name: "submit_task", arguments: { agent: created.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID() } }, 2, session);
  expect(submitted.status).toBe(200);
  const task = JSON.parse(submitted.body.result.content[0].text);
  expect(task.status).not.toBe("failed");
  expect(task.receipt).toMatch(/^vtr_[0-9a-f]{64}$/u);
  // The task-scoped receipt alone reads that task; it cannot read a different one or list tasks.
  const receiptRead = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId, receipt: task.receipt } });
  expect(JSON.parse(receiptRead.body.result.content[0].text).taskId).toBe(task.taskId);
  const wrongReceipt = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: "other-task", receipt: task.receipt } });
  expect(JSON.parse(wrongReceipt.body.result.content[0].text).code).toBe("not_found");
  // A second real task of the same guest still cannot be read with the first task's receipt (or vice versa).
  const secondSubmit = await f.rpc(null, "tools/call", { name: "submit_task", arguments: { agent: created.payload.ref, input: "MARK-OK", idempotencyKey: randomUUID() } }, 20, session);
  const second = JSON.parse(secondSubmit.body.result.content[0].text);
  expect((await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: second.taskId, receipt: task.receipt } })).body.result.content[0].text).toContain("not_found");
  expect((await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId, receipt: second.receipt } })).body.result.content[0].text).toContain("not_found");
  expect(JSON.parse((await f.rpc(null, "tools/call", { name: "list_tasks", arguments: {} })).body.result.content[0].text).code).toBe("auth_required");
  for (let i = 0; i < 400; i += 1) {
    const view = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId } }, 3, session);
    const payload = JSON.parse(view.body.result.content[0].text);
    if (["completed", "failed", "cancelled"].includes(payload.status)) { expect(payload.status).toBe("completed"); break; }
    await Bun.sleep(25);
  }
  const listed = await f.rpc(null, "tools/call", { name: "list_tasks", arguments: {} }, 4, session);
  expect(JSON.parse(listed.body.result.content[0].text).tasks.map((row: any) => row.taskId)).toContain(task.taskId);
  // No session capability or a different one cannot read the guest task.
  expect(JSON.parse((await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId } })).body.result.content[0].text).code).toBe("auth_required");
  const other = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05" });
  const foreign = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId } }, 5, other.sessionId!);
  expect(JSON.parse(foreign.body.result.content[0].text).code).toBe("not_found");
  // The same guest session can cancel/query only its own work, never publish or create an Agent.
  expect(JSON.parse((await f.rpc(null, "tools/call", { name: "create_agent", arguments: { name: "no" } }, 6, session)).body.result.content[0].text).code).toBe("scope_required");

  // A portable recovery code reattaches the same guest after the session capability is lost; it rotates on use.
  const recoveryCode = initialized.body.result.voxloom.recoveryCode as string;
  expect(recoveryCode).toMatch(/^vgr_[0-9a-f]{64}$/u);
  const recovered = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05", recoveryCode });
  expect(recovered.status).toBe(200);
  expect(recovered.sessionId).toMatch(/^vgs_[0-9a-f]{64}$/u);
  expect(recovered.sessionId).not.toBe(session);
  const rotated = recovered.body.result.voxloom.recoveryCode as string;
  expect(rotated).toMatch(/^vgr_[0-9a-f]{64}$/u);
  expect(rotated).not.toBe(recoveryCode);
  const recoveredView = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId } }, 7, recovered.sessionId!);
  expect(JSON.parse(recoveredView.body.result.content[0].text).taskId).toBe(task.taskId);
  // The task receipt is independent of the transport session and survives recovery.
  const receiptView = await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId, receipt: task.receipt } }, 70);
  expect(JSON.parse(receiptView.body.result.content[0].text).taskId).toBe(task.taskId);
  // The replaced session no longer identifies the guest, and the old recovery code cannot be replayed.
  expect(JSON.parse((await f.rpc(null, "tools/call", { name: "get_task", arguments: { taskId: task.taskId } }, 8, session)).body.result.content[0].text).code).toBe("auth_required");
  const replay = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05", recoveryCode });
  expect(replay.body.error.code).toBe(-32001);
  const malformed = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05", recoveryCode: "not-a-code" });
  expect(malformed.body.error.code).toBe(-32602);
});

test("anonymous execution stays off by default even for a public entry", async () => {
  const f = await fixture();
  const owner = await f.mcpToken(f.alice);
  const created = await f.call(owner, "create_agent", { name: "No anon", idempotencyKey: randomUUID() });
  const published = await f.cookieCall(f.alice, `/api/auth/v1/agent-entries/${created.payload.agentId}`, "PUT", {
    expectedRevision: 1, audience: "public", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [],
  });
  expect(published.status).toBe(200);
  const initialized = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05" });
  const denied = await f.rpc(null, "tools/call", { name: "submit_task", arguments: { agent: created.payload.ref, input: "x", idempotencyKey: randomUUID() } }, 2, initialized.sessionId);
  expect(JSON.parse(denied.body.result.content[0].text).code).toBe("anonymous_execution_required");
});

test("a published Agent is discoverable by another account but stays non-callable without a grant", async () => {
  const f = await fixture();
  const aliceToken = await f.mcpToken(f.alice);
  const bobToken = await f.mcpToken(f.bob);
  const created = await f.call(aliceToken, "create_agent", { idempotencyKey: randomUUID(), name: "公开审查员", access: "public" });
  expect(created.payload).toMatchObject({ access: "public", revision: 1 });
  const listed = await f.call(bobToken, "list_agents", {});
  const discovered = listed.payload.agents.find((agent: { agentId: string }) => agent.agentId === created.payload.agentId);
  expect(discovered).toMatchObject({ ownerAccountId: f.alice.user.userId, access: "public", callable: { submitTask: false, reason: "not_granted" } });
  const got = await f.call(bobToken, "get_agent", { ref: created.payload.ref });
  expect(got.payload).toMatchObject({ ref: created.payload.ref, callable: { submitTask: false } });
  const denied = await f.call(bobToken, "submit_task", { agent: created.payload.ref, input: "review", idempotencyKey: randomUUID() });
  expect(denied.isError).toBe(true);
  expect(denied.payload.code).toBe("not_granted");
});

test("list_models exposes a sanitized catalog and marks shared providers", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const listed = await f.call(token, "list_models", {});
  expect(listed.isError).toBe(false);
  expect(listed.payload.models).toContainEqual(expect.objectContaining({
    modelId: "shared:gpt-x", providerId: "shared", label: "GPT X", shared: true,
  }));
  const raw = JSON.stringify(listed.payload);
  expect(raw).not.toContain("secret-key");
  expect(raw).not.toContain("127.0.0.1");
});

test("deleting a group-granted Agent reports the reference instead of removing it", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "被授权助手" });
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId }]);
  await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: 1, enabled: false });
  const denied = await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 });
  expect(denied.isError).toBe(true);
  expect(denied.payload.code).toBe("agent_referenced");
  const httpDelete = await f.cookieCall(f.alice, `/api/admin/v1/agents/${created.payload.agentId}`, "DELETE", { expectedRevision: 2 });
  expect(httpDelete.status).toBe(409);
  expect(await httpDelete.json()).toMatchObject({ code: "agent_referenced" });
  const other = await f.mcpToken(f.bob);
  expect((await f.call(other, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 })).payload.code).toBe("not_found");
  // Only the platform-side grant blocked it: removing that grant lets the tenant delete proceed.
  f.accounts.setGroupAgents(group.groupId, []);
  expect((await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 })).payload.deleted).toBe(true);
});

test("a platform grant added during worker startup prevents the pending MCP deletion", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { name: "Keep me", idempotencyKey: randomUUID() });
  await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: 1, enabled: false });
  const group = f.accounts.createGroup({ name: "New grant" });
  f.pool.ensure = async accountId => {
    f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId }]);
    return f.leaves.get(accountId)!;
  };
  expect((await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 })).payload.code).toBe("agent_referenced");
  expect((await f.call(token, "get_agent", { ref: created.payload.ref })).payload.agentId).toBe(created.payload.agentId);
});

test("failed platform reference checks deny HTTP and MCP deletion without leaking group facts to another account", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice), other = await f.mcpToken(f.bob);
  const created = await f.call(token, "create_agent", { name: "Keep me", idempotencyKey: randomUUID() });
  await f.call(token, "update_agent", { ref: created.payload.ref, expectedRevision: 1, enabled: false });
  const read = spyOn(AccountStore.prototype, "groupsGrantedAgent").mockImplementation(() => { throw new Error("PRIVATE_DB_FAILURE"); });
  cleanups.push(() => read.mockRestore());
  const foreign = await f.call(other, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 });
  expect(foreign.payload.code).toBe("not_found");
  expect(read).not.toHaveBeenCalled();
  const denied = await f.call(token, "delete_agent", { ref: created.payload.ref, expectedRevision: 2 });
  expect(denied.payload.code).toBe("unavailable");
  expect(JSON.stringify(denied)).not.toContain("PRIVATE_DB_FAILURE");
  const http = await f.cookieCall(f.alice, `/api/admin/v1/agents/${created.payload.agentId}`, "DELETE", { expectedRevision: 2 });
  expect(http.status).toBe(503);
  expect(await http.text()).not.toContain("PRIVATE_DB_FAILURE");
  expect((await f.call(token, "get_agent", { ref: created.payload.ref })).payload.agentId).toBe(created.payload.agentId);
});

test("neither a hollow idempotency claim nor a completed receipt is reclaimed by age", async () => {
  const f = await fixture();
  const uid = f.alice.user.userId;
  const old = Date.now() - 31 * 86_400_000;
  expect(f.accounts.claimMcpIdempotency(uid, "create_agent", "stale", old)).toBe(true);
  expect(f.accounts.mcpIdempotency(uid, "create_agent", "stale")).toEqual({});
  expect(f.accounts.claimMcpIdempotency(uid, "create_agent", "stale")).toBe(false);
  f.accounts.completeMcpIdempotency(uid, "create_agent", "stale", { agentId: "x" });
  expect(f.accounts.claimMcpIdempotency(uid, "create_agent", "another")).toBe(true);
  expect(f.accounts.claimMcpIdempotency(uid, "create_agent", "stale")).toBe(false);
  expect(f.accounts.mcpIdempotency(uid, "create_agent", "stale")).toEqual({ agentId: "x" });
});

test("voxloom login then voxloom mcp serve works end to end without a manual profile", async () => {
  const f = await fixture();
  const cliPaths = resolvePaths(join(f.root, "cli-login-e2e"));
  const login = await runLogin(
    ["--server", f.parent.origin, "--username", "alice", "--password-stdin"],
    { paths: cliPaths, json: true, stdin: async () => "Account-password-123\n" },
  );
  expect(login.code).toBe(0);
  expect(login.stderr).toBe("");
  const input = (async function* () {
    yield new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: {} } })}\n`);
  })();
  const output: string[] = [];
  await runMcpServe(["--server", f.parent.origin], { paths: cliPaths, stdin: input, stdout: line => output.push(line) });
  const reply = JSON.parse(output.join("").trim());
  const info = JSON.parse(reply.result.content[0].text);
  expect(info.principal).toMatchObject({ userId: f.alice.user.userId, displayName: "alice" });
  expect(reply.result.isError).not.toBe(true);
});

test("the stdio bridge reaches the real endpoint with the saved login profile", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const cliPaths = resolvePaths(join(f.root, "cli-profile"));
  writeMcpSession(cliPaths, f.parent.origin, { token, accountId: f.alice.user.userId });
  const input = (async function* () {
    yield new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    yield new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_agent", arguments: { name: "经桥创建", idempotencyKey: randomUUID() } } })}\n`);
  })();
  const output: string[] = [];
  await runMcpServe(["--server", f.parent.origin], { paths: cliPaths, stdin: input, stdout: line => output.push(line) });
  const messages = output.join("").trim().split("\n").map(line => JSON.parse(line));
  expect(messages[0].result.serverInfo.name).toBe("voxloom-inbound-mcp");
  const created = JSON.parse(messages[1].result.content[0].text);
  expect(created.ref).toBe(`${f.alice.user.userId}/${created.agentId}`);
  expect(output.join("")).not.toContain(token);
});

test("knowledge job tools are listed and create_knowledge_base reaches the root KbCreateService once per idempotencyKey", async () => {
  // The collector parks until the job is aborted; the client is never needed before then.
  const collector = {
    async collect(_job: unknown, _dir: string, _progress: unknown, signal: AbortSignal) { await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); throw new Error("aborted"); },
    async preview() { return { roots: [], totals: { docs: 0, skipped: 0 } }; },
  };
  const f = await fixture({ kbCreate: { collector: collector as any, client: (() => ({})) as any, pollMs: 5, tickMs: 20, freeBytes: () => 2 ** 40 } });
  const token = await f.mcpToken(f.alice);
  const names = (await f.rpc(token, "tools/list", {})).body.result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toEqual(expect.arrayContaining(["preview_dingtalk_knowledge", "create_knowledge_base", "get_knowledge_job", "list_knowledge_jobs", "cancel_knowledge_job", "retry_knowledge_job"]));
  const args = { name: "钉钉库", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/a"] }, idempotencyKey: randomUUID() };
  const created = await f.call(token, "create_knowledge_base", args);
  expect(created.isError).toBe(false);
  expect(created.payload).toMatchObject({ name: "钉钉库", sourceKind: "dingtalk", agentIds: [] });
  expect(created.payload.files).toBeUndefined();
  const again = await f.call(token, "create_knowledge_base", args);
  expect(again.payload).toEqual(created.payload);
  const listed = await f.call(token, "list_knowledge_jobs", {});
  expect(listed.payload.jobs.map((job: { jobId: string }) => job.jobId)).toEqual([created.payload.jobId]);
  expect((await f.call(token, "get_knowledge_job", { jobId: created.payload.jobId })).payload.jobId).toBe(created.payload.jobId);
  expect((await f.call(token, "create_knowledge_base", { ...args, name: "其他" })).payload.code).toBe("idempotency_conflict");
  // Another account never sees it.
  const bobToken = await f.mcpToken(f.bob);
  expect((await f.call(bobToken, "get_knowledge_job", { jobId: created.payload.jobId })).payload.code).toBe("not_found");
});

test("conversation tools reach the account worker: open_conversation needs a Workbench connection, then list_conversations shows the thread", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { name: "会话助手", idempotencyKey: randomUUID() });
  expect(created.isError).toBe(false);
  expect((await f.call(token, "list_conversations", {})).payload).toEqual({ conversations: [] });
  // The fixture's worker has no Workbench connection yet (app.ts creates it in production).
  const unavailable = await f.call(token, "open_conversation", { agentId: created.payload.agentId });
  expect(unavailable.isError).toBe(true);
  expect(unavailable.payload.code).toBe("unavailable");
  const leafPaths = resolvePaths(f.leaves.get(f.alice.user.userId)!.root);
  const leafRegistry = Registry.open(leafPaths.registryDb);
  try { ensureWorkbenchConnection(leafRegistry, CredentialStore.open(leafPaths.credentialsFile)); } finally { leafRegistry.close(); }
  const opened = await f.call(token, "open_conversation", { agentId: created.payload.agentId });
  expect(opened.isError).toBe(false);
  expect(opened.payload).toMatchObject({ conversationId: `agent:${created.payload.agentId}`, created: true });
  const listed = await f.call(token, "list_conversations", {});
  expect(listed.payload.conversations).toHaveLength(1);
  expect(listed.payload.conversations[0]).toMatchObject({ installationId: opened.payload.installationId, provider: "workbench", state: "active", agentName: "会话助手" });
  const stale = await f.call(token, "set_conversation_state", { installationId: opened.payload.installationId, expectedRevision: opened.payload.revision + 9, action: "pause" });
  expect(stale.payload).toMatchObject({ code: "revision_conflict", details: { currentRevision: opened.payload.revision } });
  const paused = await f.call(token, "set_conversation_state", { installationId: opened.payload.installationId, expectedRevision: opened.payload.revision, action: "pause" });
  expect(paused.payload).toMatchObject({ state: "paused" });
  // A usage-preset credential may not change conversations; anonymous callers cannot list them.
  expect((await f.rpc(null, "tools/call", { name: "list_conversations", arguments: {} })).body.result.isError).toBe(true);
});

test("submit_task files: stored as private attachments, listed without path or hash, reach the run, and are bounded", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const agent = await f.call(token, "create_agent", { name: "File reader", idempotencyKey: randomUUID() });
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const file = { name: "notes.txt", mediaType: "text/plain", contentBase64: b64("FILE-MARKER-1234") };
  const key = randomUUID();
  const submitted = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "Summarize the attachment.", idempotencyKey: key, files: [file] });
  expect(submitted.isError).toBe(false);
  expect(submitted.payload.files).toEqual([{ name: "notes.txt", mediaType: "text/plain", sizeBytes: 16 }]);
  const view = await f.call(token, "get_task", { taskId: submitted.payload.taskId });
  expect(view.payload.files).toEqual([{ name: "notes.txt", mediaType: "text/plain", sizeBytes: 16 }]);
  const raw = JSON.stringify(view.payload);
  expect(raw).not.toContain("sha256");
  expect(raw).not.toContain("personal-inbound-files");
  for (let i = 0; i < 400; i += 1) {
    const status = (await f.call(token, "get_task", { taskId: submitted.payload.taskId })).payload.status;
    if (["completed", "failed", "cancelled"].includes(status)) break;
    await Bun.sleep(25);
  }
  expect(gatewayTexts.some(text => text.includes("notes.txt"))).toBe(true);

  // Replay with the same files returns the same task; different files under the same key conflict.
  const replay = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "Summarize the attachment.", idempotencyKey: key, files: [file] });
  expect(replay.payload.taskId).toBe(submitted.payload.taskId);
  const changed = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "Summarize the attachment.", idempotencyKey: key, files: [{ ...file, contentBase64: b64("OTHER") }] });
  expect(changed).toMatchObject({ isError: true, payload: { code: "idempotency_conflict" } });
  const withoutFiles = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "Summarize the attachment.", idempotencyKey: key });
  expect(withoutFiles).toMatchObject({ isError: true, payload: { code: "idempotency_conflict" } });

  // 600 KiB is over the per-file limit. The console's JSON body cap (128 KiB) currently refuses it at the transport before the
  // tool's own payload_too_large check can run, so either refusal is accepted here.
  const bigReply = await f.rpc(token, "tools/call", { name: "submit_task", arguments: { agent: agent.payload.ref, input: "x", idempotencyKey: randomUUID(),
    files: [{ name: "big.bin", mediaType: "application/octet-stream", contentBase64: Buffer.alloc(600 * 1024, 1).toString("base64") }] } });
  if (bigReply.status !== 413) expect(JSON.parse(bigReply.body.result.content[0].text).code).toBe("payload_too_large");
  const nine = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "x", idempotencyKey: randomUUID(), files: Array.from({ length: 9 }, () => file) });
  expect(nine).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
  for (const bad of [{ ...file, name: "../x" }, { ...file, mediaType: "nope" }, { ...file, contentBase64: "***" }, { ...file, extra: 1 }]) {
    const rejected = await f.call(token, "submit_task", { agent: agent.payload.ref, input: "x", idempotencyKey: randomUUID(), files: [bad] });
    expect(rejected).toMatchObject({ isError: true, payload: { code: "invalid_arguments" } });
  }

  // The web HTTP route does not accept files.
  const http = await f.cookieCall(f.alice, "/api/personal/v1/tasks", "POST", { agent: { ownerAccountId: agent.payload.ownerAccountId, agentId: agent.payload.agentId, revision: 1 }, input: "x", idempotencyKey: randomUUID(), files: [file] });
  expect(http.status).toBeGreaterThanOrEqual(400);

  // Anonymous sessions cannot attach files.
  const initialized = await f.rpc(null, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "anon", version: "1" } });
  const anon = await f.rpc(null, "tools/call", { name: "submit_task", arguments: { agent: agent.payload.ref, input: "x", idempotencyKey: randomUUID(), files: [file] } }, 2, initialized.sessionId);
  expect(JSON.parse(anon.body.result.content[0].text).code).toBe("auth_required");
});

test("get_task and task_events long-poll return early when the task progresses and keep the no-wait shape", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const fresh = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "快速助手" });
  const quick = await f.call(token, "submit_task", { agent: fresh.payload.ref, input: "hello", idempotencyKey: randomUUID() });
  const finished = await f.call(token, "get_task", { taskId: quick.payload.taskId, waitSeconds: 30 });
  expect(finished.payload.status).toBe("completed");
  expect(finished.payload.timedOut).toBe(false);
  expect(finished.payload.waited).toBeLessThan(25_000);

  const second = await f.call(token, "submit_task", { agent: fresh.payload.ref, input: "again", idempotencyKey: randomUUID() });
  const events = await f.call(token, "task_events", { taskId: second.payload.taskId, waitSeconds: 30 });
  expect(events.isError).toBe(false);
  expect(events.payload.events.length).toBeGreaterThan(0);
  expect(events.payload.timedOut).toBe(false);
  expect(events.payload.waited).toBeLessThan(25_000);
  expect((await f.call(token, "task_events", { taskId: second.payload.taskId })).payload).not.toHaveProperty("waited");
});

test("get_task long-poll times out cleanly on a running task and rejects out-of-range waitSeconds", async () => {
  const f = await fixture();
  const token = await f.mcpToken(f.alice);
  const fresh = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "等待助手" });
  const held = await f.call(token, "submit_task", { agent: fresh.payload.ref, input: "HOLD please", idempotencyKey: randomUUID() });
  expect(held.isError).toBe(false);
  expect((await f.call(token, "get_task", { taskId: held.payload.taskId })).payload).not.toHaveProperty("timedOut");
  const stalled = await f.call(token, "get_task", { taskId: held.payload.taskId, waitSeconds: 1, afterRevision: 999_999 });
  expect(stalled.isError).toBe(false);
  expect(stalled.payload.timedOut).toBe(false); // revision differs from afterRevision: returns at once
  const still = await f.call(token, "get_task", { taskId: held.payload.taskId, waitSeconds: 1 });
  expect(still.payload.timedOut).toBe(true);
  expect(still.payload.waited).toBeGreaterThanOrEqual(900);
  expect(still.payload.waited).toBeLessThan(5000);
  expect((await f.call(token, "get_task", { taskId: held.payload.taskId, waitSeconds: 61 })).payload.code).toBe("invalid_arguments");
  await f.call(token, "cancel_task", { taskId: held.payload.taskId });

});
