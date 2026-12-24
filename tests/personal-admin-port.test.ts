import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adminRefusal, ADMIN_REFUSAL_REASONS, type AdminRefusal } from "../src/accounts/personal-tools/admin-protocol.ts";
import { createAdminPort, type AdminReceiptFacts } from "../src/accounts/personal-tools/admin-port.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";
import { authorityForAccount, type RunAuthority } from "../src/accounts/run-authority.ts";
import type { FrozenSelfChange } from "../src/accounts/personal-tools/self-approvals.ts";
import { CHANGE_DECIDED_MESSAGES } from "../src/accounts/personal-tools/self-protocol.ts";
import { chatControlTools, toolError, ok, type ToolOutcome } from "../src/control/catalog.ts";
import type { ControlContext } from "../src/control/execute.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";

const own = authorityForAccount("alice");
const eligible = { provider: "workbench" as const, agentApiManagement: false, authority: own, delegated: false, sharedPlugins: false, rehearsal: false, wired: true };

test("adminRefusal checks in a fixed order", () => {
  expect(adminRefusal(eligible)).toBeNull();
  expect(adminRefusal({ ...eligible, provider: "routine", delegated: true, wired: false })).toBe("scheduled_run");
  for (const provider of ["agent", "a2a", "digital_twin", "mcp"] as const) expect(adminRefusal({ ...eligible, provider })).toBe("delegated_run");
  expect(adminRefusal({ ...eligible, delegated: true, sharedPlugins: true })).toBe("delegated_run");
  const host: RunAuthority = { principal: { kind: "host", hostAccountId: "alice" }, requester: { kind: "account", accountId: "alice" } };
  const other: RunAuthority = { principal: { kind: "account", accountId: "alice" }, requester: { kind: "account", accountId: "bob" } };
  const unbound: RunAuthority = { principal: { kind: "account", accountId: "alice" }, requester: { kind: "channel_member", sender: { subjectKind: "x", subjectId: "y" } as never, accountId: null } };
  for (const authority of [host, other, unbound]) expect(adminRefusal({ ...eligible, authority, sharedPlugins: true, rehearsal: true, wired: false })).toBe("not_account_owner");
  expect(adminRefusal({ ...eligible, sharedPlugins: true, rehearsal: true, wired: false })).toBe("shared_group_run");
  expect(adminRefusal({ ...eligible, rehearsal: true, wired: false })).toBe("rehearsal");
  expect(adminRefusal({ ...eligible, wired: false })).toBe("unavailable");
  for (const reason of Object.values(ADMIN_REFUSAL_REASONS)) expect(reason.length).toBeGreaterThan(4);
  expect(Object.keys(ADMIN_REFUSAL_REASONS).sort()).toEqual((["scheduled_run", "delegated_run", "not_account_owner", "shared_group_run", "rehearsal", "unavailable"] as AdminRefusal[]).sort());
});

const principal = { userId: "alice", displayName: "Alice", preset: "management" as const, channel: "chat" as const };
const signal = () => ({ signal: new AbortController().signal, deadlineAt: null });
const fakeContext = { principal, models: () => [{ id: "m" }], service: { mcpEntry: () => null } } as unknown as ControlContext;

function harness(over: { usable?: boolean; tenant?: TenantToolClient | null; context?: ControlContext | null; ownerInteractive?: boolean } = {}) {
  const log = { control: [] as string[], tenant: [] as string[], confirms: [] as Array<{ agentId: string; change: FrozenSelfChange }>, receipts: [] as AdminReceiptFacts[] };
  const tenant: TenantToolClient | null = over.tenant === undefined
    ? { async invoke(_p, name) { log.tenant.push(name); return ok({ agent: { agentId: "new-1" } }); } } : over.tenant;
  const port = createAdminPort({
    principal, tenant, currentAgent: { ownerAccountId: "alice", agentId: "current" },
    usable: async () => over.usable ?? true,
    ownerInteractive: over.ownerInteractive === true,
    context: () => over.context === undefined ? fakeContext : over.context,
    confirm: async (agentId, change) => { log.confirms.push({ agentId, change }); return { status: "applied" }; },
    receipt: facts => log.receipts.push(facts),
  });
  return { port, log };
}
// list_models only needs the injected context, so it exercises the control path without a real service.
const serverInfo = "list_models";

test("an unusable run, an unknown tool and a missing wiring are refused with stable codes", async () => {
  expect(await harness({ usable: false }).port.invoke(serverInfo, {}, signal())).toMatchObject({ ok: false, code: "admin_unavailable" });
  expect(await harness().port.invoke("approve_task", {}, signal())).toMatchObject({ ok: false, code: "unknown_tool" });
  expect(await harness().port.invoke("submit_task", {}, signal())).toMatchObject({ ok: false, code: "unknown_tool" });
  expect(await harness({ context: null }).port.invoke(serverInfo, {}, signal())).toMatchObject({ ok: false, code: "admin_unavailable" });
  expect(await harness({ tenant: null }).port.invoke("create_agent", { name: "x", idempotencyKey: "k" }, signal())).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
  const aborted = new AbortController(); aborted.abort();
  expect(await harness().port.invoke(serverInfo, {}, { signal: aborted.signal, deadlineAt: null })).toMatchObject({ ok: false, code: "admin_cancelled" });
});

test("update_agent accepts only the chat key set", async () => {
  const { port, log } = harness();
  const refused = await port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, skills: 1 }, signal());
  expect(refused).toMatchObject({ ok: false, code: "invalid_arguments" });
  expect((refused as { message: string }).message).toContain("CLI");
  for (const key of ["skills", "access", "memoryModelId"]) {
    expect(await port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, [key]: 1 }, signal())).toMatchObject({ ok: false, code: "invalid_arguments" });
  }
  expect(log.tenant).toEqual([]);
  expect(await port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "n", enabled: true, dryRun: true }, signal())).toMatchObject({ ok: true });
  expect(log.tenant).toEqual(["update_agent"]);
});

test("deleting the answering Agent is refused before anything is forwarded", async () => {
  const { port, log } = harness();
  // Lifecycle is proposal-only on the chat door: neither self-delete nor sibling delete is forwarded.
  expect(await port.invoke("delete_agent", { ref: "alice/current", expectedRevision: 2 }, signal())).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
  expect(log.tenant).toEqual([]);
  expect(log.receipts).toEqual([]);
  expect(await port.invoke("delete_agent", { ref: "alice/other", expectedRevision: 2 }, signal())).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
  expect(log.tenant).toEqual([]);
});

test("Agent-definition tools go to the tenant client and the rest to the control executor under the chat principal", async () => {
  const seen: unknown[] = [];
  const tenant: TenantToolClient = { async invoke(p, name, args) { seen.push([p, name, args]); return ok({ agent: { agentId: "n1" } }); } };
  const { port, log } = harness({ tenant });
  expect(await port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "x", dryRun: true }, signal())).toEqual({ ok: true, payload: { agent: { agentId: "n1" } } });
  expect(seen).toEqual([[principal, "update_agent", { ref: "alice/a1", expectedRevision: 1, name: "x", dryRun: true }]]);
  expect(await port.invoke(serverInfo, {}, signal())).toEqual({ ok: true, payload: { models: [{ id: "m" }] } });
  expect(log.receipts.map(r => r.tool)).toEqual(["update_agent"]);
});

test("an approved call tells the Agent what came of it, in the tool's own words", async () => {
  const friends = { request: () => null } as unknown as NonNullable<ControlContext["friends"]>;
  for (const confirmed of [{ status: "applied" as const, report: "The request was sent." }, { status: "failed" as const, failureCode: "user_not_found", report: "没有找到这个用户名。" }]) {
    const port = createAdminPort({
      principal, tenant: null, currentAgent: { ownerAccountId: "alice", agentId: "current" }, usable: async () => true, context: () => ({ ...fakeContext, friends }),
      confirm: async () => ({ status: "applied" }), proposeControl: async proposal => { expect(proposal).toMatchObject({ tool: "add_friend", args: { friend: "ann" } }); return confirmed; }, receipt: () => undefined,
    });
    expect(await port.invoke("invoke", { tool: "add_friend", args: { friend: "ann" } }, signal())).toMatchObject({ ok: true, payload: { status: confirmed.status, message: CHANGE_DECIDED_MESSAGES[confirmed.status], result: confirmed.report } });
  }
});

test("a widening update becomes an owner approval for the target Agent and never an error", async () => {
  const items = [{ key: "modelId", field: "modelId", tier: "confirm", before: "a", after: "b" }, { key: "displayName", field: "displayName", tier: "direct", before: "x", after: "y" },
    { key: "kb:1", field: "knowloomKbs", tier: "confirm", before: [], after: ["k"] }, { key: "kb:2", field: "knowloomKbs", tier: "confirm", before: [], after: ["j"] }];
  const tenant: TenantToolClient = { async invoke() { return toolError("confirmation_required", "needs owner", { items }); } };
  const { port, log } = harness({ tenant });
  const args = { ref: "alice/a7", expectedRevision: 5, name: "Y", model: "b", knowloomKbs: ["k", "j"], enabled: true, dryRun: false };
  const result = await port.invoke("update_agent", args, signal());
  expect(result).toEqual({ ok: true, payload: { status: "applied", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.applied, needsApproval: ["modelId", "knowloomKbs"] } });
  expect(log.confirms).toHaveLength(1);
  expect(log.confirms[0]!.agentId).toBe("a7");
  expect(log.confirms[0]!.change).toMatchObject({ kind: "agent_config", expectedRevision: 5, patch: { displayName: "Y", modelId: "b", knowloomKbs: ["k", "j"] } });
  expect(Object.keys(log.confirms[0]!.change.patch).sort()).toEqual(["displayName", "knowloomKbs", "modelId"]);
  expect(log.receipts).toEqual([{ tool: "update_agent", outcome: "applied", agentId: "a7" }]);
});

test("confirmation_required without usable confirm items stays an error", async () => {
  const tenant: TenantToolClient = { async invoke() { return toolError("confirmation_required", "needs owner", { items: [{ key: "k", field: "f", tier: "direct" }] }); } };
  const h = harness({ tenant });
  expect(await h.port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "n" }, signal())).toMatchObject({ ok: false, code: "confirmation_required", details: { items: expect.any(Array) } });
  expect(h.log.confirms).toEqual([]);
  const publish = await harness().port.invoke("publish_agent", { ref: "alice/a1", expectedRevision: 1, audience: "public" }, signal());
  expect(publish).toMatchObject({ ok: false, code: "confirmation_required", details: { proposal: { tool: "publish_agent" } } });
});

test("a proposal from any tool becomes a control approval; a confirmation without one stays an error", async () => {
  const proposal = { tool: "publish_agent", args: { ref: "alice/a1", expectedRevision: 3, audience: "public" }, agentId: "a1", summary: "将 Agent A 的发布范围从 granted 扩大到 public",
    items: [{ key: "audience", label: "受众", before: "granted", after: "public" }] };
  const proposals: Array<{ proposal: unknown; rev: number }> = [];
  const mk = (ctx: ControlContext) => {
    const log = { receipts: [] as AdminReceiptFacts[] };
    const port = createAdminPort({ principal, tenant: null, currentAgent: { ownerAccountId: "alice", agentId: "current" }, usable: async () => true, context: () => ctx,
      confirm: async () => ({ status: "applied" }), proposeControl: async (p, rev) => { proposals.push({ proposal: p, rev }); return { status: "applied" }; }, receipt: f => log.receipts.push(f) });
    return { port, log };
  };
  const base = { principal, service: { mcpEntry: () => null, addMcpServer: () => { throw new Error("must not run"); } } } as unknown as ControlContext;
  const publish = mk({ ...base, service: { mcpEntry: () => null } as never });
  // The real executor produces the proposal.
  const r = await publish.port.invoke("publish_agent", { ref: "alice/a1", expectedRevision: 3, audience: "public" }, signal());
  expect(r).toEqual({ ok: true, payload: { status: "applied", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.applied, needsApproval: ["受众"] } });
  expect(proposals[0]).toMatchObject({ rev: 3, proposal: { tool: "publish_agent", agentId: "a1", args: { audience: "public" }, items: [{ key: "audience", before: "granted", after: "public" }] } });
  expect(publish.log.receipts).toEqual([{ tool: "publish_agent", outcome: "applied", agentId: "a1" }]);
  const mcp = mk(base);
  const m = await mcp.port.invoke("add_mcp_server", { serverId: "s", label: "L", url: "https://x.example/mcp", readOnly: false }, signal());
  expect(m).toMatchObject({ ok: true, payload: { status: "applied", needsApproval: ["写权限"] } });
  expect(proposals[1]).toMatchObject({ rev: 0, proposal: { tool: "add_mcp_server", summary: "为 MCP 服务 L 开启写权限" } });
  // No proposal: stays an error, nothing recorded.
  const before = proposals.length;
  const tenant: TenantToolClient = { async invoke() { return toolError("confirmation_required", "needs owner"); } };
  const plain = createAdminPort({ principal, tenant, currentAgent: { ownerAccountId: "alice", agentId: "c" }, usable: async () => true, context: () => base, confirm: async () => ({ status: "applied" }),
    proposeControl: async (p, rev) => { proposals.push({ proposal: p, rev }); return { status: "applied" }; }, receipt: () => {} });
  expect(await plain.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "n" }, signal())).toMatchObject({ ok: false, code: "confirmation_required" });
  expect(proposals.length).toBe(before);
});

test("receipts are written for write and widening tools only, with agent and job ids", async () => {
  const tenant: TenantToolClient = { async invoke(_p, name) { return name === "update_agent" ? toolError("not_found", "gone") : ok({ agent: { agentId: "n1" } }); } };
  const { port, log } = harness({ tenant });
  await port.invoke(serverInfo, {}, signal());
  expect(log.receipts).toEqual([]);
  await port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "x", dryRun: true }, signal());
  // Lifecycle refusals never reach the tenant and write no receipt; update_agent still reaches it.
  await port.invoke("create_agent", { name: "x", idempotencyKey: "k" }, signal());
  await port.invoke("update_agent", { ref: "alice/zzz", expectedRevision: 1, name: "q" }, signal());
  expect(log.receipts).toEqual([{ tool: "update_agent", outcome: "refused", code: "not_found", agentId: "a1" }, { tool: "update_agent", outcome: "refused", code: "not_found", agentId: "zzz" }]);
  const effects = new Map(chatControlTools().map(t => [t.name, t.effect] as const));
  expect(effects.get("create_agent")).not.toBe("read");
  expect(effects.get(serverInfo)).toBe("read");
});

test("non-object payloads are wrapped, errors without a code are internal_error, throws never escape, oversize is refused", async () => {
  let next: () => ToolOutcome | Promise<ToolOutcome> = () => ok(["a", "b"]);
  const tenant: TenantToolClient = { async invoke() { return await next(); } };
  const { port } = harness({ tenant });
  const call = () => port.invoke("update_agent", { ref: "alice/a1", expectedRevision: 1, name: "x", dryRun: true }, signal());
  expect(await call()).toEqual({ ok: true, payload: { result: ["a", "b"] } });
  next = () => ({ isError: true, payload: "boom" });
  expect(await call()).toEqual({ ok: false, code: "internal_error", message: "操作未能完成。" });
  next = () => { throw new Error("secret /path"); };
  expect(await call()).toEqual({ ok: false, code: "internal_error", message: "操作未能完成。" });
  next = () => ok({ text: "x".repeat(70_000) });
  expect(await call()).toMatchObject({ ok: false, code: "result_too_large" });
  next = () => toolError("revision_conflict", "changed", { currentRevision: 9 });
  expect(await call()).toEqual({ ok: false, code: "revision_conflict", message: "changed", details: { currentRevision: 9 } });
});

test("memory tools default agentId to the answering Agent and receipt the Agent id", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const context = { principal, personalMemory: {
    remember: (scope: { agentId: string }, input: Record<string, unknown>) => { seen.push({ scope, input }); return { kind: "entry", candidateId: "c1", shortCode: "ABC234", revision: 1, status: "active", use: "profile", forgetEpoch: 0, title: "t" }; },
    list: (scope: { agentId: string }) => { seen.push({ scope }); return { entries: [], forgetEpoch: 0 }; },
  }, agents: { list: () => [{ ownerAccountId: "alice", agentId: "current" }, { ownerAccountId: "alice", agentId: "other" }], get: () => null }, service: {} } as unknown as ControlContext;
  const { port, log } = harness({ context });
  expect(await port.invoke("remember", { text: "用 pnpm", idempotencyKey: "k" }, signal())).toMatchObject({ ok: true, payload: { candidateId: "c1" } });
  expect(await port.invoke("list_memories", {}, signal())).toMatchObject({ ok: true });
  expect(await port.invoke("list_memories", { agentId: "other" }, signal())).toMatchObject({ ok: true });
  expect(seen.map(item => (item.scope as { agentId: string }).agentId)).toEqual(["current", "current", "other"]);
  expect(log.receipts).toEqual([{ tool: "remember", outcome: "applied", agentId: "current" }]);
  expect(await port.invoke("get_memory", { agentId: "ghost", candidateId: "c" }, signal())).toMatchObject({ ok: false, code: "not_found" });
});

test("a private run's host-bound current Agent opens only the initiating account's memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "admin-current-memory-"));
  const manager = new PersonalMemoryManager(dir);
  try {
    const personalMemory = createPersonalMemoryService({ manager });
    const currentAgent = { ownerAccountId: "platform", agentId: "channel-agent" };
    const binding = { accountId: "alice", ...currentAgent };
    const context = { principal, personalMemory, agents: { list: () => [], get: () => null }, service: {} } as unknown as ControlContext;
    personalMemory.remember({ accountId: "platform", agentId: currentAgent.agentId }, { text: "平台秘密", idempotencyKey: "platform" });
    personalMemory.remember({ accountId: "bob", agentId: currentAgent.agentId }, { text: "鲍勃秘密", idempotencyKey: "bob" });
    let usable = true;
    const port = (currentMemoryAgent?: typeof binding) => createAdminPort({
      principal, tenant: null, currentAgent, currentMemoryAgent, context: () => context,
      usable: async () => usable, confirm: async () => ({ status: "applied" }), receipt: () => {},
    });
    const bound = port(binding);
    expect(await bound.invoke("remember", { text: "个人知识库偏好", idempotencyKey: "alice" }, signal())).toMatchObject({ ok: true });
    const listed = await bound.invoke("list_memories", { agentId: currentAgent.agentId }, signal());
    expect(listed).toMatchObject({ ok: true, payload: { entries: [{ excerpt: "个人知识库偏好" }] } });
    expect(await bound.invoke("recall_memory", { query: "知识库", limit: 10 }, signal())).toMatchObject({ ok: true, payload: { hits: [{ excerpt: "个人知识库偏好" }] } });
    expect(await bound.invoke("list_memories", { agentId: "another-hidden-agent" }, signal())).toMatchObject({ ok: false, code: "not_found" });
    expect(await executeControlTool("list_memories", { agentId: currentAgent.agentId, currentMemoryAgent: binding }, context)).toMatchObject({ isError: true, payload: { code: "not_found" } });
    // Public/group runs omit the host capability; neither they nor mismatched bindings gain visibility.
    for (const candidate of [undefined, { ...binding, accountId: "bob" }, { ...binding, ownerAccountId: "bob" }, { ...binding, agentId: "another-hidden-agent" }]) {
      expect(await port(candidate).invoke("list_memories", {}, signal())).toMatchObject({ ok: false, code: "not_found" });
    }
    // A reused generic context cannot smuggle an older run's binding into an unbound call.
    context.currentMemoryAgent = binding;
    expect(await port().invoke("list_memories", {}, signal())).toMatchObject({ ok: false, code: "not_found" });
    delete context.currentMemoryAgent;
    expect(personalMemory.list({ accountId: "platform", agentId: currentAgent.agentId }).entries).toMatchObject([{ excerpt: "平台秘密" }]);
    expect(personalMemory.list({ accountId: "bob", agentId: currentAgent.agentId }).entries).toMatchObject([{ excerpt: "鲍勃秘密" }]);
    usable = false;
    expect(await bound.invoke("list_memories", {}, signal())).toMatchObject({ ok: false, code: "admin_unavailable" });
    expect(context).not.toHaveProperty("currentMemoryAgent");
  } finally { manager.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("set_conversation_* default to the run's own installation only when the port was given one", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const tenant: TenantToolClient = { async invoke(_p, name, args) {
    // set_conversation_mode is undone by its recorded prior value (D3): the host reads the conversation just before the write.
    if (name === "list_conversations") return ok({ conversations: [{ installationId: "inst-1", taskMode: "conversation", replyMode: "mention_only", revision: 1 }] });
    seen.push(args); return ok({ revision: 2 });
  } };
  const proposed: Array<Record<string, unknown>> = [];
  const make = (currentInstallation: { installationId: string } | null) => createAdminPort({
    principal, tenant, currentAgent: { ownerAccountId: "alice", agentId: "current" }, currentInstallation,
    usable: async () => true, context: () => fakeContext, confirm: async () => ({ status: "applied" }), receipt: () => {},
    proposeControl: async proposal => { proposed.push(proposal.args); return { status: "applied" }; },
  });
  await make({ installationId: "inst-1" }).invoke("set_conversation_state", { expectedRevision: 1, action: "pause" }, signal());
  // set_conversation_mode is direct: forwarded with the defaulted installation, not held as a proposal.
  await make({ installationId: "inst-1" }).invoke("set_conversation_mode", { expectedRevision: 1, taskMode: "answer_only" }, signal());
  await make({ installationId: "inst-1" }).invoke("set_conversation_state", { installationId: "other", expectedRevision: 1, action: "pause" }, signal());
  await make(null).invoke("set_conversation_state", { expectedRevision: 1, action: "pause" }, signal());
  expect(seen.map(args => args.installationId)).toEqual(["inst-1", "inst-1", "other", undefined]);
  expect(proposed).toEqual([]);
});

test("operator tools are refused with operator_required unless the run's principal is an operator; then they run on the root executor", async () => {
  const seen: Array<{ name: string; operator: boolean | undefined }> = [];
  const root = { principal, service: {}, platform: undefined } as unknown as ControlContext;
  const build = (operator: boolean) => {
    const log = { receipts: [] as AdminReceiptFacts[] };
    const tenant: TenantToolClient = { async invoke() { throw new Error("operator tools never go to the tenant"); } };
    const port = createAdminPort({
      principal: operator ? { ...principal, operator: true as const } : principal, tenant, currentAgent: { ownerAccountId: "alice", agentId: "current" },
      usable: async () => true, confirm: async () => ({ status: "applied" }), receipt: facts => log.receipts.push(facts),
      context: () => { seen.push({ name: "context", operator }); return root; },
    });
    return { port, log };
  };
  const refused = build(false);
  expect(await refused.port.invoke("list_users", {}, signal())).toMatchObject({ ok: false, code: "operator_required" });
  expect(await refused.port.invoke("set_user_enabled", { userId: "u", enabled: false }, signal())).toMatchObject({ ok: false, code: "operator_required" });
  expect(seen).toEqual([]);
  // An operator principal reaches the control executor; without a platform port (revoked mid-run) the executor itself refuses.
  const allowed = build(true);
  expect(await allowed.port.invoke("list_users", {}, signal())).toMatchObject({ ok: false, code: "operator_required" });
  expect(seen).toEqual([{ name: "context", operator: true }]);
});

test("an operator tool call without a platform port is refused by the executor and creates no approval", async () => {
  const proposals: Array<{ tool: string; summary: string; rev: number }> = [];
  const base = { principal: { ...principal, operator: true as const }, service: {} } as unknown as ControlContext;
  const port = createAdminPort({
    principal: { ...principal, operator: true as const }, tenant: null, currentAgent: { ownerAccountId: "alice", agentId: "current" }, usable: async () => true,
    context: () => base, confirm: async () => ({ status: "applied" }), proposeControl: async (p, rev) => { proposals.push({ tool: p.tool, summary: p.summary, rev }); return { status: "applied" }; }, receipt: () => {},
  });
  expect(await port.invoke("delete_group", { groupId: "g1" }, signal())).toMatchObject({ ok: false, code: "operator_required" });
  expect(proposals).toEqual([]);
});

test("create_knowledge_base from attachments is rewritten from the run's own files; the model cannot name host paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "admin-port-kb-"));
  try {
    const made = (filename: string, text: string) => {
      const bytes = new TextEncoder().encode(text); const path = join(dir, `${Math.random()}`); writeFileSync(path, bytes);
      return { filename, mime: "text/markdown", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), path };
    };
    let files = [made("a.md", "one"), made("A.md", "two"), made("b.pdf", "three")];
    const creates: unknown[] = [];
    const accounts = { mcpIdempotencyRecord: () => null, claimMcpIdempotency: () => true, completeMcpIdempotency: () => {}, mcpIdempotencyTransaction: (fn: () => unknown) => fn() };
    const job = { jobId: "11111111-2222-3333-4444-555555555555", name: "库", sourceKind: "upload", state: "awaiting_upload", percent: 0, phases: [], kbRef: null, error: null, report: null, agentIds: [], boundAgentIds: [], createdAt: 1, updatedAt: 2 };
    const kbPort = {
      hasCollector: () => true, get: () => job, list: () => ({ jobs: [] }), cancel: async () => job, retry: () => job, preview: async () => ({}),
      create: (_a: string, body: { source: { files: Array<{ relPath: string }> } }) => { creates.push(body); return { ...job, files: body.source.files.map((f, i) => ({ fileId: `f${i}`, relPath: f.relPath, size: 1, received: 0 })) }; },
      uploadChunk: (_a: string, _j: string, fileId: string, offset: number, bytes: Uint8Array) => ({ fileId, received: offset + bytes.length }),
      startJob: () => ({ ...job, state: "queued" }),
    };
    const mk = () => createAdminPort({
      principal, tenant: null, currentAgent: { ownerAccountId: "alice", agentId: "current" }, usable: async () => true,
      currentFiles: () => files,
      context: () => ({ principal, knowledgeJobs: { port: kbPort, accounts } } as unknown as ControlContext),
      confirm: async () => ({ status: "applied" }), receipt: () => {},
    });
    const call = (source: unknown) => mk().invoke("create_knowledge_base", { name: "库", source, idempotencyKey: "k" }, signal());
    expect(await call({ kind: "attachments" })).toMatchObject({ ok: true, payload: { jobId: job.jobId, state: "queued" } });
    // Names are deduplicated case-insensitively before the service sees them.
    expect(creates[0]).toMatchObject({ source: { kind: "upload", files: [{ relPath: "a.md" }, { relPath: "A (2).md" }, { relPath: "b.pdf" }] } });
    files = [];
    expect(await call({ kind: "attachments" })).toMatchObject({ ok: false, code: "invalid_arguments", message: expect.stringContaining("no attachments in this message") });
    files = [made("a.md", "one")];
    expect(await call({ kind: "upload_from_host", files: [{ relPath: "x.md", size: 1, sha256: "0".repeat(64), path: "/etc/passwd" }] })).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(creates).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an owner-interactive chat door turns create/delete into lifecycle proposals, never direct writes", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tenant: TenantToolClient = {
    async invoke(_p, name, args) { calls.push({ name, args }); return ok({ dryRun: true, valid: true }); },
  };
  const { port, log } = harness({ ownerInteractive: true, tenant });
  const del = await port.invoke("delete_agent", { ref: "alice/other", expectedRevision: 2 }, signal());
  expect(del).toMatchObject({ ok: true, payload: { status: "applied" } });
  expect(calls).toEqual([]);
  expect(log.confirms.map((c) => c.change.kind)).toEqual(["agent_delete"]);
  const cre = await port.invoke("create_agent", { name: "Fresh", model: "m", thinkingEffort: "auto", idempotencyKey: "k" }, signal());
  expect(cre).toMatchObject({ ok: true, payload: { status: "applied", needsApproval: ["displayName", "modelId", "thinkingEffort"] } });
  // create_agent validates via a read-only dryRun against the tenant before proposing; it never writes directly.
  expect(calls).toHaveLength(1);
  expect(calls[0]!.name).toBe("create_agent");
  expect(calls[0]!.args).toMatchObject({ name: "Fresh", model: "m", dryRun: true });
  expect(log.confirms.map((c) => c.change.kind)).toEqual(["agent_delete", "agent_create"]);
  // The answering Agent still cannot delete itself.
  expect(await port.invoke("delete_agent", { ref: "alice/current", expectedRevision: 2 }, signal())).toMatchObject({ ok: false, code: "agent_in_use" });
});

test("create_agent preflight and frozen proposal share flat-over-nested configuration precedence", async () => {
  const previews: unknown[] = [];
  const { port, log } = harness({
    ownerInteractive: true,
    tenant: {
      async invoke(_principal, _name, args) {
        previews.push(args.configuration);
        return ok({ dryRun: true, valid: true });
      },
    },
  });
  const configuration = {
    thinkingEffort: "low", backupModelId: "old-backup",
    limits: { maxConcurrentTasks: 2 }, discloseCodePaths: true,
  };
  const expected = { ...configuration, thinkingEffort: "auto", backupModelId: null, discloseCodePaths: false };
  const result = await port.invoke("create_agent", {
    name: "Fresh", idempotencyKey: "create", configuration,
    thinkingEffort: "auto", backupModelId: null, discloseCodePaths: false,
  }, signal());
  expect(result).toMatchObject({ ok: true, payload: { status: "applied" } });
  expect(previews).toEqual([expected]);
  expect(log.confirms[0]?.change.patch).toEqual({ name: "Fresh", ...expected });
});

test("create_agent refuses invalid fields upfront before proposing to the owner, with the tenant's reason and next steps", async () => {
  const tenant: TenantToolClient = {
    async invoke(_p, name, args) {
      expect(name).toBe("create_agent");
      expect(args.dryRun).toBe(true);
      return toolError("invalid_arguments", "Cannot create Agent (1 field refused):\n- thinkingEffort: Model magpie:sol offers no thinking-effort control. Next: Omit thinkingEffort.", {
        problems: [{ field: "thinkingEffort", code: "thinking_effort_unsupported" }],
      });
    },
  };
  const { port, log } = harness({ ownerInteractive: true, tenant });
  const res = await port.invoke("create_agent", { name: "Debug大屎", model: "magpie:sol", thinkingEffort: "high", idempotencyKey: "k" }, signal());
  expect(res).toMatchObject({ ok: false, code: "invalid_arguments", details: { problems: [{ field: "thinkingEffort", code: "thinking_effort_unsupported" }] } });
  expect((res as { message: string }).message).toContain("thinkingEffort");
  expect((res as { message: string }).message).toContain("Nothing was proposed to the owner.");
  expect(log.confirms).toEqual([]);
  expect(log.receipts).toEqual([{ tool: "create_agent", outcome: "refused", code: "invalid_arguments" }]);
});

test("invoke accepts args either as an object or as a JSON object string (for OpenAI strict schemas)", async () => {
  const { port, log } = harness();
  const res = await port.invoke("invoke", { tool: "update_agent", args: JSON.stringify({ ref: "alice/a1", expectedRevision: 1, name: "flyclaw", dryRun: true }) }, signal());
  expect(res).toMatchObject({ ok: true });
  expect(log.tenant).toEqual(["update_agent"]);
  expect(await port.invoke("invoke", { tool: "update_agent", args: "{not-json" }, signal())).toMatchObject({ ok: false, code: "invalid_arguments" });
  expect(await port.invoke("invoke", { tool: "update_agent", args: "[1,2]" }, signal())).toMatchObject({ ok: false, code: "invalid_arguments" });
});
