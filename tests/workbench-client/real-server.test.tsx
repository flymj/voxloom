// The client's own actions against a real in-process Workbench: AppHost over HTTP with account sessions, group sharing,
// rooms and the loop gateway behind it (the setup of tests/workbench-loop-http-e2e.test.ts). Only the browser is stood in
// for: a fetch that adds the session cookie and the origin a browser would send.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../../src/admin/console-server.ts";
import { AppHost } from "../../src/app.ts";
import { prepareAccountTenant } from "../../src/accounts/tenant-layout.ts";
import { ensureWorkbenchConnection } from "../../src/channels/workbench/ensure.ts";
import { workbenchConversationId } from "../../src/channels/workbench/model.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { LoopScheduler } from "../../src/loops/scheduler.ts";
import { CredentialStore } from "../../src/secrets/credential-store.ts";
import { Registry } from "../../src/storage/registry.ts";
import { removeBuiltinFixture } from "../helpers/plugin-builtins.ts";
import { useClientDom, waitFor } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function boot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workbench-client-real-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const accounts = registry.accounts();
  const scheduler = spyOn(LoopScheduler.prototype, "start").mockImplementation(() => {});
  const owner = await accounts.register({ username: "owner", password: "Password-123456", displayName: "Olive" });
  const member = await accounts.register({ username: "member", password: "Password-123456", displayName: "Max" });
  const layout = prepareAccountTenant(paths, owner.user.userId);
  const tenant = Registry.open(layout.paths.registryDb);
  const credentials = CredentialStore.open(layout.paths.credentialsFile);
  const agent = tenant.createAgent({ displayName: "Loop agent", modelId: "fixture:model", continuousTask: { enabled: true } });
  const connection = ensureWorkbenchConnection(tenant, credentials);
  const conversation = workbenchConversationId(agent.agentId);
  tenant.discover({ provider: "workbench", connectionId: connection.connectionId, conversationId: conversation, conversationKind: "direct", displayName: "Loop agent", seenAt: Date.now() });
  const installed = tenant.bindGroup(connection.connectionId, conversation, agent.agentId, null);
  tenant.setInstallationTaskMode(installed.installationId, "private_task", installed.revision);
  tenant.close();
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [owner.user.userId, member.user.userId]);
  accounts.setWorkbenchAgentShare(owner.user.userId, agent.agentId, [group.groupId], []);
  const console_ = await startAdminConsole({ paths, port: 0, token: "console-e2e-token" });
  const host = await AppHost.start(paths, { workbench: { hostname: "127.0.0.1", port: 0 } });
  closers.push(async () => {
    try { await host.close(); await console_.stop(); registry.close(); removeBuiltinFixture(root); } finally { scheduler.mockRestore(); }
  });
  const origin = new URL(host.workbenchOpenUrl!).origin;
  /** What the browser adds: the session cookie and the page's origin; paths are made absolute. */
  const browserFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", `voxloom_session=${owner.sessionToken}`);
    headers.set("origin", origin);
    return fetch(origin + String(input), { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(15000) });
  }) as typeof fetch;
  const direct = async (path: string, method = "GET", body?: unknown) => {
    const response = await browserFetch(`/api/workbench/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json", "x-voxloom-account-id": owner.user.userId }, body: JSON.stringify(body) }), ...(body === undefined ? { headers: { "x-voxloom-account-id": owner.user.userId } } : {}) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { accounts, owner, member, agent, group, conversation, browserFetch, direct };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type El = { textContent: string | null; getAttribute(name: string): string | null; dispatchEvent(event: never): boolean; tagName: string };

/**
 * Real HTTP, the live stream and the polling update the page on their own schedule, so after mounting the page is driven
 * the way a browser drives it: plain events and waiting, outside act.
 */
async function mountOwner(server: Awaited<ReturnType<typeof boot>>) {
  const runtime = await app.mount(server.browserFetch);
  await waitFor(() => runtime.store.getState().auth.user !== null, "the page to restore the session over real HTTP");
  await app.settle();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const document = app.dom().document;
  const window = app.dom().window;
  const $ = (selector: string) => document.querySelector(selector) as unknown as El | null;
  const $$ = (selector: string) => [...document.querySelectorAll(selector)] as unknown as El[];
  return {
    store: runtime.store,
    $,
    $$,
    byText: (selector: string, text: string) => $$(selector).find((node) => node.textContent?.trim() === text) ?? null,
    click: async (target: El | null | undefined) => {
      if (!target) throw new Error("nothing to click");
      target.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
      await sleep(150);
    },
    fill: async (field: El, value: string) => {
      const kind = field.tagName === "TEXTAREA" ? "HTMLTextAreaElement" : "HTMLInputElement";
      Object.getOwnPropertyDescriptor((window as unknown as Record<string, { prototype: object }>)[kind]!.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
      await sleep(50);
    },
  };
}

const until = async (check: () => boolean, label: string) => {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return;
    await sleep(100);
  }
  throw new Error(`timed out: ${label}`);
};

describe("the client against a real Workbench", () => {
  test("task mode, sharing, a room and a continuous task, each driven by the client's own controls", async () => {
    const server = await boot();
    const o = await mountOwner(server);
    try {
      const state = () => o.store.getState();
      expect(state().auth.user!.userId).toBe(server.owner.user.userId);
      await until(() => state().activeAgentId === server.agent.agentId || state().session !== null, "session");
      if (state().activeAgentId === null) await o.click(o.$(`[data-agent="${server.agent.agentId}"]`));
      await until(() => state().activeAgentId === server.agent.agentId, "agent open");

      // Task mode: the switch follows the server's answer; a change behind its back is a conflict that refreshes it.
      const task = () => o.$('[data-action-key="task-mode"]')!;
      expect(task().getAttribute("aria-pressed")).toBe("true");
      await o.click(task());
      await until(() => task().getAttribute("aria-pressed") === "false", "task mode off");
      expect((await server.direct("/threads", "POST", { agentId: server.agent.agentId })).body["taskMode"]).toBe("conversation");
      const behind = await server.direct(`/conversations/${encodeURIComponent(server.conversation)}/task-mode`, "POST", { taskMode: "private_task", expectedRevision: state().session!.agents[0]!.installationRevision });
      expect(behind.status).toBe(200);
      await o.click(task());
      await until(() => state().toast !== null, "conflict toast");
      expect(state().toast!.text).toBe("内容已变化，已为你刷新，请重试。");
      expect(task().getAttribute("aria-pressed")).toBe("true");

      // Sharing: the dialog shows what the server holds; saving changes it for the Group.
      expect(server.accounts.workbenchAgentShare(server.owner.user.userId, server.agent.agentId).groupIds).toEqual([server.group.groupId]);
      await o.click(o.$('[data-action-key="share"]'));
      await until(() => o.$('[role="dialog"] h2')?.textContent === "共享 Loop agent", "share dialog");
      expect(o.$$('[role="dialog"] [role="checkbox"]').map((row) => [row.textContent, row.getAttribute("aria-checked")])[0]).toEqual(["Engineering", "true"]);

      // A room, from the rail's +: Max and the shared Agent are invited.
      await o.click(o.byText('[role="dialog"] button', "取消"));
      await o.click(o.$("[data-room-create]"));
      await until(() => o.$('[role="dialog"] h2')?.textContent === "新建讨论", "room dialog");
      await o.fill(o.$('[role="dialog"] input')!, "周会");
      const rowsOf = () => o.$$('[role="dialog"] [role="checkbox"]');
      expect(rowsOf().map((row) => row.textContent)).toContain("Max");
      await o.click(rowsOf().find((row) => row.textContent === "Max")!);
      const bot = rowsOf().find((row) => row.textContent!.startsWith("Loop agent"));
      expect(bot).toBeDefined();
      await o.click(bot!);
      await o.click(o.byText('[role="dialog"] button', "创建讨论"));
      await until(() => state().activeAgentId?.startsWith("room:") === true, "room opened");
      const roomId = state().activeAgentId!.slice(5);
      const stored = await server.direct(`/rooms/${roomId}`);
      expect(stored.body["room"]).toMatchObject({ displayName: "周会", canManage: true, memberIds: expect.arrayContaining([server.owner.user.userId, server.member.user.userId]) });
      expect(stored.body["room"].agentRefs).toEqual([{ ownerAccountId: server.owner.user.userId, agentId: server.agent.agentId }]);
      expect(o.$("main h1")!.textContent).toBe("讨论 · 周会");
      // ... and its roster is editable from the header: Max leaves.
      await o.click(o.$('[data-action-key="members"]'));
      await until(() => o.$('[role="dialog"] h2')?.textContent === "群成员 · 周会", "roster dialog");
      await o.click(rowsOf().find((row) => row.textContent === "Max")!);
      await o.click(o.byText('[role="dialog"] button', "保存成员"));
      await until(() => !(state().session!.agents.find((agent) => agent.agentId === `room:${roomId}`) as { memberIds: string[] } | undefined)?.memberIds.includes(server.member.user.userId), "roster saved");
      expect((await server.direct(`/rooms/${roomId}`)).body["room"].memberIds).toEqual([server.owner.user.userId]);

      // Back to the Agent: saving the share dialog with the Group unticked withdraws the share.
      await o.click(o.$(`[data-agent="${server.agent.agentId}"]`));
      await until(() => state().activeAgentId === server.agent.agentId, "agent reopened");
      await o.click(o.$('[data-action-key="share"]'));
      await until(() => o.$('[role="dialog"] h2')?.textContent === "共享 Loop agent", "share dialog again");
      await o.click(o.$$('[role="dialog"] [role="checkbox"]')[0]!);
      await o.click(o.byText('[role="dialog"] button', "保存"));
      await until(() => server.accounts.workbenchAgentShare(server.owner.user.userId, server.agent.agentId).groupIds.length === 0, "share withdrawn");

      // A continuous task: created from the form, paused from its card, with the revision the card holds.
      const loops = () => o.$('[data-action-key="loops"]')!;
      await o.click(loops());
      await until(() => o.$('textarea[name="loop-goal"]') !== null, "loop form");
      await o.fill(o.$('textarea[name="loop-goal"]')!, "Track this issue");
      await o.click(o.byText("[data-loop-panel] button", "创建持续任务"));
      await until(() => o.$("[data-loop-id]") !== null, "loop card");
      expect(o.$("[data-loop-id]")!.textContent).toContain("Track this issue");
      await o.click(o.$('[data-loop-action="pause"]'));
      await until(() => o.$("[data-loop-id]")!.textContent!.includes("已暂停"), "loop paused");
      const listed = await server.direct(`/conversations/${encodeURIComponent(server.conversation)}/loops`);
      expect(listed.body["loops"][0]).toMatchObject({ goal: "Track this issue", status: "paused", revision: 2 });
      expect(loops().textContent).toBe("持续任务 · 1");
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
  }, 60000);
});
