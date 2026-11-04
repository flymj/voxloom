import { expect, test } from "bun:test";
import { AccountError } from "../src/accounts/store.ts";
import { AdminRevisionConflictError } from "../src/admin/admin-service.ts";
import { CONTROL_TOOLS, OPERATOR_TOOLS } from "../src/control/catalog.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { executeOperatorTool, type PlatformPort } from "../src/control/operator-tools.ts";

const operator = { userId: "root-1", displayName: "Root", preset: "management" as const, channel: "chat" as const, operator: true as const };
const plain = { userId: "bob", displayName: "Bob", preset: "management" as const, channel: "chat" as const };

interface Fake { port: PlatformPort; log: string[]; state: ReturnType<typeof makeState> }
function makeState() {
  return {
    users: new Map([
      ["root-1", { userId: "root-1", username: "root", displayName: "Root", enabled: true }],
      ["u2", { userId: "u2", username: "mia", displayName: "Mia", enabled: true }],
      ["u3", { userId: "u3", username: "off", displayName: "Off", enabled: false }],
    ]),
    groups: new Map([["g1", { groupId: "g1", name: "研发", description: "", createdAt: 1, memberCount: 3, memberIds: ["root-1", "u2", "u3"] }]]),
    groupAgents: new Map<string, Array<{ ownerAccountId: string; agentId: string }>>([["g1", [{ ownerAccountId: "u2", agentId: "a1" }]]]),
    permission: new Map<string, boolean>(),
    operators: ["root-1"],
    defaultModel: null as { providerId: string; model: string } | null,
    installation: { installationId: "i1", connectionId: "c1", conversationId: "cid-1", agentId: "a1", state: "active", taskMode: "conversation", replyMode: "mention_only", revision: 4, enabled: true },
    channel: { connectionId: "c1", provider: "dingtalk", displayName: "Bot", enabled: true, revision: 2, healthState: "healthy", defaultAgentId: null as string | null },
  };
}

function fake(): Fake {
  const state = makeState();
  const log: string[] = [];
  const view = (id: string) => { const g = state.groups.get(id); return g === undefined ? null : { ...g, memberCount: g.memberIds.length }; };
  const accounts = {
    userOrigins: () => new Map([["u2", "dingtalk"]]),
    listUsers: () => [...state.users.values()],
    getUser: (id: string) => state.users.get(id) ?? null,
    channelTaskPermission: (id: string) => state.permission.get(id) ?? null,
    setChannelTaskPermission: (id: string, allowed: boolean) => { log.push(`perm:${id}:${allowed}`); state.permission.set(id, allowed); },
    setUserEnabled: (id: string, enabled: boolean) => { log.push(`enabled:${id}:${enabled}`); state.users.get(id)!.enabled = enabled; },
    listGroups: () => [...state.groups.keys()].map(view),
    getGroup: (id: string) => view(id),
    createGroup: (input: { name: string; description?: string }) => {
      if ([...state.groups.values()].some(g => g.name === input.name)) throw new AccountError("GROUP_NAME_TAKEN");
      const g = { groupId: "g2", name: input.name, description: input.description ?? "", createdAt: 2, memberCount: 0, memberIds: [] as string[] };
      state.groups.set("g2", g); log.push(`create:${input.name}`); return view("g2")!;
    },
    updateGroup: (id: string, input: { name?: string; description?: string }) => { log.push(`update:${id}:${JSON.stringify(input)}`); Object.assign(state.groups.get(id)!, input); return view(id)!; },
    setGroupMembers: (id: string, ids: string[]) => { log.push(`members:${id}:${ids.join(",")}`); state.groups.get(id)!.memberIds = ids; return view(id)!; },
    setGroupAgents: (id: string, refs: Array<{ ownerAccountId: string; agentId: string }>) => { log.push(`agents:${id}:${refs.map(r => `${r.ownerAccountId}/${r.agentId}`).join(",")}`); state.groupAgents.set(id, refs); return refs; },
    listGroupAgents: (id: string) => state.groupAgents.get(id) ?? [],
    deleteGroup: (id: string) => { log.push(`delete:${id}`); return state.groups.delete(id); },
  };
  const revisionGuard = (expected: number, current: number) => { if (expected !== current) throw new AdminRevisionConflictError(current); };
  const admin = {
    agent: (id: string) => { if (id !== "a1" && id !== "a2") throw new Error("Agent not found"); return { agentId: id, displayName: id === "a1" ? "客服" : "助手" }; },
    channel: (id: string) => { if (id !== "c1") throw new Error("Channel not found"); return state.channel; },
    listChannels: () => [state.channel],
    setChannelEnabled: (id: string, enabled: boolean, rev: number) => { revisionGuard(rev, state.channel.revision); log.push(`channel-enabled:${id}:${enabled}`); state.channel.enabled = enabled; state.channel.revision += 1; return state.channel; },
    setChannelDefaultAgent: (input: { connectionId: string; expectedRevision: number; defaultAgentId: string | null }) => {
      revisionGuard(input.expectedRevision, state.channel.revision); log.push(`channel-default:${input.defaultAgentId}`); state.channel.defaultAgentId = input.defaultAgentId; state.channel.revision += 1; return state.channel;
    },
    listDiscoveredConversations: () => [
      { provider: "dingtalk", connectionId: "c1", conversationId: "cid-1", conversationKind: "group", displayName: "产品群", firstSeenAt: 1, lastSeenAt: 2 },
      { provider: "dingtalk", connectionId: "c1", conversationId: "cid-2", conversationKind: "direct", displayName: "新会话", firstSeenAt: 1, lastSeenAt: 3 },
    ],
    listInstallations: () => [state.installation],
    installation: (id: string) => { if (id !== "i1") throw new Error("Conversation installation not found"); return state.installation; },
    bindInstallation: (input: { connectionId: string; conversationId: string; agentId: string; expectedRevision: number | null }) => {
      log.push(`bind:${input.connectionId}:${input.conversationId}:${input.agentId}:${input.expectedRevision}`); return { ...state.installation, installationId: "i2", conversationId: input.conversationId, agentId: input.agentId, revision: 1 };
    },
    rebindInstallation: (input: { installationId: string; agentId: string; expectedRevision: number }) => {
      revisionGuard(input.expectedRevision, state.installation.revision); log.push(`rebind:${input.installationId}:${input.agentId}`); state.installation.agentId = input.agentId; state.installation.revision += 1; return state.installation;
    },
    setInstallationState: (id: string, action: string, rev: number) => {
      revisionGuard(rev, state.installation.revision); log.push(`state:${id}:${action}`); state.installation.state = action === "unbind" ? "unbound_retained" : action === "pause" ? "paused" : "active"; state.installation.revision += 1; return state.installation;
    },
    setInstallationTaskMode: (id: string, mode: string, rev: number) => { revisionGuard(rev, state.installation.revision); log.push(`task:${mode}`); state.installation.taskMode = mode; state.installation.revision += 1; return state.installation; },
    setInstallationReplyMode: (id: string, mode: string, rev: number) => { revisionGuard(rev, state.installation.revision); log.push(`reply:${mode}`); state.installation.replyMode = mode; state.installation.revision += 1; return state.installation; },
  };
  const settings = () => ({ webAccessEnabled: true, operatorAccounts: state.operators, dingtalkAutoProvision: { enabled: true, maxAccountsPerCorp: null }, mcpServers: [] });
  const port = {
    accounts, admin, paths: {}, provisionsRoot: "/nowhere",
    catalogHas: (ref: { ownerAccountId: string; agentId: string }) => ref.ownerAccountId === "u2" && ref.agentId === "a1",
    onAccountDisabled: (id: string) => { log.push(`hook:disabled:${id}`); },
    onGroupMembersChanged: (id: string) => { log.push(`hook:members:${id}`); },
    readSettings: () => settings(),
    writeSettings: (patch: { operatorAccounts?: string[] }) => { log.push(`settings:${JSON.stringify(patch)}`); if (patch.operatorAccounts) state.operators = patch.operatorAccounts; return settings(); },
    defaultModel: () => state.defaultModel,
    setDefaultModel: async (selection: { providerId: string; model: string } | null) => {
      if (selection !== null && selection.providerId !== "p1") return { ok: false as const, code: "invalid_default_model", message: "Provider provision px not found" };
      log.push(`model:${selection === null ? "clear" : `${selection.providerId}/${selection.model}`}`); state.defaultModel = selection; return { ok: true as const };
    },
  } as unknown as PlatformPort;
  return { port, log, state };
}

const run = (f: Fake, name: string, args: Record<string, unknown>, extra: { confirmed?: boolean; principal?: typeof operator | typeof plain } = {}) =>
  executeOperatorTool(name, args, extra.principal ?? operator, f.port, extra.confirmed === true ? { ownerConfirmed: true } : {});
const payload = (outcome: { payload: unknown }) => outcome.payload as Record<string, any>;

test("every operator tool refuses a principal that is not an operator, and a missing port", async () => {
  const f = fake();
  const sample: Record<string, Record<string, unknown>> = {};
  for (const name of OPERATOR_TOOLS) {
    const outcome = await executeOperatorTool(name, sample[name] ?? {}, plain, f.port, { ownerConfirmed: true });
    expect(outcome).toEqual({ isError: true, payload: { code: "operator_required", message: "This operation needs an operator account." } });
    expect(await executeOperatorTool(name, {}, operator, undefined)).toMatchObject({ isError: true, payload: { code: "operator_required" } });
  }
  expect(f.log).toEqual([]);
  expect(OPERATOR_TOOLS.size).toBe(CONTROL_TOOLS.filter(tool => tool.scope === "operator").length);
});

test("the control executor routes operator tools and never trusts a principal flag without a platform port", async () => {
  const f = fake();
  const context = { principal: operator, service: {}, platform: f.port } as unknown as ControlContext;
  expect(payload(await executeControlTool("list_users", {}, context)).users).toHaveLength(3);
  const noPort = { principal: operator, service: {} } as unknown as ControlContext;
  expect(await executeControlTool("list_users", {}, noPort)).toMatchObject({ isError: true, payload: { code: "operator_required" } });
  const usage = { principal: { ...operator, preset: "usage" as const }, service: {}, platform: f.port } as unknown as ControlContext;
  expect(await executeControlTool("list_users", {}, usage)).toMatchObject({ isError: true, payload: { code: "scope_required" } });
  // ownerConfirmed cannot be injected through arguments.
  const injected = await executeControlTool("delete_group", { groupId: "g1", ownerConfirmed: true }, context);
  expect(injected.payload).toMatchObject({ code: "confirmation_required" });
  expect(f.log).toEqual([]);
});

test("users: list, permission, enable, and disable needs confirmation then runs the side effect first", async () => {
  const f = fake();
  expect(payload(await run(f, "list_users", {})).users).toEqual([
    { userId: "root-1", username: "root", displayName: "Root", enabled: true, origin: "console", channelTaskAllowed: true },
    { userId: "u2", username: "mia", displayName: "Mia", enabled: true, origin: "dingtalk", channelTaskAllowed: true },
    { userId: "u3", username: "off", displayName: "Off", enabled: false, origin: "console", channelTaskAllowed: true },
  ]);
  expect(await run(f, "set_channel_task_permission", { userId: "u2", allowed: false })).toEqual({ isError: false, payload: { userId: "u2", allowed: false } });
  expect(await run(f, "set_channel_task_permission", { userId: "nobody", allowed: false })).toMatchObject({ isError: true, payload: { code: "not_found" } });
  // Enabling and disabling an already-disabled account need no confirmation.
  expect(payload(await run(f, "set_user_enabled", { userId: "u3", enabled: true })).enabled).toBe(true);
  const pending = await run(f, "set_user_enabled", { userId: "u2", enabled: false });
  expect(pending.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "set_user_enabled", args: { userId: "u2", enabled: false }, summary: "停用账号 mia",
    items: [{ key: "enabled", before: "启用", after: "停用" }] } } });
  expect(f.state.users.get("u2")!.enabled).toBe(true);
  expect(f.log.some(line => line.startsWith("hook:"))).toBe(false);
  const done = await run(f, "set_user_enabled", { userId: "u2", enabled: false }, { confirmed: true });
  expect(done).toEqual({ isError: false, payload: { userId: "u2", enabled: false } });
  expect(f.log.slice(-2)).toEqual(["hook:disabled:u2", "enabled:u2:false"]);
  expect(await run(f, "set_user_enabled", { userId: "nobody", enabled: true })).toMatchObject({ payload: { code: "not_found" } });
  expect(await run(f, "set_user_enabled", { userId: "u2" })).toMatchObject({ payload: { code: "invalid_arguments" } });
});

test("groups: create, update (members trigger reconcile, agents are checked against the catalog), delete needs confirmation", async () => {
  const f = fake();
  expect(payload(await run(f, "create_group", { name: "运营", description: "ops" })).group).toMatchObject({ groupId: "g2", name: "运营", description: "ops" });
  expect(await run(f, "create_group", { name: "运营" })).toMatchObject({ payload: { code: "name_taken" } });
  expect(payload(await run(f, "list_groups", {})).groups).toHaveLength(2);

  expect(await run(f, "update_group", { groupId: "nope", name: "x" })).toMatchObject({ payload: { code: "not_found" } });
  expect(await run(f, "update_group", { groupId: "g1" })).toMatchObject({ payload: { code: "invalid_arguments" } });
  f.log.length = 0;
  expect(await run(f, "update_group", { groupId: "g1", agentRefs: ["u2/zz"] })).toMatchObject({ payload: { code: "invalid_agent" } });
  expect(await run(f, "update_group", { groupId: "g1", memberIds: ["ghost"] })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect(await run(f, "update_group", { groupId: "g1", agentRefs: ["bad"] })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect(f.log).toEqual([]);
  const updated = await run(f, "update_group", { groupId: "g1", name: "平台", memberIds: ["u2", "root-1"], agentRefs: ["u2/a1"] });
  expect(payload(updated).group).toMatchObject({ name: "平台", memberIds: ["u2", "root-1"], agentRefs: ["u2/a1"] });
  expect(f.log).toEqual(['update:g1:{"name":"平台"}', "members:g1:u2,root-1", "hook:members:g1", "agents:g1:u2/a1"]);

  f.log.length = 0;
  const pending = await run(f, "delete_group", { groupId: "g1" });
  expect(pending.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "delete_group", summary: "删除账号组 平台（2 名成员）" } } });
  expect(f.log).toEqual([]);
  expect(await run(f, "delete_group", { groupId: "g1" }, { confirmed: true })).toEqual({ isError: false, payload: { groupId: "g1", deleted: true } });
  expect(f.log).toEqual(["delete:g1", "hook:members:g1"]);
  expect(await run(f, "delete_group", { groupId: "g1" }, { confirmed: true })).toMatchObject({ payload: { code: "not_found" } });
});

test("channels: list, enable and default agent with revision conflicts reported as revision_conflict with the current revision", async () => {
  const f = fake();
  expect(payload(await run(f, "list_channels", {})).channels).toEqual([{ connectionId: "c1", provider: "dingtalk", displayName: "Bot", enabled: true, revision: 2, healthState: "healthy", defaultAgentId: null }]);
  expect(await run(f, "set_channel_enabled", { connectionId: "c1", expectedRevision: 1, enabled: false })).toEqual({
    isError: true, payload: { code: "revision_conflict", message: "The object changed since the expected revision.", details: { currentRevision: 2 } } });
  expect(await run(f, "set_channel_enabled", { connectionId: "c1", expectedRevision: 2, enabled: false })).toEqual({ isError: false, payload: { connectionId: "c1", enabled: false, revision: 3 } });
  expect(await run(f, "set_channel_default_agent", { connectionId: "c1", expectedRevision: 3, defaultAgentId: "zz" })).toMatchObject({ payload: { code: "not_found" } });
  expect(await run(f, "set_channel_default_agent", { connectionId: "c1", expectedRevision: 3, defaultAgentId: "a1" })).toEqual({ isError: false, payload: { connectionId: "c1", defaultAgentId: "a1", revision: 4 } });
  expect(await run(f, "set_channel_default_agent", { connectionId: "c1", expectedRevision: 4, defaultAgentId: null })).toMatchObject({ payload: { defaultAgentId: null } });
});

test("installations: list with discovered, rebind and bind need confirmation, unbind needs confirmation, pause does not, modes chain revisions", async () => {
  const f = fake();
  const listed = payload(await run(f, "list_installations", { includeDiscovered: true }));
  expect(listed.installations).toEqual([{ installationId: "i1", connectionId: "c1", conversationId: "cid-1", conversation: "产品群", agentId: "a1", agent: "客服", state: "active", taskMode: "conversation", replyMode: "mention_only", revision: 4 }]);
  expect(listed.discovered).toHaveLength(2);
  expect(payload(await run(f, "list_installations", {})).discovered).toBeUndefined();

  const rebind = await run(f, "bind_installation", { installationId: "i1", agentId: "a2", expectedRevision: 4 });
  expect(rebind.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "bind_installation", summary: "把会话 产品群 的 Agent 从 客服 改为 助手" } } });
  expect(f.log).toEqual([]);
  expect(payload(await run(f, "bind_installation", { connectionId: "c1", conversationId: "cid-1", agentId: "a2", expectedRevision: 4 }, { confirmed: true })).action).toBe("rebound");
  expect(f.log).toEqual(["rebind:i1:a2"]);
  expect(await run(f, "bind_installation", { installationId: "i1", agentId: "a1" })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect(await run(f, "bind_installation", { installationId: "i1", agentId: "zz", expectedRevision: 5 })).toMatchObject({ payload: { code: "not_found" } });
  expect(await run(f, "bind_installation", { agentId: "a1" })).toMatchObject({ payload: { code: "invalid_arguments" } });

  f.log.length = 0;
  const bind = await run(f, "bind_installation", { connectionId: "c1", conversationId: "cid-2", agentId: "a1" });
  expect(bind.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { summary: "把会话 新会话 绑定到 Agent 客服" } } });
  expect(payload(await run(f, "bind_installation", { connectionId: "c1", conversationId: "cid-2", agentId: "a1" }, { confirmed: true })).action).toBe("bound");
  expect(f.log).toEqual(["bind:c1:cid-2:a1:null"]);

  const unbind = await run(f, "set_installation_state", { installationId: "i1", expectedRevision: 5, action: "unbind" });
  expect(unbind.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { tool: "set_installation_state", summary: "解除会话 产品群 与 Agent 助手 的绑定" } } });
  expect(payload(await run(f, "set_installation_state", { installationId: "i1", expectedRevision: 5, action: "pause" })).installation.state).toBe("paused");
  expect(await run(f, "set_installation_state", { installationId: "i1", expectedRevision: 5, action: "resume" })).toMatchObject({ payload: { code: "revision_conflict", details: { currentRevision: 6 } } });
  expect(await run(f, "set_installation_state", { installationId: "i1", expectedRevision: 6, action: "unbind" }, { confirmed: true })).toMatchObject({ isError: false });
  expect(await run(f, "set_installation_state", { installationId: "i1", expectedRevision: 7, action: "boom" })).toMatchObject({ payload: { code: "invalid_arguments" } });

  const modes = await run(f, "set_installation_mode", { installationId: "i1", expectedRevision: 7, taskMode: "private_task", replyMode: "adaptive" });
  expect(payload(modes).installation).toMatchObject({ taskMode: "private_task", replyMode: "adaptive", revision: 9 });
  expect(await run(f, "set_installation_mode", { installationId: "i1", expectedRevision: 9 })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect(await run(f, "set_installation_mode", { installationId: "i1", expectedRevision: 9, taskMode: "x" })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect(await run(f, "set_installation_mode", { installationId: "nope", expectedRevision: 1, replyMode: "adaptive" })).toMatchObject({ payload: { code: "not_found" } });
});

test("platform settings: read has no secrets; default model and operator accounts need confirmation; the caller cannot remove themselves", async () => {
  const f = fake();
  const settings = payload(await run(f, "get_platform_settings", {}));
  expect(Object.keys(settings).sort()).toEqual(["defaultModel", "dingtalkAutoProvision", "features", "operatorAccounts", "webAccessEnabled"]);
  expect(settings).toMatchObject({ defaultModel: null, operatorAccounts: ["root-1"], webAccessEnabled: true });

  const model = await run(f, "set_default_model", { providerId: "p1", model: "m-1" });
  expect(model.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { summary: "把平台默认模型改为 p1/m-1", items: [{ key: "defaultModel", before: "未设置", after: "p1/m-1" }] } } });
  expect(f.state.defaultModel).toBeNull();
  expect(payload(await run(f, "set_default_model", { providerId: "p1", model: "m-1" }, { confirmed: true })).defaultModel).toEqual({ providerId: "p1", model: "m-1" });
  expect(await run(f, "set_default_model", { providerId: "px", model: "m" }, { confirmed: true })).toMatchObject({ isError: true, payload: { code: "invalid_default_model" } });
  expect(await run(f, "set_default_model", { providerId: "p1" })).toMatchObject({ payload: { code: "invalid_arguments" } });
  expect((await run(f, "set_default_model", {})).payload).toMatchObject({ details: { proposal: { summary: "清除平台默认模型" } } });
  expect(payload(await run(f, "set_default_model", {}, { confirmed: true })).defaultModel).toBeNull();

  f.log.length = 0;
  expect(await run(f, "set_operator_accounts", { accountIds: ["u2"] }, { confirmed: true })).toMatchObject({ isError: true, payload: { code: "cannot_remove_self" } });
  expect(await run(f, "set_operator_accounts", { accountIds: ["root-1", "ghost"] })).toMatchObject({ payload: { code: "invalid_arguments" } });
  const pending = await run(f, "set_operator_accounts", { accountIds: ["root-1", "u2", "u2"] });
  expect(pending.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { summary: "把 operator 账号设为 root、mia", items: [{ before: "root", after: "root、mia" }] } } });
  expect(f.log).toEqual([]);
  expect(await run(f, "set_operator_accounts", { accountIds: ["root-1", "u2", "u2"] }, { confirmed: true })).toEqual({ isError: false, payload: { operatorAccounts: ["root-1", "u2"] } });
  expect(f.log).toEqual(['settings:{"operatorAccounts":["root-1","u2"]}']);
});
