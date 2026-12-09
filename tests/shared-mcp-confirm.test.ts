import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpApprovals } from "../src/accounts/personal-tools/mcp-approvals.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings, type McpServerConfig } from "../src/config/settings.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import {
  confirmationCodeDigest,
  createSharedMcpConfirmationRouter,
  parseSharedMcpReply,
  type SharedMcpConfirmationAudit,
  type SharedMcpPrompt,
  type SharedMcpRunContext,
} from "../src/dispatch/shared-mcp-confirm.ts";
import type { InstallationSharedMcpServer } from "../src/domain.ts";
import type { McpMountHost } from "../src/mcp/mount-host.ts";
import { sharedMcpFingerprint } from "../src/mcp/shared-mcp.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const context = (patch: Partial<SharedMcpRunContext> = {}): SharedMcpRunContext => ({
  installationId: "inst-1", connectionId: "c1", conversationId: "conv", senderId: "staff-1", senderDisplayName: "小王", hostLabel: "平台", ...patch,
});
const request = (runRef = "run-1", signal = new AbortController().signal) => ({ runRef, serverId: "crm", tool: "submit", argsSummary: "id=7", signal });

function router(options: { ttlMs?: number; count?: number | ((level: "write" | "high") => number); now?: () => number } = {}) {
  const prompts: SharedMcpPrompt[] = [];
  const audits: SharedMcpConfirmationAudit[] = [];
  const counted: number[] = [];
  const countedLevels: string[] = [];
  const instance = createSharedMcpConfirmationRouter({
    approvals: new McpApprovals({ ttlMs: options.ttlMs ?? 240_000 }),
    ttlMs: options.ttlMs,
    send: prompt => { prompts.push(prompt); },
    audit: (_installation, detail) => { audits.push(detail); },
    countApprovedSince: (_installation, since, level) => {
      counted.push(since); countedLevels.push(level);
      return typeof options.count === "function" ? options.count(level) : options.count ?? 0;
    },
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { instance, prompts, audits, counted, countedLevels };
}
const codeOf = (prompt: SharedMcpPrompt) => /确认 ([A-Z0-9]{6})」/u.exec(prompt.text)![1]!;
/** Inbox availability carries a few ms of ingress delay; a tick slightly ahead always claims. */
const later = () => Date.now() + 1_000;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const reply = (text: string, patch: Record<string, string> = {}) => ({ connectionId: "c1", conversationId: "conv", senderId: "staff-1", text, ...patch });

test("an unregistered run is rejected without a prompt or an audit row", async () => {
  const h = router();
  await expect(h.instance.port.request(request("ghost"))).resolves.toBe("rejected");
  expect(h.prompts).toEqual([]);
  expect(h.audits).toEqual([]);
});

test("the prompt names the initiator, the tool, the arguments, the host, the code and the validity", async () => {
  const h = router();
  h.instance.register("run-1", context());
  const pending = h.instance.port.request(request());
  await tick();
  const text = h.prompts[0]!.text;
  expect(text).toContain("@小王");
  expect(text).toContain("「crm/submit」");
  expect(text).toContain("参数：id=7");
  expect(text).toContain("由 平台 的账号执行");
  expect(text).toContain(`「@机器人 确认 ${codeOf(h.prompts[0]!)}」`);
  expect(text).toContain(`「@机器人 取消 ${codeOf(h.prompts[0]!)}」`);
  expect(text).toContain("4 分钟内有效");
  expect(h.prompts[0]).toMatchObject({ runRef: "run-1", context: { connectionId: "c1", conversationId: "conv" } });
  h.instance.decideReply(reply(`确认 ${codeOf(h.prompts[0]!)}`));
  await expect(pending).resolves.toBe("approved");
});

test("only the initiator's code settles; the reply may carry the @mention; every outcome is audited", async () => {
  const h = router();
  h.instance.register("run-1", context());
  const pending = h.instance.port.request(request());
  await tick();
  const code = codeOf(h.prompts[0]!);
  expect(h.instance.decideReply(reply(`确认 ${code}`, { senderId: "staff-2" }))).toBeNull();
  expect(h.instance.decideReply(reply(`确认 ${code}`, { conversationId: "other" }))).toBeNull();
  expect(h.instance.decideReply(reply("你好"))).toBeNull();
  expect(h.instance.decideReply(reply("确认 ZZZZZZ"))).toBe("unknown_code");
  expect(h.instance.decideReply(reply(`@机器人 确认 ${code.toLowerCase()}`))).toBe("approved");
  await expect(pending).resolves.toBe("approved");
  expect(h.audits.map(row => row.outcome)).toEqual(["requested", "unknown_code", "approved"]);
  expect(h.audits[0]).toMatchObject({ senderId: "staff-1", serverId: "crm", tool: "submit", inboxId: "run-1", argsSummary: "id=7" });
  // The approval id and a code digest are audited; the code itself never is.
  expect(h.audits[0]!.approvalId).toBe(h.prompts[0]!.approvalId);
  expect(h.audits[2]!.approvalId).toBe(h.prompts[0]!.approvalId);
  expect(h.audits[0]!.codeDigest).toBe(confirmationCodeDigest(code));
  expect(h.audits[1]).toMatchObject({ outcome: "unknown_code", senderId: "staff-1", inboxId: "run-1", codeDigest: confirmationCodeDigest("ZZZZZZ") });
  expect(JSON.stringify(h.audits)).not.toContain(code);
  expect(JSON.stringify(h.audits)).not.toContain("ZZZZZZ");
  // Nothing is pending any more: the same text now falls through.
  expect(h.instance.decideReply(reply(`确认 ${code}`))).toBeNull();
});

test("a cancel reply rejects", async () => {
  const h = router();
  h.instance.register("run-1", context());
  const pending = h.instance.port.request(request());
  await tick();
  expect(h.instance.decideReply(reply(`@机器人 取消 ${codeOf(h.prompts[0]!)}`))).toBe("rejected");
  await expect(pending).resolves.toBe("rejected");
  expect(h.audits.map(row => row.outcome)).toEqual(["requested", "rejected"]);
});

test("unknown_code needs a pending record of that very sender; otherwise null", async () => {
  const h = router();
  h.instance.register("run-1", context());
  expect(h.instance.decideReply(reply("确认 ABC234"))).toBeNull();
  const pending = h.instance.port.request(request());
  await tick();
  expect(h.instance.decideReply(reply("确认 ABC234", { senderId: "staff-2" }))).toBeNull();
  expect(h.instance.decideReply(reply("确认 ABC234"))).toBe("unknown_code");
  h.instance.decideReply(reply(`确认 ${codeOf(h.prompts[0]!)}`));
  await pending;
});

test("a failed prompt send is audited as prompt_failed with the approval id", async () => {
  const audits: SharedMcpConfirmationAudit[] = [];
  const instance = createSharedMcpConfirmationRouter({
    send: () => { throw new Error("card api down"); }, audit: (_i, detail) => { audits.push(detail); }, countApprovedSince: () => 0,
  });
  instance.register("run-1", context());
  await expect(instance.port.request(request())).resolves.toBe("expired");
  expect(audits.map(row => row.outcome)).toEqual(["requested", "prompt_failed", "expired"]);
  expect(audits[1]!.approvalId).toBe(audits[0]!.approvalId);
});

test("an unanswered request expires and is audited", async () => {
  const h = router({ ttlMs: 30 });
  h.instance.register("run-1", context());
  await expect(h.instance.port.request(request())).resolves.toBe("expired");
  expect(h.audits.map(row => row.outcome)).toEqual(["requested", "expired"]);
});

test("an aborted call and an unregistered run settle expired", async () => {
  const h = router();
  const abort = new AbortController();
  h.instance.register("run-1", context());
  const aborted = h.instance.port.request(request("run-1", abort.signal));
  await tick();
  abort.abort();
  await expect(aborted).resolves.toBe("expired");
  const unregister = h.instance.register("run-2", context());
  const closing = h.instance.port.request(request("run-2"));
  await tick();
  unregister();
  await expect(closing).resolves.toBe("expired");
  await expect(h.instance.port.request(request("run-2"))).resolves.toBe("rejected");
  expect(h.audits.map(row => row.outcome)).toEqual(["requested", "expired", "requested", "expired"]);
});

test("the hourly quota uses the injected count and clock and audits hourly_limit", async () => {
  const h = router({ count: 20, now: () => 10_000_000 });
  h.instance.register("run-1", context());
  await expect(h.instance.port.request(request())).resolves.toBe("rejected");
  expect(h.counted).toEqual([10_000_000 - 3_600_000]);
  expect(h.audits.map(row => row.outcome)).toEqual(["hourly_limit"]);
  expect(h.prompts).toEqual([]);
  const below = router({ count: 19 });
  below.instance.register("run-1", context());
  const pending = below.instance.port.request(request());
  await tick();
  expect(below.prompts).toHaveLength(1);
  below.instance.decideReply(reply(`确认 ${codeOf(below.prompts[0]!)}`));
  await pending;
});

test("reply parsing strips a leading @mention, including one with spaces in the name", () => {
  expect(parseSharedMcpReply("确认 ABC234")).toEqual({ decision: "approve", code: "ABC234" });
  expect(parseSharedMcpReply("@机器人 取消 abc234")).toEqual({ decision: "reject", code: "ABC234" });
  expect(parseSharedMcpReply("@My Bot 确认 ABC234。")).toEqual({ decision: "approve", code: "ABC234" });
  expect(parseSharedMcpReply("@机器人 确认推送 ABC234")).toBeNull();
  expect(parseSharedMcpReply("@机器人 取消")).toBeNull();
  expect(parseSharedMcpReply("请确认 ABC234 谢谢")).toBeNull();
});

// ---- dispatcher ----

const server = (): McpServerConfig => ({
  serverId: "crm", label: "CRM", url: "https://crm.example.test/mcp", transport: "streamable-http" as const,
  auth: { kind: "bearer" as const }, readOnly: false, trusted: false, timeoutMs: 5000, createdAt: new Date().toISOString(),
});
const GRANT = { url: "http://127.0.0.1:4242/mcp", token: "T".repeat(43), servers: [{ serverId: "crm", label: "CRM", readOnly: false, tools: [{ name: "submit", tier: "write" as const }] }] };

function setup(options: { credentialConfigured?: boolean; bound?: boolean; mountFailure?: "throw" | "null" } = {}) {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "voxloom-shared-confirm-"));
  roots.push(root);
  const paths = resolvePaths(root);
  writeSettings(paths, { mcpServers: [server()] });
  const bound = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const entry: InstallationSharedMcpServer = { serverId: "crm", tools: [{ name: "submit", access: "write" }], fingerprint: sharedMcpFingerprint(server()), confirmedAt: 1 };
  const sharing = f.registry.setInstallationGroupSharing(bound.installationId, { mode: "mcp", sourceAccountId: null, pluginIds: [] }, bound.revision, "operator");
  const installation = f.registry.setInstallationSharedMcp(sharing.installationId, [entry], sharing.revision);
  let closes = 0;
  const host = {
    list: () => [{ serverId: "crm", label: "CRM", readOnly: false, credentialConfigured: options.credentialConfigured ?? true }],
    tools: async () => ({ ok: false as const, reason: "failed" as const }),
    prepare: async () => { if (options.mountFailure === "throw") throw new Error("private-mcp-provider-error"); if (options.mountFailure === "null") return null; return { grant: GRANT, close: async () => { closes++; } }; },
    close: async () => {},
  } as unknown as McpMountHost;
  const prompts: SharedMcpPrompt[] = [];
  const audits: SharedMcpConfirmationAudit[] = [];
  const confirmations = createSharedMcpConfirmationRouter({
    send: prompt => { prompts.push(prompt); dispatcher.sendSharedMcpPrompt(prompt); },
    audit: (id, detail) => { audits.push(detail); f.registry.recordSharedMcpWrite(id, detail); },
    countApprovedSince: (id, since) => f.registry.countSharedMcpWrites(id, { outcome: "approved", since }),
  });
  let personalSubmissions = 0;
  const dispatcher: Dispatcher = new Dispatcher({
    ...f.dependencies, paths, sharedMcp: { host, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations, hostLabel: "平台" },
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: {
      inspectSender: () => ({ bound: options.bound ?? false, services: [] }) as never,
      async submit() { personalSubmissions++; return { created: true }; },
    } },
  });
  const connection = f.registry.getConnection("c1")!;
  const event = (msgId: string, text: string, staffId = "staff-1") => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: staffId, senderId: `open-${staffId}`,
    senderCorpId: "corp-1", senderNick: "小王", msgtype: "text", text: { content: text }, isInAtList: true,
  }), 1, connection).event;
  // The run stands in for the proxy: a write call that waits on the router's port.
  const outcomes: string[] = [];
  f.runtime.beforeComplete = async input => {
    if (input.message !== "提交订单") return;
    outcomes.push(await confirmations.port.request({ runRef: input.correlationId, serverId: "crm", tool: "submit", argsSummary: "id=7", signal: new AbortController().signal }));
  };
  return { f, installation, event, dispatcher, prompts, audits, outcomes, closes: () => closes, personalSubmissions: () => personalSubmissions };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick();
  expect(check()).toBe(true);
}
const sentTexts = (h: ReturnType<typeof setup>) => h.f.channel.sent.map(item => item.message.text);

test("the initiator's confirmation is handled while the run is still blocked on the lane", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event("msg-1", "提交订单"));
  const first = h.dispatcher.tick(later());
  await until(() => h.prompts.length === 1);
  expect(h.outcomes).toEqual([]);
  h.f.registry.acceptEvent(h.event("msg-2", `@机器人 确认 ${codeOf(h.prompts[0]!)}`));
  await h.dispatcher.tick(later());
  await first;
  expect(h.outcomes).toEqual(["approved"]);
  expect(sentTexts(h)).toContain("已确认，继续执行。");
  // The confirmation did not run as a conversation turn.
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(sentTexts(h).some(text => text?.includes("@小王") && text.includes("crm/submit"))).toBe(true);
  expect(h.closes()).toBe(1);
  expect(h.f.registry.listSharedMcpWrites(h.installation.installationId, 10).map(row => row.outcome)).toEqual(["approved", "requested"]);
  expect(h.f.registry.getOutboundByInbox(`shared-mcp-confirm:${h.prompts[0]!.approvalId}`)).not.toBeNull();
});

test("a cancel fails the held call", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event("msg-1", "提交订单"));
  // Both fixture events have receivedAt=1. Hold the logical dispatcher clock
  // while waiting for approval; wall-clock CPU contention must not expire the
  // fixture's 100ms inbox lease and dispatch the held request a second time.
  const now = later();
  const first = h.dispatcher.tick(now);
  await until(() => h.prompts.length === 1);
  h.f.registry.acceptEvent(h.event("msg-2", `@机器人 取消 ${codeOf(h.prompts[0]!)}`));
  await h.dispatcher.tick(now);
  await first;
  expect(h.outcomes).toEqual(["rejected"]);
  expect(sentTexts(h)).toContain("已取消该写操作。");
});

test("a wrong code from the initiator gets the invalid-code reply and the call stays held", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event("msg-1", "提交订单"));
  const first = h.dispatcher.tick(later());
  await until(() => h.prompts.length === 1);
  h.f.registry.acceptEvent(h.event("msg-2", "@机器人 确认 ZZZZZZ"));
  await h.dispatcher.tick(later());
  expect(sentTexts(h)).toContain("确认码无效或已过期。");
  expect(h.outcomes).toEqual([]);
  h.f.registry.acceptEvent(h.event("msg-3", `确认 ${codeOf(h.prompts[0]!)}`));
  await h.dispatcher.tick(later());
  await first;
  expect(h.outcomes).toEqual(["approved"]);
});

test("another sender's reply is not intercepted and cannot settle the call", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event("msg-1", "提交订单"));
  const first = h.dispatcher.tick(later());
  await until(() => h.prompts.length === 1);
  const code = codeOf(h.prompts[0]!);
  h.f.registry.acceptEvent(h.event("msg-2", `@机器人 确认 ${code}`, "staff-2"));
  // This message takes the normal path (and queues for a slot behind the held run), it is not a confirmation.
  const second = h.dispatcher.tick(later());
  await tick();
  await tick();
  expect(h.outcomes).toEqual([]);
  expect(sentTexts(h)).not.toContain("已确认，继续执行。");
  expect(sentTexts(h)).not.toContain("确认码无效或已过期。");
  h.f.registry.acceptEvent(h.event("msg-3", `确认 ${code}`));
  await h.dispatcher.tick(later());
  await Promise.all([first, second]);
  expect(h.outcomes).toEqual(["approved"]);
  expect(h.f.runtime.calls).toHaveLength(2);
});

// R6-2: there is no intent step. An open sender gets the read-only route; whatever cannot be mounted is said so in the run, never swapped
// for a personal account. A registered sender runs as themselves instead (covered by the R6-2 invariants).
test("unavailable shared credentials: the read-only run goes on without the tools, says so, and never falls back to a personal account", async () => {
  const h = setup({ credentialConfigured: false });
  const accepted = h.f.registry.acceptEvent(h.event("missing-shared-credentials", "提交订单"));
  await h.dispatcher.tick();
  expect(h.personalSubmissions()).toBe(0);
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.f.runtime.calls[0]!.externalMcp).toBeUndefined();
  expect(h.f.runtime.calls[0]!.instructions.some((text: string) => text.includes("共享工具这次暂不可用"))).toBe(true);
  expect(h.f.registry.getRun(accepted.inboxId)).toMatchObject({ status: "completed" });
});

for (const mountFailure of ["throw", "null"] as const) {
  test(`shared tool mount failure (${mountFailure}) is told to the run, not leaked, and never swapped for a personal account`, async () => {
    const h = setup({ mountFailure });
    h.f.registry.acceptEvent(h.event("mount-failure", "提交订单"));
    await h.dispatcher.tick();
    expect(h.personalSubmissions()).toBe(0);
    expect(h.f.runtime.calls).toHaveLength(1);
    expect(h.f.runtime.calls[0]!.externalMcp).toBeUndefined();
    expect(h.f.runtime.calls[0]!.instructions.some((text: string) => text.includes("共享工具这次暂不可用"))).toBe(true);
    expect(JSON.stringify(h.f.runtime.calls[0]!.instructions)).not.toContain("private-mcp-provider-error");
    expect(h.f.channel.updates.at(-1)!.content).not.toContain("private-mcp-provider-error");
  });
}

test("a registered sender is not the shared read-only route's: the message becomes their own task and no shared run starts", async () => {
  const h = setup({ bound: true });
  h.f.registry.acceptEvent(h.event("bound-sender", "提交订单"));
  await h.dispatcher.tick();
  expect(h.personalSubmissions()).toBe(1);
  expect(h.f.runtime.calls).toHaveLength(0);
});

test("a streamed group answer stays shared and intact for an open sender", async () => {
  const h = setup({ bound: false });
  h.f.runtime.runResultText = "已用群共享能力完成分析；无需个人账号。";
  h.f.registry.acceptEvent(h.event("shared-answer", "用群共享工具分析订单"));
  await h.dispatcher.tick();
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.f.runtime.calls[0]!.externalMcp).toEqual(GRANT);
  expect(h.f.runtime.calls[0]!.instructions.some((text: string) => text.includes("请私聊我（点我的头像）"))).toBe(true);
  expect(h.personalSubmissions()).toBe(0);
  expect(h.f.channel.updates.some(update => !update.final && update.content.includes("已用群共享能力"))).toBe(true);
  expect(h.f.channel.updates.at(-1)).toMatchObject({ content: `> 小王: 用群共享工具分析订单\n\n<a atId="staff-1">小王</a> ${h.f.runtime.runResultText}`, final: true, error: false });
});

test("hourly caps are per level: write 20, high 5; the count is asked for the call's level", async () => {
  // 5 approved high calls block a high call, but the same count still lets a write call through.
  const h = router({ count: 5 });
  h.instance.register("run-1", context());
  await expect(h.instance.port.request({ ...request(), level: "high", reason: "destructive" })).resolves.toBe("rejected");
  expect(h.countedLevels).toEqual(["high"]);
  expect(h.audits).toMatchObject([{ outcome: "hourly_limit", level: "high" }]);
  const write = router({ count: (level) => (level === "high" ? 5 : 19) });
  write.instance.register("run-1", context());
  const pending = write.instance.port.request(request());
  await tick();
  expect(write.countedLevels).toEqual(["write"]);
  expect(write.audits[0]).toMatchObject({ outcome: "requested", level: "write" });
  write.instance.decideReply(reply(`确认 ${codeOf(write.prompts[0]!)}`));
  await expect(pending).resolves.toBe("approved");
  // 4 high calls leave room for a fifth, which names the risk and the reason in the prompt.
  const high = router({ count: (level) => (level === "high" ? 4 : 99) });
  high.instance.register("run-1", context());
  const fifth = high.instance.port.request({ ...request(), level: "high", reason: "external_send" });
  await tick();
  expect(high.prompts[0]!.text).toContain("高风险操作（对外发送）");
  expect(high.prompts[0]!.text).toContain("「crm/submit」");
  expect(high.audits[0]).toMatchObject({ outcome: "requested", level: "high" });
  high.instance.decideReply(reply(`确认 ${codeOf(high.prompts[0]!)}`));
  await expect(fifth).resolves.toBe("approved");
  expect(high.audits.map(row => [row.outcome, row.level])).toEqual([["requested", "high"], ["approved", "high"]]);
});

test("the registry counts approved shared writes per level; rows without a level count as write", async () => {
  const { Registry } = await import("../src/storage/registry.ts");
  const { resolvePaths: resolve } = await import("../src/config/paths.ts");
  const dir = mkdtempSync(join(tmpdir(), "voxloom-shared-level-"));
  roots.push(dir);
  const registry = Registry.open(resolve(dir).registryDb);
  try {
    const row = (outcome: string, level?: "write" | "high") => registry.recordSharedMcpWrite("inst-1", { outcome, serverId: "crm", tool: "t", ...(level === undefined ? {} : { level }) });
    row("approved"); row("approved", "write"); row("approved", "high"); row("approved", "high"); row("rejected", "high");
    const since = Date.now() - 1000;
    expect(registry.countSharedMcpWrites("inst-1", { outcome: "approved", since, level: "high" })).toBe(2);
    expect(registry.countSharedMcpWrites("inst-1", { outcome: "approved", since, level: "write" })).toBe(2);
    expect(registry.countSharedMcpWrites("inst-1", { outcome: "approved", since })).toBe(4);
  } finally { registry.close(); }
});
