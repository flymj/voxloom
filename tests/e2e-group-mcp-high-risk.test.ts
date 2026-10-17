// U6 e2e: an operator shares read / write / high tools of a mock MCP server to a DingTalk group; a member's run reaches them
// through the REAL mount proxy; the high-risk call waits for the initiator's in-group confirmation, is capped per run and per hour.
// REAL: AdminService.setInstallationSharedMcp, McpMountHost + mount proxy, confirmation router, Dispatcher, Registry audit rows.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { AdminService, type SharedMcpToolsSource } from "../src/admin/admin-service.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createSharedMcpConfirmationRouter, type SharedMcpPrompt } from "../src/dispatch/shared-mcp-confirm.ts";
import { createMcpMountHost, type McpMountHost } from "../src/mcp/mount-host.ts";
import type { McpAuditLine } from "../src/mcp/mount-server.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const later = () => Date.now() + 1_000;
const codeOf = (prompt: SharedMcpPrompt) => /确认 ([A-Z0-9]{6})」/u.exec(prompt.text)![1]!;

test("group share with a high-risk tool: acknowledged share, in-group confirmation by the initiator only, per-run cap 2, hourly cap 5", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "e2e-group-mcp-high-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const mock = startMockMcpServer({ extraTools: [{ name: "purge_all", description: "Purge everything", annotations: { destructiveHint: true } }] });
  cleanups.push(() => mock.stop());
  writeSettings(paths, { mcpServers: [{
    serverId: "quotes", label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString(),
  }] });
  const credentials = CredentialStore.open(paths.credentialsFile);
  credentials.putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });

  // Composition: router -> host (its single confirmation port) -> dispatcher.
  const prompts: SharedMcpPrompt[] = [];
  const mountAudit: McpAuditLine[] = [];
  const installation0 = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const id = installation0.installationId;
  const confirmations = createSharedMcpConfirmationRouter({
    send: prompt => { prompts.push(prompt); dispatcher.sendSharedMcpPrompt(prompt); },
    audit: (installationId, detail) => { f.registry.recordSharedMcpWrite(installationId, detail); },
    countApprovedSince: (installationId, since, level) => f.registry.countSharedMcpWrites(installationId, { outcome: "approved", since, level }),
  });
  const host: McpMountHost = createMcpMountHost({ paths, credentials, confirmation: confirmations.port, audit: line => { mountAudit.push(line); } });
  cleanups.push(() => host.close());
  const dispatcher: Dispatcher = new Dispatcher({ ...f.dependencies, paths, sharedMcp: { host, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations, hostLabel: "平台" },
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: () => ({ bound: false, services: [] }) as never, async submit() { return { created: true }; } } } });
  Object.assign(f.runtime, { completePrompt: async () => JSON.stringify({ intent: "shared_operation" }) });

  // Operator side: the share needs the group_share_high acknowledgement.
  const sharedMcpTools: SharedMcpToolsSource = { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, list: o => host.list(o), tools: (o, s) => host.tools(o, s) };
  const admin = new AdminService({ registry: f.registry, workspaces: f.workspaceManager, paths, credentials, sharedMcpTools });
  const sharing = f.registry.setInstallationGroupSharing(id, { mode: "mcp", sourceAccountId: null, pluginIds: [] }, installation0.revision, "operator");
  const servers = [{ serverId: "quotes", tools: [{ name: "get_quote", access: "read" }, { name: "submit_order", access: "write" }, { name: "purge_all", access: "high" }] }];
  const refused = await admin.setInstallationSharedMcp(id, { servers, expectedRevision: sharing.revision, acknowledged: ["group_share", "group_share_write"] }).catch(error => error);
  expect(refused).toMatchObject({ code: "confirmation_required", details: { changes: ["group_share_high"] } });
  expect(refused.details.preview).toContain("purge_all（破坏性）");
  expect(refused.details.preview).toContain("每小时最多 5 次");
  expect(f.registry.getInstallation(id)!.sharedMcp).toEqual([]);
  const shared = await admin.setInstallationSharedMcp(id, { servers, expectedRevision: sharing.revision, acknowledged: ["group_share_high"] });
  expect(shared.sharedMcp[0]!.tools).toEqual([
    { name: "get_quote", access: "read" }, { name: "purge_all", access: "high" }, { name: "submit_order", access: "write" },
  ]);

  // The run stands in for the model: it drives the mount proxy with the grant the Dispatcher gave it.
  const results: Array<{ tool: string; isError: boolean; text: string }> = [];
  const upstreamCalls = (tool: string) => mock.calls.filter(call => call.tool === tool).length;
  let listedTools: string[] = [];
  f.runtime.beforeComplete = async input => {
    if (input.message !== "清空数据" && input.message !== "再清一次") return;
    const grant = input.externalMcp!;
    const rpc = async (method: string, params: unknown) => {
      const response = await fetch(grant.url, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      return (await response.json() as any).result;
    };
    const call = async (tool: string) => {
      const result = await rpc("tools/call", { name: `quotes__${tool}`, arguments: { symbol: "AAPL" } });
      results.push({ tool, isError: result.isError === true, text: result.content?.[0]?.text ?? "" });
    };
    if (input.message === "清空数据") {
      listedTools = (await rpc("tools/list", {})).tools.map((tool: { name: string }) => tool.name).sort();
      await call("get_quote");
      await call("purge_all");
      await call("purge_all");
      await call("purge_all");
    } else {
      await call("purge_all");
    }
  };
  const connection = f.registry.getConnection("c1")!;
  const event = (msgId: string, text: string, staffId = "staff-1") => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: staffId, senderId: `open-${staffId}`,
    senderCorpId: "corp-1", senderNick: staffId === "staff-1" ? "小王" : "小李", msgtype: "text", text: { content: text }, isInAtList: true,
  }), 1, connection).event;
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await tick(); expect(check()).toBe(true); };
  const sent = () => f.channel.sent.map(item => item.message.text);

  // Run 1: first purge_all waits for the initiator.
  f.registry.acceptEvent(event("m1", "清空数据"));
  const first = dispatcher.tick(later());
  await until(() => prompts.length === 1);
  expect(prompts[0]!.text).toContain("高风险操作（破坏性）");
  expect(prompts[0]!.text).toContain("「quotes/purge_all」");
  const code = codeOf(prompts[0]!);
  // Another sender's "确认 CODE" is an ordinary message: it does not settle the call.
  f.registry.acceptEvent(event("m2", `@机器人 确认 ${code}`, "staff-2"));
  const second = dispatcher.tick(later());
  await tick(); await tick();
  expect(upstreamCalls("purge_all")).toBe(0);
  expect(sent()).not.toContain("已确认，继续执行。");
  expect(results.map(r => r.tool)).toEqual(["get_quote"]);
  // The initiator's confirmation executes it.
  f.registry.acceptEvent(event("m3", `确认 ${code}`));
  await dispatcher.tick(later());
  await until(() => prompts.length === 2);
  expect(upstreamCalls("purge_all")).toBe(1);
  // The second high call in the same run is allowed after its own confirmation.
  f.registry.acceptEvent(event("m4", `确认 ${codeOf(prompts[1]!)}`));
  await dispatcher.tick(later());
  await Promise.all([first, second]);
  expect(listedTools).toEqual(["quotes__get_quote", "quotes__purge_all", "quotes__submit_order"]);
  expect(upstreamCalls("purge_all")).toBe(2);
  // The third is refused by maxHighCalls (2) without asking.
  expect(prompts).toHaveLength(2);
  expect(results.map(r => [r.tool, r.isError])).toEqual([["get_quote", false], ["purge_all", false], ["purge_all", false], ["purge_all", true]]);
  expect(results[3]!.text).toBe("high-risk call budget exhausted for this run");
  expect(mountAudit.filter(line => line.tool === "purge_all").map(line => [line.level, line.outcome])).toEqual([["high", "ok"], ["high", "ok"], ["high", "budget_exceeded"]]);

  // Hourly cap: bring the approved high count to 5; the next request is refused without a prompt.
  for (let i = 0; i < 3; i++) f.registry.recordSharedMcpWrite(id, { outcome: "approved", serverId: "quotes", tool: "purge_all", level: "high" });
  expect(f.registry.countSharedMcpWrites(id, { outcome: "approved", since: Date.now() - 3_600_000, level: "high" })).toBe(5);
  results.length = 0;
  f.registry.acceptEvent(event("m5", "再清一次"));
  await dispatcher.tick(later());
  expect(prompts).toHaveLength(2);
  expect(results).toMatchObject([{ tool: "purge_all", isError: true }]);
  expect(upstreamCalls("purge_all")).toBe(2);
  expect(mountAudit.at(-1)).toMatchObject({ tool: "purge_all", level: "high", outcome: "rejected" });

  // Audit rows (router side) all carry level high for the purge_all requests and outcomes.
  const rows = f.registry.listSharedMcpWrites(id, 50).filter(row => row.tool === "purge_all").reverse();
  expect(rows.map(row => row.outcome)).toEqual(["requested", "approved", "requested", "approved", "approved", "approved", "approved", "hourly_limit"]);
  expect(rows.every(row => row.level === "high")).toBe(true);
});
