// Fewer confirmation cards: the simple setters are direct again because the host records the value it read just before the write and
// undoes by writing it back. Real PersonalToolsService (app door and chat port), a fake platform, a fake tenant.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { AdminRevisionConflictError } from "../src/admin/admin-service.ts";
import { ok, toolError, type ControlPrincipal } from "../src/control/catalog.ts";
import { GATED_TOOLS } from "../src/control/confirm-tier.ts";
import { inverseCall } from "../src/control/change-receipts.ts";
import { readPriorState } from "../src/control/prior-state.ts";
import type { PlatformPort } from "../src/control/operator-tools.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

const A = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller: ControlPrincipal = { userId: A, displayName: "a", preset: "management" };

function fixture(options: { tenantReadable?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-change-setters-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const state = {
    conversation: { installationId: "conv-1", taskMode: "conversation", replyMode: "mention_only", revision: 3 },
    installation: { installationId: "inst-1", connectionId: "c1", conversationId: "cid-1", agentId: "a1", state: "active", taskMode: "conversation", replyMode: "mention_only", revision: 7 },
    channel: { connectionId: "c1", revision: 2, defaultAgentId: null as string | null },
    permission: new Map<string, boolean>(),
    writes: [] as string[],
  };
  const guard = (expected: number, current: number) => { if (expected !== current) throw new AdminRevisionConflictError(current); };
  const platform = {
    accounts: {
      getUser: (id: string) => id === "u2" ? { userId: id } : null,
      channelTaskPermission: (id: string) => state.permission.get(id) ?? null,
      setChannelTaskPermission: (id: string, allowed: boolean) => { state.writes.push(`perm:${allowed}`); state.permission.set(id, allowed); },
    },
    admin: {
      agent: (id: string) => { if (id !== "a1") throw new Error("Agent not found"); return { agentId: id }; },
      listChannels: () => [state.channel],
      listDiscoveredConversations: () => [],
      setChannelDefaultAgent: (input: { expectedRevision: number; defaultAgentId: string | null }) => {
        guard(input.expectedRevision, state.channel.revision); state.writes.push(`default:${input.defaultAgentId}`);
        state.channel.defaultAgentId = input.defaultAgentId; state.channel.revision += 1; return state.channel;
      },
      installation: (id: string) => { if (id !== "inst-1") throw new Error("Conversation installation not found"); return state.installation; },
      setInstallationTaskMode: (_id: string, mode: string, rev: number) => { guard(rev, state.installation.revision); state.writes.push(`task:${mode}`); state.installation.taskMode = mode; state.installation.revision += 1; return state.installation; },
      setInstallationReplyMode: (_id: string, mode: string, rev: number) => { guard(rev, state.installation.revision); state.writes.push(`reply:${mode}`); state.installation.replyMode = mode; state.installation.revision += 1; return state.installation; },
    },
  } as unknown as PlatformPort;
  const tenant: TenantToolClient = {
    async invoke(_principal, name, args) {
      if (name === "list_conversations") return options.tenantReadable === false ? toolError("unavailable", "down") : ok({ conversations: [{ ...state.conversation }] });
      if (name === "set_conversation_mode") {
        if (args.expectedRevision !== state.conversation.revision) return toolError("revision_conflict", "moved", { currentRevision: state.conversation.revision });
        if (typeof args.taskMode === "string") state.conversation.taskMode = args.taskMode;
        if (typeof args.replyMode === "string") state.conversation.replyMode = args.replyMode;
        state.conversation.revision += 1; state.writes.push(`conv:${JSON.stringify([args.taskMode, args.replyMode])}`);
        return ok({ ...state.conversation });
      }
      return toolError("unknown_tool", name);
    },
  };
  const held = { admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "x", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never, executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  service.setAdmin({
    tenant, isOperator: () => true,
    context: principal => ({ principal, service, platform, agents: { list: () => [], get: () => null }, ownedAgents: () => [] }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: "agent-1", revision: 1 }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null);
    return { id, admin: held.admin! };
  };
  return { service, state, start };
}

describe("the four simple setters are direct and undone by their recorded prior value", () => {
  test("none of them is gated any more; update_group, remove_mcp_server and the destructive ones still are", () => {
    for (const name of ["set_conversation_mode", "set_installation_mode", "set_channel_default_agent", "set_channel_task_permission"]) expect(GATED_TOOLS.has(name), name).toBe(false);
    for (const name of ["update_group", "forget_memory", "dream_now", "remove_mcp_server", "reject_agent_export", "delete_agent"]) expect(GATED_TOOLS.has(name), name).toBe(true);
  });

  const cases: Array<{ tool: string; args: (f: ReturnType<typeof fixture>) => Record<string, unknown>; changed: (f: ReturnType<typeof fixture>) => unknown; original: unknown; staleWrite: (f: ReturnType<typeof fixture>) => void }> = [
    { tool: "set_conversation_mode", args: () => ({ installationId: "conv-1", expectedRevision: 3, taskMode: "answer_only", replyMode: "adaptive" }),
      changed: f => [f.state.conversation.taskMode, f.state.conversation.replyMode], original: ["conversation", "mention_only"], staleWrite: f => { f.state.conversation.revision += 1; } },
    { tool: "set_installation_mode", args: () => ({ installationId: "inst-1", expectedRevision: 7, taskMode: "private_task" }),
      changed: f => [f.state.installation.taskMode, f.state.installation.replyMode], original: ["conversation", "mention_only"], staleWrite: f => { f.state.installation.revision += 1; } },
    { tool: "set_channel_default_agent", args: () => ({ connectionId: "c1", expectedRevision: 2, defaultAgentId: "a1" }),
      changed: f => f.state.channel.defaultAgentId, original: null, staleWrite: f => { f.state.channel.revision += 1; } },
    { tool: "set_channel_task_permission", args: () => ({ userId: "u2", allowed: false }),
      changed: f => f.state.permission.get("u2"), original: true, staleWrite: f => { f.state.permission.set("u2", true); } },
  ];

  for (const c of cases) {
    test(`${c.tool}: the app door applies at once, records the prior value, and undo restores it`, async () => {
      const f = fixture();
      const submitted = await f.service.submitChange(caller, c.tool, c.args(f));
      expect(submitted.kind).toBe("applied");
      if (submitted.kind !== "applied") return;
      expect(submitted.change).toMatchObject({ tool: c.tool, tier: "direct", state: "applied", undoable: true });
      // The receipt shows before and after; nothing but modes, ids and booleans.
      expect(submitted.change.items.length).toBeGreaterThan(0);
      expect(c.changed(f)).not.toEqual(c.original);
      const undone = await f.service.undoChange(A, submitted.change.changeId);
      expect(undone.change.undoneAt).not.toBeNull();
      const restored = c.changed(f);
      expect(restored).toEqual(c.original === null ? null : c.original);
    });

    test(`${c.tool}: undo is refused as stale once the setting changed again`, async () => {
      const f = fixture();
      const submitted = await f.service.submitChange(caller, c.tool, c.args(f));
      if (submitted.kind !== "applied") throw new Error("expected applied");
      c.staleWrite(f);
      const before = f.state.writes.length;
      // An unrelated later write of the same setting moves it; for the setter without a revision that is a different value written back.
      if (c.tool === "set_channel_task_permission") f.state.permission.set("u2", true);
      await expect(f.service.undoChange(A, submitted.change.changeId)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.state.writes.length).toBe(before);
      expect(f.service.change(A, submitted.change.changeId)).toMatchObject({ undoable: false });
    });
  }

  test("a model's direct call through the chat port is recorded as an applied Change with the same undo", async () => {
    const f = fixture();
    const run = await f.start();
    const result = await run.admin.invoke("set_channel_task_permission", { userId: "u2", allowed: false }, ctx());
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain("prior");
    const changes = f.service.changesOfRun(A, run.id);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ tool: "set_channel_task_permission", origin: "model", tier: "direct", state: "applied", undoable: true });
    await f.service.undoChange(A, changes[0]!.changeId);
    expect(f.state.permission.get("u2")).toBe(true);
  });

  test("a setting that cannot be read is not written: no way back would break undoable-or-confirmed", async () => {
    const f = fixture({ tenantReadable: false });
    const run = await f.start();
    const result = await run.admin.invoke("set_conversation_mode", { installationId: "conv-1", expectedRevision: 3, taskMode: "answer_only" }, ctx());
    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(f.state.writes).toEqual([]);
    expect(await f.service.submitChange(caller, "set_conversation_mode", { installationId: "conv-1", expectedRevision: 3, taskMode: "answer_only" })).toMatchObject({ kind: "refused", code: "unavailable" });
    expect(f.state.writes).toEqual([]);
  });

  test("a target in another revision has no prior state: the tool refuses it and nothing is recorded", async () => {
    const f = fixture();
    const result = await f.service.submitChange(caller, "set_channel_default_agent", { connectionId: "c1", expectedRevision: 1, defaultAgentId: "a1" });
    expect(result).toMatchObject({ kind: "refused" });
    expect(f.state.writes).toEqual([]);
  });

  test("prior state and the inverse carry only modes, revisions, ids and booleans", async () => {
    const f = fixture();
    const read = await readPriorState("set_installation_mode", { installationId: "inst-1", expectedRevision: 7, taskMode: "private_task" }, { platform: undefined });
    expect(read).toEqual({ kind: "unreadable" });
    const prior = { kind: "default_agent" as const, connectionId: "c1", revision: 2, defaultAgentId: "a1" };
    expect(inverseCall("set_channel_default_agent", { connectionId: "c1", expectedRevision: 2, defaultAgentId: null }, { revision: 3 }, prior))
      .toEqual({ tool: "set_channel_default_agent", args: { connectionId: "c1", expectedRevision: 3, defaultAgentId: "a1" } });
    // No prior (the call was not one the host could read): no undo is offered.
    expect(inverseCall("set_channel_default_agent", { connectionId: "c1", expectedRevision: 2, defaultAgentId: null }, { revision: 3 }, null)).toBeNull();
    void f;
  });
});
