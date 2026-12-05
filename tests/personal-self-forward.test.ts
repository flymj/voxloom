import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { LinkChannel, type LinkTransport } from "../src/executor/link-channel.ts";
import { invokeSelfThroughLink } from "../src/executor/self-forward.ts";
import { linkSchemas } from '../src/executor/link-server.ts';
import type { DingTalkMessageResult } from '../src/accounts/personal-tools/dingtalk-message-protocol.ts';
import { describeSelf } from "../src/accounts/personal-tools/self-context.ts";
import { connectedAccountAwareness } from "../src/accounts/personal-tools/account-awareness.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const described = describeSelf({ displayName: "Demo", agentId: "agent-1", revision: 1, modelId: "model", thinkingEffort: null,
  skillNames: [], knowledgeBaseCount: 0, owned: true, ownerDisplayName: null, sourceProvider: "web", machinesAvailable: false,
  defaultProviderSkills: false, operations: [] });
const context = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 });

async function pair() {
  const holder: { server?: LinkChannel; client?: LinkChannel } = {};
  const transport = (target: "server" | "client"): LinkTransport => ({
    write: bytes => queueMicrotask(() => holder[target]?.receive(bytes)),
    close: () => queueMicrotask(() => holder[target]?.closed()),
  });
  holder.server = new LinkChannel({ side: "server", secret: "self-forward-test-secret", transport: transport("client") });
  holder.client = new LinkChannel({ side: "client", secret: "self-forward-test-secret", transport: transport("server") });
  cleanup.push(() => { holder.client!.close(); holder.server!.close(); });
  await Promise.all([holder.server.ready, holder.client.ready]);
  return { server: holder.server, client: holder.client };
}

test("a new executor falls back to the unchanged describe call on an old host", async () => {
  const { server, client } = await pair();
  const calls: unknown[] = [];
  server.register("self.invoke", { params: z.unknown(), codes: [], handler: params => { calls.push(params); return described; } });
  expect(await invokeSelfThroughLink(client, "run-1", "describe", {}, context())).toEqual(described);
  expect(calls).toEqual([{ runRef: "run-1", operation: "describe", args: {} }]);
});

test("a current host supplies the extended description without invoking the legacy method", async () => {
  const { server, client } = await pair();
  const extended = { ...described, skills: { ...described.skills, default_provider: null },
    connected_accounts: connectedAccountAwareness({ accounts: [], nativeBridge: false, allowedActionIds: [] }) };
  server.register("self.describe_context", { params: z.object({ runRef: z.literal("run-1") }).strict(), codes: [], handler: () => extended });
  expect(await invokeSelfThroughLink(client, "run-1", "describe", {}, context())).toEqual(extended);
});

test.each(["self_unavailable", "self_cancelled", "self_timed_out", "self_failed"])("%s from the extended method must not trigger a second call", async code => {
  const { server, client } = await pair();
  let legacyCalls = 0;
  server.register("self.describe_context", { params: z.unknown(), codes: [code], handler: () => { throw new Error(code); } });
  server.register("self.invoke", { params: z.unknown(), codes: [], handler: () => { legacyCalls += 1; return described; } });
  await expect(invokeSelfThroughLink(client, "run-1", "describe", {}, context())).rejects.toMatchObject({ code });
  expect(legacyCalls).toBe(0);
});

test("malformed extended results are refused without falling back", async () => {
  const { server, client } = await pair();
  let legacyCalls = 0;
  server.register("self.describe_context", { params: z.unknown(), codes: [], handler: () => ({ ...described, private_path: "/secret" }) });
  server.register("self.invoke", { params: z.unknown(), codes: [], handler: () => { legacyCalls += 1; return described; } });
  await expect(invokeSelfThroughLink(client, "run-1", "describe", {}, context())).rejects.toThrow();
  expect(legacyCalls).toBe(0);
});

test("configuration changes continue through the original mutation endpoint", async () => {
  const { server, client } = await pair();
  const args = { expected_revision: 1, patch: { displayName: "Renamed" } };
  const result = { agent_revision: 2, effective: "future_run", changed: ["displayName"] };
  server.register("self.invoke", { params: z.unknown(), codes: [], handler: params => {
    expect(params).toEqual({ runRef: "run-1", operation: "update_config", args }); return result;
  } });
  expect(await invokeSelfThroughLink(client, "run-1", "update_config", args, context())).toEqual(result);
});

test('robot send and delivery status preserve typed results over the executor link', async () => {
  const { server, client } = await pair();
  const result: DingTalkMessageResult = { delivery_id: '33333333-3333-4333-8333-333333333333', user_id: '172049', sender: 'channel_robot', status: 'queued', error_code: null };
  const calls: unknown[] = [];
  server.register('self.invoke', { params: linkSchemas.selfParams, result: linkSchemas.selfResult, codes: [], handler: p => { calls.push(p); return result; } });
  const args = { user_id: '172049', text: '你好\n指南', idempotency_key: 'guide' };
  expect(await invokeSelfThroughLink(client, 'run-1', 'send_dingtalk_message', args, context())).toEqual(result);
  result.status = 'sent';
  expect(await invokeSelfThroughLink(client, 'run-1', 'dingtalk_message_status', { delivery_id: result.delivery_id }, context())).toEqual(result);
  expect(calls).toEqual([{ runRef: 'run-1', operation: 'send_dingtalk_message', args }, { runRef: 'run-1', operation: 'dingtalk_message_status', args: { delivery_id: result.delivery_id } }]);
});

test.each(['no_conversation_source', 'scheduled_run', 'legacy_source'] as const)('schedule destination reason %s survives the fixed-code executor link', async reason => {
  const { server, client } = await pair();
  const code = `self_destination_unsupported_${reason}`;
  server.register('self.invoke', { params: linkSchemas.selfParams, codes: [code], handler: () => { throw new Error(code); } });
  await expect(invokeSelfThroughLink(client, 'run-1', 'schedule_create', { message: 'm', schedule: { kind: 'daily', time: '09:00' }, destination: 'conversation' }, context())).rejects.toMatchObject({
    code: 'self_destination_unsupported', details: { reason, supported: ['task_page'] },
  });
});

test('group schedule refusal retains the exact owner reason across the link', async () => {
  const { server, client } = await pair();
  server.register('self.invoke', { params: linkSchemas.selfParams, codes: ['self_schedule_forbidden'], handler: () => { throw new Error('self_schedule_forbidden'); } });
  await expect(invokeSelfThroughLink(client, 'run-1', 'schedule_delete', { schedule_id: '11111111-1111-4111-8111-111111111111', expected_revision: 1 }, context())).rejects.toMatchObject({
    code: 'self_schedule_forbidden', details: { reason: 'not_shared_identity_owner' },
  });
});


test("schedule_get crosses the production executor link with full requirements", async () => {
  const { server, client } = await pair();
  const id = "11111111-1111-4111-8111-111111111111";
  const result = { schedule_id: id, revision: 1, enabled: true, message: "完整要求".repeat(2000),
    schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, timezone: "Asia/Shanghai",
    summary: "每天 09:00", next_run_at: "2026-10-21T09:00:00+08:00", destination: { kind: "task_page" } };
  server.register("self.invoke", { params: linkSchemas.selfParams, codes: [], handler: params => {
    expect(params).toMatchObject({ runRef: "run-1", operation: "schedule_get", args: { schedule_id: id } }); return result;
  } });
  expect(await invokeSelfThroughLink(client, "run-1", "schedule_get", { schedule_id: id }, context())).toEqual(result);
});
