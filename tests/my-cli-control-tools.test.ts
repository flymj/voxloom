import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMy } from "../src/cli/my/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CONFIRMATION_REQUIRED_EXIT_CODE } from "../src/agent-config-cli.ts";
import { writeMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { canonicalOrigin } from "../src/cli/my/session.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const stop of cleanups.splice(0).reverse()) stop(); });
const TOKEN = `vlu_${"c".repeat(43)}`;

type Reply = { payload?: unknown; error?: string };
function setup(replies: Record<string, Reply> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-my-control-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "data"));
  const calls: Array<{ name: string; arguments: Record<string, unknown>; auth: string | null }> = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const body = await request.json() as Record<string, any>;
      const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result: value });
      if (body.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        calls.push({ name: body.params.name, arguments: body.params.arguments, auth: request.headers.get("authorization") });
        const r = replies[body.params.name] ?? { payload: { ok: true } };
        return reply(r.error !== undefined
          ? { isError: true, content: [{ type: "text", text: r.error }] }
          : { content: [{ type: "text", text: JSON.stringify(r.payload) }] });
      }
      return reply({});
    },
  });
  cleanups.push(() => server.stop(true));
  const origin = canonicalOrigin(`http://127.0.0.1:${server.port}`);
  return { paths, calls, origin };
}

async function login(env: ReturnType<typeof setup>) {
  // Reuse the real login flow's storage helpers: cookie session via saveSession, MCP via writeMcpSession.
  const { saveSession } = await import("../src/cli/my/session.ts");
  saveSession(env.paths, { origin: env.origin, accountId: "acct-1", username: "alice", secret: "e".repeat(43), expiresAt: Date.now() + 3_600_000 });
  writeMcpSession(env.paths, env.origin, { token: TOKEN, accountId: "acct-1" });
}

async function run(env: ReturnType<typeof setup>, args: string[], extra: Record<string, unknown> = {}) {
  return runMy([...args, "--server", env.origin], { paths: env.paths, json: false, ...extra } as never);
}

const CASES: Array<[string[], string, Record<string, unknown>]> = [
  [["memory", "list", "--agent", "a1", "--status", "pending", "--limit", "5"], "list_memories", { agentId: "a1", status: "pending", limit: 5 }],
  [["memory", "get", "--agent", "a1", "--candidate", "c1"], "get_memory", { agentId: "a1", candidateId: "c1" }],
  [["memory", "remember", "--agent", "a1", "--text", "likes tea", "--idempotency-key", "k1"], "remember", { agentId: "a1", text: "likes tea", idempotencyKey: "k1" }],
  [["memory", "recall", "--agent", "a1", "--query", "tea", "--limit", "3"], "recall_memory", { agentId: "a1", query: "tea", limit: 3 }],
  [["memory", "retire", "--agent", "a1", "--candidate", "c1", "--revision", "4"], "retire_memory", { agentId: "a1", candidateId: "c1", expectedRevision: 4 }],
  [["memory", "restore", "--agent", "a1", "--candidate", "c1"], "restore_memory", { agentId: "a1", candidateId: "c1" }],
  [["memory", "forget", "--agent", "a1", "--candidate", "c1", "--revision", "4", "--yes"], "forget_memory", { agentId: "a1", candidateId: "c1", expectedRevision: 4 }],
  [["conversation", "list"], "list_conversations", {}],
  [["conversation", "open", "--agent", "a1"], "open_conversation", { agentId: "a1" }],
  [["conversation", "state", "--installation", "i1", "--revision", "2", "--action", "pause"], "set_conversation_state", { installationId: "i1", expectedRevision: 2, action: "pause" }],
  [["conversation", "mode", "--installation", "i1", "--revision", "2", "--task-mode", "auto", "--reply-mode", "quiet"], "set_conversation_mode", { installationId: "i1", expectedRevision: 2, taskMode: "auto", replyMode: "quiet" }],
  [["account", "check", "--provider", "github"], "connect_account", { provider: "github", action: "check" }],
  [["account", "revoke", "--provider", "a1"], "connect_account", { provider: "a1", action: "revoke" }],
  [["operator", "users", "list"], "list_users", {}],
  [["operator", "users", "enable", "--user", "u1", "--revision", "3"], "set_user_enabled", { userId: "u1", enabled: true, expectedRevision: 3 }],
  [["operator", "users", "disable", "--user", "u1"], "set_user_enabled", { userId: "u1", enabled: false }],
  [["operator", "users", "channel-task", "--user", "u1", "--allowed", "false"], "set_channel_task_permission", { userId: "u1", allowed: false }],
  [["operator", "groups", "list"], "list_groups", {}],
  [["operator", "groups", "create", "--name", "G", "--description", "d"], "create_group", { name: "G", description: "d" }],
  [["operator", "groups", "update", "--group", "g1", "--members", "u1,u2", "--agent-refs", "none"], "update_group", { groupId: "g1", memberIds: ["u1", "u2"], agentRefs: [] }],
  [["operator", "groups", "delete", "--group", "g1"], "delete_group", { groupId: "g1" }],
  [["operator", "channels", "list"], "list_channels", {}],
  [["operator", "channels", "disable", "--connection", "k1", "--revision", "7"], "set_channel_enabled", { connectionId: "k1", expectedRevision: 7, enabled: false }],
  [["operator", "channels", "default-agent", "--connection", "k1", "--revision", "7", "--agent", "a9"], "set_channel_default_agent", { connectionId: "k1", expectedRevision: 7, defaultAgentId: "a9" }],
  [["operator", "installations", "list"], "list_installations", {}],
  [["operator", "installations", "bind", "--connection", "k1", "--conversation", "cv", "--agent", "a1"], "bind_installation", { connectionId: "k1", conversationId: "cv", agentId: "a1" }],
  [["operator", "installations", "state", "--installation", "i1", "--revision", "1", "--action", "unbind"], "set_installation_state", { installationId: "i1", expectedRevision: 1, action: "unbind" }],
  [["operator", "installations", "mode", "--installation", "i1", "--revision", "1", "--reply-mode", "quiet"], "set_installation_mode", { installationId: "i1", expectedRevision: 1, replyMode: "quiet" }],
  [["operator", "agent-exports", "list", "--state", "submitted"], "list_submitted_agent_exports", { state: "submitted" }],
  [["operator", "agent-exports", "import", "--export", "e1", "--model-id", "m", "--name", "N"], "import_agent_export", { exportId: "e1", modelId: "m", displayName: "N" }],
  [["operator", "agent-exports", "reject", "--export", "e1", "--reason", "no"], "reject_agent_export", { exportId: "e1", reason: "no" }],
  [["operator", "settings", "get"], "get_platform_settings", {}],
  [["operator", "default-model", "set", "--provider", "p", "--model", "m"], "set_default_model", { providerId: "p", model: "m" }],
  [["operator", "operator-accounts", "set", "--accounts", "a,b"], "set_operator_accounts", { accountIds: ["a", "b"] }],
];

test.each(CASES)("%j sends %s with exact arguments", async (args, tool, expected) => {
  const env = setup({ list_users: { payload: { users: [{ userId: "u1", enabled: true }] } } });
  await login(env);
  const result = await run(env, args);
  expect(result.code, result.stderr).toBe(0);
  expect(env.calls).toEqual([{ name: tool, arguments: expected, auth: `Bearer ${TOKEN}` }]);
});

test("rendering: --json prints the payload, plain output prints compact lines", async () => {
  const env = setup({ list_users: { payload: { users: [{ userId: "u1", enabled: true }] } } });
  await login(env);
  const plain = await run(env, ["operator", "users", "list"]);
  expect(plain.stdout).toContain("userId=u1  enabled=true");
  const json = await run(env, ["operator", "users", "list", "--json"], { json: true });
  expect(JSON.parse(json.stdout)).toEqual({ users: [{ userId: "u1", enabled: true }] });
});

test("account connect prints the verification URL and code", async () => {
  const env = setup({ connect_account: { payload: { status: "pending", step: { verificationUrl: "https://v.example/x", userCode: "ABCD" } } } });
  await login(env);
  const result = await run(env, ["account", "connect", "--provider", "dws"]);
  expect(env.calls[0]!.arguments).toEqual({ provider: "dws", action: "begin" });
  expect(result.stdout).toContain("https://v.example/x");
  expect(result.stdout).toContain("ABCD");
});

test("forget requires --yes on a non-TTY and never calls the tool", async () => {
  const env = setup();
  await login(env);
  const result = await run(env, ["memory", "forget", "--agent", "a1", "--candidate", "c1", "--revision", "1"], { prompt: async () => null });
  expect(result.code).toBe(CONFIRMATION_REQUIRED_EXIT_CODE);
  expect(env.calls).toEqual([]);
  const typed = await run(env, ["memory", "forget", "--agent", "a1", "--candidate", "c1", "--revision", "1"], { prompt: async () => "yes" });
  expect(typed.code).toBe(0);
  expect(env.calls.map((call) => call.name)).toEqual(["forget_memory"]);
});

test("a confirmation_required tool error is rendered and exits non-zero", async () => {
  const env = setup({ delete_group: { error: JSON.stringify({ code: "confirmation_required", message: "Delete group g1?", proposalId: "p1" }) } });
  await login(env);
  const result = await run(env, ["operator", "groups", "delete", "--group", "g1"]);
  expect(result.code).toBe(CONFIRMATION_REQUIRED_EXIT_CODE);
  expect(result.stderr).toContain("confirmation_required");
  expect(result.stderr).toContain("Delete group g1?");
  const json = await run(env, ["operator", "groups", "delete", "--group", "g1", "--json"], { json: true });
  expect(json.code).toBe(CONFIRMATION_REQUIRED_EXIT_CODE);
  expect(JSON.parse(json.stdout)).toMatchObject({ code: "confirmation_required", proposalId: "p1" });
});

test("other tool errors keep code and message with exit 2", async () => {
  const env = setup({ set_channel_enabled: { error: JSON.stringify({ code: "revision_conflict", message: "stale" }) } });
  await login(env);
  const result = await run(env, ["operator", "channels", "enable", "--connection", "k", "--revision", "1"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("revision_conflict: stale");
});

test("an awaiting_user_approval payload is printed", async () => {
  const env = setup({ set_default_model: { payload: { outcome: "awaiting_user_approval", approvalId: "ap1" } } });
  await login(env);
  const result = await run(env, ["operator", "default-model", "set", "--model", "m"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("awaiting_user_approval");
  expect(result.stdout).toContain("ap1");
});
