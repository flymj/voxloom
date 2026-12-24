// V3 part A: every catalog write offered in chat or as a Change declares an inverse, the confirm tier or the create exception.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { CONTROL_TOOLS, chatControlTools, chatOperatorTools, inverseOf, reversalViolations, ok, type ControlPrincipal, type ControlToolSpec } from "../src/control/catalog.ts";
import { dispatchChangeTool } from "../src/control/change-tools.ts";
import { describeApplied, inverseCall } from "../src/control/change-receipts.ts";
import { EXECUTOR_CONFIRMED_TOOLS, GATED_TOOLS, gateConfirmTier } from "../src/control/confirm-tier.ts";
import type { ControlContext } from "../src/control/execute.ts";

const offered = [...chatControlTools(), ...chatOperatorTools()];
const writes = offered.filter(tool => tool.effect !== "read");

describe("the undoable-or-confirmed guard", () => {
  test("the real catalog passes, and every write offered in chat declares exactly one of the three", () => {
    expect(reversalViolations()).toEqual([]);
    expect(writes.length).toBeGreaterThan(40);
    for (const tool of writes) expect(["inverse", "confirm", "create"].includes(tool.reversal?.kind ?? ""), tool.name).toBe(true);
    for (const tool of CONTROL_TOOLS.filter(item => item.effect === "read")) expect(tool.reversal, tool.name).toBeUndefined();
  });

  test("a write that declares nothing, or something malformed, fails the guard", () => {
    const strip = (name: string): ControlToolSpec[] => CONTROL_TOOLS.map(tool => tool.name === name ? { ...tool, reversal: undefined } as unknown as ControlToolSpec : tool);
    expect(reversalViolations(strip("forget_memory"))).toEqual([expect.stringContaining("forget_memory")]);
    expect(reversalViolations(strip("update_agent"))).toEqual([expect.stringContaining("update_agent")]);
    const swap = (name: string, reversal: unknown): ControlToolSpec[] => CONTROL_TOOLS.map(tool => tool.name === name ? { ...tool, reversal } as unknown as ControlToolSpec : tool);
    expect(reversalViolations(swap("remember", { kind: "inverse", via: "no_such_tool" }))).toEqual([expect.stringContaining("not a catalog tool")]);
    expect(reversalViolations(swap("remember", { kind: "inverse", via: "list_memories" }))).toEqual([expect.stringContaining("is a read")]);
    expect(reversalViolations(swap("remember", { kind: "maybe" }))).toEqual([expect.stringContaining("unknown reversal")]);
    expect(reversalViolations(swap("list_agents", { kind: "create" }))).toEqual([expect.stringContaining("a read declares no reversal")]);
    // MCP-only writes (task submission and approval) are outside the rule: they are not offered in chat or as Changes.
    for (const tool of CONTROL_TOOLS.filter(item => item.effect !== "read" && !item.surfaces.has("chat"))) expect(reversalViolations([{ ...tool, reversal: undefined } as unknown as ControlToolSpec])).toEqual([]);
  });

  test("the irreversible tools are confirm tier, and the create exception is only for creations", () => {
    const kind = (name: string) => offered.find(tool => tool.name === name)?.reversal?.kind;
    for (const name of ["forget_memory", "delete_agent", "delete_group", "unpublish_agent", "withdraw_agent_export", "withdraw_knowledge_share", "remove_mcp_server",
      "reject_agent_export", "dismiss_skill_candidate", "revert_skill_revision", "attach_agent_skills", "bind_installation", "set_default_model", "set_operator_accounts", "import_agent_export"]) {
      expect(kind(name), name).toBe("confirm");
    }
    for (const name of ["create_agent", "create_knowledge_base", "create_group", "open_conversation", "propose_skill_revision"]) expect(kind(name), name).toBe("create");
    for (const name of ["retire_memory", "restore_memory", "set_channel_enabled", "set_installation_state", "control_loop", "set_conversation_state", "cancel_knowledge_job", "retry_knowledge_job", "update_agent"]) expect(kind(name), name).toBe("inverse");
  });

  test("an inverse is its own pair: retire <-> restore, pause <-> resume, enable <-> disable", () => {
    expect(inverseOf("retire_memory")).toBe("restore_memory");
    expect(inverseOf("restore_memory")).toBe("retire_memory");
    expect(inverseOf("cancel_knowledge_job")).toBe("retry_knowledge_job");
    expect(inverseOf("update_agent")).toBe("agent_revision");
    expect(inverseOf("forget_memory")).toBeNull();
    expect(inverseCall("control_loop", { loopId: "l", expectedRevision: 1, action: "pause" }, { revision: 2 })).toEqual({ tool: "control_loop", args: { loopId: "l", expectedRevision: 2, action: "resume" } });
    expect(inverseCall("control_loop", { loopId: "l", expectedRevision: 1, action: "stop" }, { revision: 2 })).toBeNull();
    expect(inverseCall("set_channel_enabled", { connectionId: "c", expectedRevision: 1, enabled: false }, { revision: 2 })).toEqual({ tool: "set_channel_enabled", args: { connectionId: "c", expectedRevision: 2, enabled: true } });
    expect(inverseCall("set_installation_state", { installationId: "i", expectedRevision: 1, action: "resume" }, { installation: { revision: 5 } })).toEqual({ tool: "set_installation_state", args: { installationId: "i", expectedRevision: 5, action: "pause" } });
    expect(inverseCall("retire_memory", { candidateId: "m", agentId: "a", expectedRevision: 1 }, { revision: 2 })).toEqual({ tool: "restore_memory", args: { agentId: "a", candidateId: "m" } });
    expect(inverseCall("promote_skill_candidate", { candidateId: "c" }, { kind: "new" })).toBeNull();
    expect(inverseCall("promote_skill_candidate", { candidateId: "c" }, { kind: "revision" })).toEqual({ tool: "revert_skill_revision", args: { candidateId: "c" } });
    expect(inverseCall("create_agent", { name: "x" }, { revision: 1 })).toBeNull();
    // A receipt names no argument value of a creation, and never a secret-looking one.
    expect(JSON.stringify(describeApplied("remember", { text: "sk-secret" }, {}))).not.toContain("sk-secret");
  });
});

describe("the confirm tier gate", () => {
  // Minimal arguments that make each gated call a real one.
  const sample: Record<string, Record<string, unknown>> = {
    delete_agent: { ref: "alice/x", expectedRevision: 1 }, unpublish_agent: { ref: "alice/x", expectedRevision: 1 },
    withdraw_agent_export: { exportId: "e" }, withdraw_knowledge_share: { shareId: "s" }, remove_mcp_server: { serverId: "m" },
    add_stdio_mcp_server: { serverId: "stdio-1", label: "Stdio", command: "npx", args: [], secretEnvNames: [], readOnly: true },
    add_oauth_mcp_server: { serverId: "oauth-1", label: "OAuth", url: "https://mcp.example.com/sse", readOnly: true, allowPrivate: false },
    update_mcp_server: { serverId: "m", readOnly: false },
    create_schedule: { ref: "alice/x", message: "每日汇总", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" } },
    delete_schedule: { scheduleId: "11111111-1111-4111-8111-111111111111", expectedRevision: 1 },
    run_schedule_now: { scheduleId: "11111111-1111-4111-8111-111111111111" },
    set_conversation_state: { installationId: "i", expectedRevision: 1, action: "unbind" },
    propose_channel_bind: { connectionId: "c", conversationId: "g", agentRef: "alice/x" },
    control_loop: { loopId: "l", expectedRevision: 1, action: "stop" }, connect_account: { provider: "github", action: "revoke" },
    forget_memory: { candidateId: "m", expectedRevision: 1 }, dismiss_skill_candidate: { candidateId: "c" }, revert_skill_revision: { candidateId: "c" }, dream_now: { agentId: "a" },
    forget_group: { agentId: "a", groupId: "g1", alsoPromoted: true }, set_memory_shareable: { agentId: "a", candidateId: "m", shareable: "groups" }, set_group_memory: { agentId: "a", groupId: "g1", promote: "auto" },
    update_group: { groupId: "g", name: "n" }, reject_agent_export: { exportId: "e" },
    publish_agent: { ref: "alice/x", expectedRevision: 1, audience: "granted", plugins: [{ pluginId: "p", level: "read" }] },
    import_a2a_agent: { name: "Peer", cardUrl: "https://peer.example.com/.well-known/agent-card.json", allowPrivate: false },
    revoke_a2a_invite: { tokenId: "tok-1" },
    send_dingtalk_webhook_message: { robot: "项目群", title: "t", text: "x" }, remove_dingtalk_webhook_robot: { robot: "项目群" },
    set_dingtalk_chat_robot_agent: { robot: "值班", agent: "answerer" }, remove_dingtalk_chat_robot: { robot: "值班" },
    add_friend: { friend: "ann@192.168.1.20", note: "我是小李" }, answer_friend_request: { request: "fr_0001", answer: "accept" },
  };
  const settingsPaths = resolvePaths(mkdtempSync(join(tmpdir(), "confirm-tier-")));
  afterAll(() => rmSync(settingsPaths.root, { recursive: true, force: true }));
  CredentialStore.open(settingsPaths.credentialsFile).putDingTalkWebhook("robot-0001", JSON.stringify({ schemaVersion: 1, name: "项目群", accessToken: "token-0123456789" }));
  const principal = (channel?: "chat" | "app") => ({ userId: "alice", displayName: "a", preset: "management" as const, ...(channel === undefined ? {} : { channel }) });
  const context = (channel?: "chat" | "app", extra: Partial<ControlContext> = {}) => ({
    principal: principal(channel), ownedAgents: () => [{ agentId: "x", displayName: "Xavier", enabled: false }, { agentId: "answerer", displayName: "Answerer", kind: "local", enabled: true, modelId: "m" }],
    allowStdioMcp: true, settingsPaths, dingtalkBots: { find: () => ({ botId: "bot-0001", name: "值班", agentId: "x" }), bots: () => [] },
    friends: { request: () => ({ requestId: "fr_0001", name: "ann", direction: "in", state: "pending" }) },
    agents: { get: () => ({ name: "Xavier" }) },
    service: {
      mcpEntry: () => ({ audience: "granted", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [] }),
      listLoops: () => [],
      getMcpServer: () => ({ serverId: "m", label: "M", transport: "streamable-http", url: "https://mcp.example.com", auth: { kind: "none" }, readOnly: true, allowPrivate: false, timeoutMs: 30_000, createdAt: "2026-01-01T00:00:00Z" }),
      schedules: () => ({ get: () => ({ scheduleId: "11111111-1111-4111-8111-111111111111", ownerAccountId: "alice", agentId: "x", message: "每日汇总", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, timezone: "Asia/Shanghai", destination: { kind: "task_page" }, enabled: true, revision: 1 }) }),
      channelBindProposal: () => ({ conversationLabel: "巡检群", robotLabel: "机器人", agentName: "Xavier" }),
    }, ...extra,
  }) as unknown as ControlContext;

  test("the gate and the declared confirm tier agree: a confirm tool is gated here, in its executor or in the tenant, and nothing else is", () => {
    const declared = new Set(offered.filter(tool => tool.reversal?.kind === "confirm").map(tool => tool.name));
    const chatConfirmDeclared = new Set(CONTROL_TOOLS.filter(tool => tool.surfaces.has("chat") && tool.reversal?.kind === "confirm").map(tool => tool.name));
    for (const name of declared) expect(GATED_TOOLS.has(name) || EXECUTOR_CONFIRMED_TOOLS.has(name), name).toBe(true);
    // Tools gated only for some calls (revoke, stop, unbind, widening) declare it in confirmFor instead.
    for (const name of GATED_TOOLS) expect(chatConfirmDeclared.has(name) || CONTROL_TOOLS.find(tool => tool.name === name)?.reversal?.confirmFor !== undefined || name === "set_conversation_state", name).toBe(true);
    for (const name of GATED_TOOLS) expect(sample[name], name).toBeDefined();
  });

  test.each([...GATED_TOOLS])("%s answers confirmation_required with a host-written proposal on a chat or app door only", (name) => {
    for (const channel of ["chat", "app"] as const) {
      const held = gateConfirmTier(name, sample[name]!, context(channel));
      expect(held, `${name} on ${channel}`).not.toBeNull();
      const payload = held!.payload as { code: string; details: { proposal: { tool: string; items: unknown[]; summary: string; args: Record<string, unknown> } } };
      expect([held!.isError, payload.code, payload.details.proposal.tool]).toEqual([true, "confirmation_required", name]);
      expect(payload.details.proposal.items.length).toBeGreaterThan(0);
      expect(payload.details.proposal.summary.length).toBeGreaterThan(0);
      expect(payload.details.proposal.args).toEqual(sample[name]!);
    }
    // The remote MCP door, the CLI and an owner-approved re-run keep what they have.
    expect(gateConfirmTier(name, sample[name]!, context(undefined))).toBeNull();
    expect(gateConfirmTier(name, sample[name]!, { ...context("chat"), ownerConfirmed: true })).toBeNull();
  });

  test("only the destructive variants of a mixed tool are held: pause, a read-only revoke-free call, an identical republish", () => {
    expect(gateConfirmTier("control_loop", { loopId: "l", expectedRevision: 1, action: "pause" }, context("chat"))).toBeNull();
    expect(gateConfirmTier("set_conversation_state", { installationId: "i", expectedRevision: 1, action: "pause" }, context("chat"))).toBeNull();
    expect(gateConfirmTier("connect_account", { provider: "github", action: "begin" }, context("chat"))).toBeNull();
    expect(gateConfirmTier("publish_agent", { ref: "alice/x", expectedRevision: 1, audience: "granted" }, context("chat"))).toBeNull();
    expect(gateConfirmTier("update_mcp_server", { serverId: "m", label: "Renamed", readOnly: true }, context("chat"))).toBeNull();
    // An Agent the account does not have is for the tenant to report.
    expect(gateConfirmTier("delete_agent", { ref: "alice/ghost", expectedRevision: 1 }, context("chat"))).toBeNull();
  });

  test("the simple setters undone by their recorded prior value are not gated; update_group stays confirm tier", () => {
    const direct: Record<string, Record<string, unknown>> = {
      set_conversation_mode: { installationId: "i", expectedRevision: 1, taskMode: "answer_only" }, set_installation_mode: { installationId: "i", expectedRevision: 1, taskMode: "answer_only" },
      set_channel_default_agent: { connectionId: "c", expectedRevision: 1, defaultAgentId: null }, set_channel_task_permission: { userId: "u", allowed: false },
    };
    for (const [name, args] of Object.entries(direct)) {
      expect(GATED_TOOLS.has(name), name).toBe(false);
      expect(offered.find(tool => tool.name === name)?.reversal, name).toMatchObject({ kind: "inverse", via: name });
      for (const channel of ["chat", "app"] as const) expect(gateConfirmTier(name, args, context(channel)), `${name} on ${channel}`).toBeNull();
    }
    expect(offered.find(tool => tool.name === "update_group")?.reversal?.kind).toBe("confirm");
    expect(gateConfirmTier("update_group", sample.update_group!, context("chat"))).not.toBeNull();
  });

  test("a builder that fails still holds the call (fails closed)", () => {
    const broken = context("chat", { ownedAgents: () => { throw new Error("boom"); } });
    expect(gateConfirmTier("delete_agent", sample.delete_agent!, broken)).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  });
});

test("Change dispatch gates an unconfirmed tenant write and sends approved calls through the tenant principal", async () => {
  const principal: ControlPrincipal = { userId: "u1", displayName: "User", preset: "management", channel: "app" };
  const args = { ref: "u1/agent", expectedRevision: 1 };
  const calls: unknown[] = [];
  const ports: NonNullable<Parameters<typeof dispatchChangeTool>[0]> = {
    context: owner => ({ principal: owner, service: {} }) as ControlContext,
    tenant: {
      async invoke(...call) {
        calls.push(call);
        return ok({ deleted: true });
      },
    },
  };
  expect(await dispatchChangeTool(ports, principal, "delete_agent", args))
    .toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  expect(calls).toEqual([]);
  expect(await dispatchChangeTool(ports, principal, "delete_agent", args, { fields: { fixture: "owner-value" } }))
    .toEqual(ok({ deleted: true }));
  expect(calls).toEqual([[{ ...principal, ownerConfirmed: true }, "delete_agent", args]]);
  expect(await dispatchChangeTool({ ...ports, tenant: null }, principal, "delete_agent", args, {})).toBeNull();
});

test("Change dispatch gives owner fields only to the local confirmed executor", async () => {
  const principal: ControlPrincipal = { userId: "u1", displayName: "User", preset: "management", channel: "app" };
  const calls: unknown[] = [];
  const ports = {
    context: (owner: ControlPrincipal) => ({
      principal: owner,
      service: { addMcpServer: (...call: unknown[]) => calls.push(call) },
    }) as unknown as ControlContext,
    tenant: null,
  };
  const args = { serverId: "docs", label: "Docs", url: "https://mcp.example.test" };
  expect(await dispatchChangeTool(ports, principal, "add_mcp_server_with_token", args))
    .toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  expect(calls).toEqual([]);
  expect(await dispatchChangeTool(ports, principal, "add_mcp_server_with_token", args, { fields: { bearerToken: "owner-value" } }))
    .toMatchObject({ isError: false, payload: { serverId: "docs", auth: "bearer" } });
  expect(calls).toEqual([[principal.userId, {
    ...args, auth: "bearer", bearerToken: "owner-value", readOnly: true, allowPrivate: false, ack: [],
  }]]);
  expect(await dispatchChangeTool({ ...ports, context: () => null }, principal, "add_mcp_server_with_token", args, {})).toBeNull();
});
