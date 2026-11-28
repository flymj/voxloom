import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import type { McpServerConfig } from "../src/config/settings.ts";
import { startMcpMountServer, summarizeMcpArguments, type McpAuditLine, type McpConfirmationOutcome, type McpMountServerHandle } from "../src/mcp/mount-server.ts";
import { createMcpClient } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpOptions, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function config(server: MockMcpServer, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    serverId: "quotes", label: "Quotes", url: server.url, transport: "streamable-http", auth: { kind: "bearer" },
    timeoutMs: 5000, readOnly: true, createdAt: new Date().toISOString(), ...overrides,
  } as McpServerConfig;
}

async function setup(overrides: Partial<McpServerConfig> = {}, answer: McpConfirmationOutcome | (() => Promise<McpConfirmationOutcome>) = "approved", defaultAudit = false, upstreamOptions: MockMcpOptions = {}) {
  const upstream = startMockMcpServer(upstreamOptions);
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-mount-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  const configs = new Map<string, McpServerConfig>([["quotes", config(upstream, overrides)]]);
  const audit: McpAuditLine[] = [];
  const asked: Array<{ runRef: string; serverId: string; tool: string; argsSummary: string; level?: string | undefined; reason?: string | undefined }> = [];
  const mount: McpMountServerHandle = await startMcpMountServer({
    resolveServer: (id) => configs.get(id) ?? null,
    createClient: (c) => createMcpClient(store, c),
    confirmation: { request: async (input) => {
      asked.push({ runRef: input.runRef, serverId: input.serverId, tool: input.tool, argsSummary: input.argsSummary, level: input.level, reason: input.reason });
      return typeof answer === "function" ? await answer() : answer;
    } },
    ...(defaultAudit ? {} : { audit: (line: McpAuditLine) => void audit.push(line) }),
  });
  cleanup.push(() => mount.close());
  const grant = mount.issueGrant({ runRef: "run-1", serverIds: ["quotes"] });
  const rpc = async (token: string, method: string, params: unknown = {}, id: number | undefined = 1) => {
    const response = await fetch(mount.url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), text };
  };
  return { upstream, store, mount, grant, rpc, audit, asked, configs };
}

test("read-only mount hides write-tier tools; names are <serverId>__<tool>", async () => {
  const { grant, rpc } = await setup();
  const listed = await rpc(grant.token, "tools/list");
  const names = listed.body.result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(names).toEqual(["quotes__broken", "quotes__get_quote"]);
  expect(listed.body.result.tools[0].description).toContain("[Quotes]");
});

test("writable mount lists write-tier tools flagged as write; allow/deny filter first", async () => {
  const { grant, rpc } = await setup({ readOnly: false });
  const names = (await rpc(grant.token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(names).toEqual(["quotes__broken", "quotes__get_quote", "quotes__submit_order"]);
  const filtered = await setup({ readOnly: false, tools: { deny: ["submit_*"], allow: ["get_*", "submit_*"] } });
  expect((await filtered.rpc(filtered.grant.token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["quotes__get_quote"]);
  const confirm = await setup({ readOnly: true, tools: { confirm: ["get_*"] } });
  expect((await confirm.rpc(confirm.grant.token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["quotes__broken"]);
});

test("a read tool executes immediately and returns upstream content", async () => {
  const { grant, rpc, asked, audit } = await setup();
  const called = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(called.body.result.content[0].text).toBe("quote AAPL 123.45");
  expect(asked).toEqual([]);
  expect(audit).toEqual([{ kind: "mcp_tool_call", runRef: "run-1", serverId: "quotes", tool: "get_quote", tier: "read", level: "read", outcome: "ok" }]);
});

test("write call on a read-only mount is refused without asking or reaching upstream", async () => {
  const { grant, rpc, asked, upstream, audit } = await setup();
  const called = await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL" } });
  expect(called.body.result).toEqual({ isError: true, content: [{ type: "text", text: "tool is write-tier; server mounted read-only" }] });
  expect(asked).toEqual([]);
  expect(upstream.calls.some((call) => call.tool === "submit_order")).toBe(false);
  expect(audit.at(-1)).toMatchObject({ tier: "write", outcome: "refused_read_only" });
});

test("write call on a writable mount executes only after approval", async () => {
  const { grant, rpc, asked, upstream, audit } = await setup({ readOnly: false }, "approved");
  const called = await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL", quantity: 3, api_key: "sekret-value" } });
  expect(called.body.result.content[0].text).toBe("order accepted AAPL");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ runRef: "run-1", serverId: "quotes", tool: "submit_order" });
  expect(asked[0]!.argsSummary).toContain("AAPL");
  expect(asked[0]!.argsSummary).not.toContain("sekret-value");
  expect(audit.at(-1)).toMatchObject({ tier: "write", outcome: "ok" });
  expect(JSON.stringify(audit)).not.toContain("AAPL");
  expect(upstream.calls.filter((call) => call.tool === "submit_order")).toHaveLength(1);
});

test("rejected and expired confirmations never reach upstream", async () => {
  for (const [answer, text, outcome] of [["rejected", "user declined", "rejected"], ["expired", "confirmation expired", "expired"]] as const) {
    const { grant, rpc, upstream, audit } = await setup({ readOnly: false }, answer);
    const called = await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: {} });
    expect(called.body.result).toEqual({ isError: true, content: [{ type: "text", text }] });
    expect(upstream.calls.some((call) => call.tool === "submit_order")).toBe(false);
    expect(audit.at(-1)).toMatchObject({ outcome });
  }
});

test("grants are isolated: wrong token 401, foreign server refused, revoked grant stops", async () => {
  const { grant, rpc, mount, upstream } = await setup({ readOnly: false });
  expect((await rpc("A".repeat(43), "tools/list")).status).toBe(401);
  expect((await rpc("bad", "tools/list")).status).toBe(401);
  const other = mount.issueGrant({ runRef: "run-2", serverIds: [] });
  const foreign = await rpc(other.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(foreign.body.result).toMatchObject({ isError: true });
  expect(upstream.calls.some((call) => call.tool === "get_quote")).toBe(false);
  expect((await rpc(other.token, "tools/list")).body.result.tools).toEqual([]);
  await mount.revokeGrant(grant.grantId);
  expect((await rpc(grant.token, "tools/list")).status).toBe(401);
  expect((await rpc(other.token, "resources/list")).body.error.code).toBe(-32601);
});

test("revoking a grant aborts a held confirmation as expired", async () => {
  let release!: () => void;
  let entered!: () => void;
  const confirmationEntered = new Promise<void>((resolve) => { entered = resolve; });
  const { grant, rpc, mount, upstream } = await setup({ readOnly: false }, () => new Promise((resolve) => { release = () => resolve("approved"); entered(); }));
  const pending = rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: {} }).catch(() => null);
  await confirmationEntered;
  await mount.revokeGrant(grant.grantId);
  release();
  const settled = await pending;
  if (settled !== null) expect(settled.body.result?.isError ?? true).toBe(true);
  expect(upstream.calls.some((call) => call.tool === "submit_order")).toBe(false);
});

test("the upstream token never appears in responses or logs", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { upstream, grant, rpc } = await setup({}, "approved", true);
    const token = upstream.accessToken;
    const broken = await rpc(grant.token, "tools/call", { name: "quotes__broken", arguments: {} });
    expect(broken.body.result.isError).toBe(true);
    expect(broken.text).not.toContain(token);
    const listed = await rpc(grant.token, "tools/list");
    expect(listed.text).not.toContain(token);
    const output = JSON.stringify([log.mock.calls, error.mock.calls, warn.mock.calls]);
    expect(output).not.toContain(token);
    expect(output).toContain("mcp_tool_call");
  } finally {
    log.mockRestore(); error.mockRestore(); warn.mockRestore();
  }
});

test("upstream failures map to fixed sanitized text", async () => {
  const { upstream, grant, rpc } = await setup();
  upstream.accessToken = "rotated-elsewhere-token";
  const called = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(called.body.result.isError).toBe(true);
  expect(called.text).not.toContain("at-initial-token");
});

test("argument summaries are bounded and hide secret-looking keys", () => {
  const summary = summarizeMcpArguments({ symbol: "A", password: "p", nested: { Authorization: "Bearer x" }, big: "x".repeat(1000) });
  expect(summary.length).toBeLessThanOrEqual(303);
  expect(summary).not.toContain("Bearer x");
  expect(summary).toContain("[已隐藏]");
});

// ---- restricted (group-shared) grants ----
import type { McpGrantRestriction } from "../src/mcp/mount-server.ts";

type Allow = string | [string, "read" | "write" | "high"];
async function restricted(overrides: Partial<McpServerConfig> = {}, extra: Partial<McpGrantRestriction> = {}, allow: Allow[] = ["get_quote"], answer: McpConfirmationOutcome = "approved", upstreamOptions: MockMcpOptions = {}) {
  const env = await setup(overrides, answer, false, upstreamOptions);
  const context = { installationId: "inst-1", senderId: "sender-1" };
  const grant = env.mount.issueGrant({
    runRef: "run-r", serverIds: ["quotes"],
    restrict: { tools: new Map([["quotes", new Map(allow.map((item) => typeof item === "string" ? [item, "read" as const] : item))]]), context, ...extra },
  });
  const toolCalls = () => env.upstream.calls.filter((call) => call.tool !== undefined);
  return { ...env, grant, toolCalls };
}
const listedNames = async (rpc: Awaited<ReturnType<typeof setup>>["rpc"], token: string) =>
  (await rpc(token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name).sort();

test("restricted grant lists only allow-listed read tools; write, unlisted and unknown tools error without reaching upstream", async () => {
  const { grant, rpc, asked, toolCalls, audit } = await restricted();
  expect(await listedNames(rpc, grant.token)).toEqual(["quotes__get_quote"]);
  for (const name of ["quotes__submit_order", "quotes__broken", "quotes__brand_new"]) {
    const called = await rpc(grant.token, "tools/call", { name, arguments: {} });
    expect(called.body.result.isError).toBe(true);
  }
  expect(toolCalls()).toEqual([]);
  expect(asked).toEqual([]);
  expect(audit.map((line) => line.outcome)).toEqual(["unknown_tool", "unknown_tool", "unknown_tool"]);
});

const submit = (rpc: Awaited<ReturnType<typeof setup>>["rpc"], token: string) =>
  rpc(token, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "X" } });

test("R6-1 invariant: a shared-identity call runs only if the tool's level <= confirmedLevel; an unconfirmed write (restricted at read) is neither listed nor callable", async () => {
  // confirmedLevel read (pending): the write-tier tool is invisible and refused before upstream
  const pending = await restricted({ readOnly: false }, {}, ["get_quote", ["submit_order", "read"]]);
  expect(await listedNames(pending.rpc, pending.grant.token)).toEqual(["quotes__get_quote"]);
  expect((await submit(pending.rpc, pending.grant.token)).body.result.isError).toBe(true);
  expect(pending.toolCalls()).toEqual([]); expect(pending.asked).toEqual([]);
  // confirmedLevel write: the same tool is visible (held for the initiator's confirmation)
  const confirmed = await restricted({ readOnly: false }, {}, ["get_quote", ["submit_order", "write"]]);
  expect(await listedNames(confirmed.rpc, confirmed.grant.token)).toEqual(["quotes__get_quote", "quotes__submit_order"]);
});

test("a listed write tool on a writable server is visible, flagged, and held for confirmation before reaching upstream", async () => {
  const { grant, rpc, asked, toolCalls, audit } = await restricted({ readOnly: false }, {}, ["get_quote", ["submit_order", "write"]]);
  const listed = (await rpc(grant.token, "tools/list")).body.result.tools as Array<{ name: string; description: string }>;
  expect(listed.map((tool) => tool.name).sort()).toEqual(["quotes__get_quote", "quotes__submit_order"]);
  expect(listed.find((tool) => tool.name === "quotes__submit_order")!.description).toContain("发起人在群里确认");
  const done = await submit(rpc, grant.token);
  expect(done.body.result.isError).toBeUndefined();
  expect(asked).toEqual([expect.objectContaining({ runRef: "run-r", tool: "submit_order" })]);
  expect(toolCalls()).toHaveLength(1);
  expect(audit.at(-1)).toMatchObject({ tier: "write", outcome: "ok", installationId: "inst-1" });
  // Read calls still never ask.
  await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(asked).toHaveLength(1);
});

test("a rejected or expired write confirmation never reaches upstream", async () => {
  for (const answer of ["rejected", "expired"] as const) {
    const { grant, rpc, asked, toolCalls, audit } = await restricted({ readOnly: false }, {}, [["submit_order", "write"]], answer);
    const called = await submit(rpc, grant.token);
    expect(called.body.result.isError).toBe(true);
    expect(asked).toHaveLength(1);
    expect(toolCalls()).toEqual([]);
    expect(audit.at(-1)).toMatchObject({ tier: "write", outcome: answer });
  }
});

test("maxWriteCalls is checked before the confirmation port and the upstream", async () => {
  const { grant, rpc, asked, toolCalls, audit } = await restricted({ readOnly: false }, { maxWriteCalls: 1 }, [["submit_order", "write"]]);
  expect((await submit(rpc, grant.token)).body.result.isError).toBeUndefined();
  const over = await submit(rpc, grant.token);
  expect(over.body.result.isError).toBe(true);
  expect(asked).toHaveLength(1);
  expect(toolCalls()).toHaveLength(1);
  expect(audit.at(-1)).toMatchObject({ tier: "write", outcome: "budget_exceeded" });
});

test("write tools count toward maxCalls once approved", async () => {
  const { grant, rpc, toolCalls } = await restricted({ readOnly: false }, { maxCalls: 1 }, ["get_quote", ["submit_order", "write"]]);
  expect((await submit(rpc, grant.token)).body.result.isError).toBeUndefined();
  const over = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(over.body.result.content[0].text).toBe("tool call budget exhausted for this run");
  expect(toolCalls()).toHaveLength(1);
});

test("a write entry on a read-only server is invisible and refused; a read entry that became write-tier is too", async () => {
  const ro = await restricted({ readOnly: true }, {}, [["submit_order", "write"]]);
  expect(await listedNames(ro.rpc, ro.grant.token)).toEqual([]);
  expect((await submit(ro.rpc, ro.grant.token)).body.result.content[0].text).toBe("tool is write-tier; server mounted read-only");
  expect(ro.asked).toEqual([]);
  expect(ro.toolCalls()).toEqual([]);
  expect(ro.audit.at(-1)).toMatchObject({ outcome: "refused_read_only" });
  // submit_order was shared as a read, but is write-tier now (even on a writable server): never asks, never calls.
  const stale = await restricted({ readOnly: false }, {}, ["get_quote", "submit_order"]);
  expect(await listedNames(stale.rpc, stale.grant.token)).toEqual(["quotes__get_quote"]);
  const called = await submit(stale.rpc, stale.grant.token);
  // R6-2: a shared tool above the confirmed level is refused as refused_level, with the words that send the member to their own identity.
  expect(called.body.result).toEqual({ isError: true, content: [{ type: "text", text: "这个操作（quotes/submit_order）需要用你本人的身份执行：共享人只授权了只读。请在管理台「个人资源 → MCP」连接你自己的 quotes，或让群管理员向共享人申请写权限。" }] });
  expect(stale.asked).toEqual([]);
  expect(stale.toolCalls()).toEqual([]);
  expect(stale.audit.at(-1)).toMatchObject({ tier: "write", outcome: "refused_level" });
  // A write entry for a tool that is read-tier is not callable as a write.
  const wrong = await restricted({ readOnly: false }, {}, [["get_quote", "write"]]);
  expect(await listedNames(wrong.rpc, wrong.grant.token)).toEqual([]);
});

test("guard flipping to false drops the server from the list and revokes calls; a throwing guard counts as false", async () => {
  let live = true;
  const { grant, rpc, toolCalls, audit } = await restricted({}, { guard: (_server, tool) => live || tool === "never" });
  expect(await listedNames(rpc, grant.token)).toEqual(["quotes__get_quote"]);
  expect((await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} })).body.result.isError).toBeUndefined();
  live = false;
  expect(await listedNames(rpc, grant.token)).toEqual([]);
  const revoked = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(revoked.body.result).toEqual({ isError: true, content: [{ type: "text", text: "shared access revoked" }] });
  expect(toolCalls()).toHaveLength(1);
  expect(audit.at(-1)).toMatchObject({ outcome: "revoked", installationId: "inst-1" });
  const throwing = await restricted({}, { guard: () => { throw new Error("boom"); } });
  expect(await listedNames(throwing.rpc, throwing.grant.token)).toEqual([]);
  expect((await throwing.rpc(throwing.grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} })).body.result.content[0].text).toBe("shared access revoked");
});

test("maxCalls: the call after the budget is refused without reaching upstream; refused calls do not consume it", async () => {
  const { grant, rpc, toolCalls, audit } = await restricted({}, { maxCalls: 2 });
  await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: {} });
  await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  const over = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(over.body.result).toEqual({ isError: true, content: [{ type: "text", text: "tool call budget exhausted for this run" }] });
  expect(toolCalls()).toHaveLength(2);
  expect(audit.at(-1)).toMatchObject({ outcome: "budget_exceeded" });
});

test("maxResultChars truncates text content and marks it", async () => {
  const { grant, rpc } = await restricted({}, { maxResultChars: 5 });
  const called = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(called.body.result.content[0].text).toBe("quote…（结果已截断）");
  const roomy = await restricted({}, { maxResultChars: 1000 });
  expect((await roomy.rpc(roomy.grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } })).body.result.content[0].text).toBe("quote AAPL 123.45");
});

test("restricted audit lines carry installationId and senderId; unrestricted lines do not", async () => {
  const { grant, rpc, audit } = await restricted();
  await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(audit.at(-1)).toEqual({ kind: "mcp_tool_call", runRef: "run-r", serverId: "quotes", tool: "get_quote", tier: "read", level: "read", outcome: "ok", installationId: "inst-1", senderId: "sender-1" });
  const plain = await setup();
  await plain.rpc(plain.grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(Object.keys(plain.audit[0]!)).not.toContain("installationId");
});

// ---- risk levels ----
const LEVEL_TOOLS = {
  extraTools: [
    { name: "wipe_all", annotations: { destructiveHint: true } },
    { name: "send_mail", annotations: { openWorldHint: true } },
    { name: "rename_note", annotations: { readOnlyHint: false } },
    { name: "peek_open", annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: true } },
  ],
};

test("levels come from annotations: read, high(destructive), high(external_send), undeclared write", async () => {
  const { grant, rpc, asked, audit } = await setup({ readOnly: false }, "approved", false, LEVEL_TOOLS);
  const names = (await rpc(grant.token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(names).toContain("quotes__wipe_all");
  const described = (await rpc(grant.token, "tools/list")).body.result.tools.find((tool: { name: string }) => tool.name === "quotes__wipe_all");
  expect(described.description).toContain("高风险：破坏性");
  await rpc(grant.token, "tools/call", { name: "quotes__peek_open", arguments: {} });
  expect(asked).toEqual([]); // readOnlyHint wins over the other hints
  expect(audit.at(-1)).toMatchObject({ tier: "read", level: "read", outcome: "ok" });
  await rpc(grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  await rpc(grant.token, "tools/call", { name: "quotes__send_mail", arguments: {} });
  await rpc(grant.token, "tools/call", { name: "quotes__rename_note", arguments: {} });
  await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: {} });
  expect(asked.map((item) => [item.tool, item.level, item.reason])).toEqual([
    ["wipe_all", "high", "destructive"], ["send_mail", "high", "external_send"], ["rename_note", "write", undefined], ["submit_order", "write", undefined],
  ]);
  expect(audit.filter((line) => line.outcome === "ok").map((line) => [line.tool, line.tier, line.level])).toEqual([
    ["peek_open", "read", "read"], ["wipe_all", "write", "high"], ["send_mail", "write", "high"], ["rename_note", "write", "write"], ["submit_order", "write", "write"],
  ]);
});

test("a high-risk tool is hidden on a read-only mount and never reaches upstream when rejected", async () => {
  const ro = await setup({}, "approved", false, LEVEL_TOOLS);
  expect((await ro.rpc(ro.grant.token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain("quotes__wipe_all");
  const refused = await ro.rpc(ro.grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  expect(refused.body.result.isError).toBe(true);
  expect(ro.asked).toEqual([]);
  const rejected = await setup({ readOnly: false }, "rejected", false, LEVEL_TOOLS);
  const declined = await rejected.rpc(rejected.grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  expect(declined.body.result.content[0].text).toBe("user declined");
  expect(rejected.upstream.calls.some((call) => call.tool === "wipe_all")).toBe(false);
  expect(rejected.audit.at(-1)).toMatchObject({ level: "high", outcome: "rejected" });
});

test("tools.levels overrides the annotation default; legacy confirm forces at least write", async () => {
  const lowered = await setup({ readOnly: false, tools: { levels: { wipe_all: "write", get_quote: "high", rename_note: "read" } } }, "approved", false, LEVEL_TOOLS);
  await lowered.rpc(lowered.grant.token, "tools/call", { name: "quotes__rename_note", arguments: {} });
  expect(lowered.asked).toEqual([]);
  expect(lowered.audit.at(-1)).toMatchObject({ level: "read", tier: "read" });
  await lowered.rpc(lowered.grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  expect(lowered.asked.at(-1)).toMatchObject({ tool: "wipe_all", level: "write" });
  await lowered.rpc(lowered.grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(lowered.asked.at(-1)).toMatchObject({ tool: "get_quote", level: "high" });
  const legacy = await setup({ readOnly: false, tools: { confirm: ["get_*"] } }, "approved", false);
  await legacy.rpc(legacy.grant.token, "tools/call", { name: "quotes__get_quote", arguments: {} });
  expect(legacy.asked.at(-1)).toMatchObject({ tool: "get_quote", level: "write" });
});

test("restricted high entry: needs a writable server, asks with level high, and is capped by maxHighCalls", async () => {
  const env = await restricted({ readOnly: false }, { maxWriteCalls: 4, maxHighCalls: 2 }, [["wipe_all", "high"], ["submit_order", "write"]], "approved", LEVEL_TOOLS);
  expect(await listedNames(env.rpc, env.grant.token)).toEqual(["quotes__submit_order", "quotes__wipe_all"]);
  const wipe = () => env.rpc(env.grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  expect((await wipe()).body.result.isError).toBeUndefined();
  expect((await wipe()).body.result.isError).toBeUndefined();
  const over = await wipe();
  expect(over.body.result.content[0].text).toBe("high-risk call budget exhausted for this run");
  expect(env.audit.at(-1)).toMatchObject({ level: "high", outcome: "budget_exceeded" });
  expect(env.asked.filter((item) => item.level === "high")).toHaveLength(2);
  // A write call still fits under maxWriteCalls (2 used by the high calls).
  expect((await env.rpc(env.grant.token, "tools/call", { name: "quotes__submit_order", arguments: {} })).body.result.isError).toBeUndefined();
  // A high entry on a read-only server is invisible.
  const ro = await restricted({ readOnly: true }, {}, [["wipe_all", "high"]], "approved", LEVEL_TOOLS);
  expect(await listedNames(ro.rpc, ro.grant.token)).toEqual([]);
});

test("a write entry whose upstream became high risk is invisible and refused with refused_level; a high entry accepts a write-level upstream", async () => {
  const env = await restricted({ readOnly: false }, {}, [["wipe_all", "write"], ["submit_order", "high"]], "approved", LEVEL_TOOLS);
  expect(await listedNames(env.rpc, env.grant.token)).toEqual(["quotes__submit_order"]);
  const called = await env.rpc(env.grant.token, "tools/call", { name: "quotes__wipe_all", arguments: {} });
  expect(called.body.result.isError).toBe(true);
  expect(called.body.result.content[0].text).toContain("需要用你本人的身份执行");
  expect(called.body.result.content[0].text).toContain("没有授权高风险级别");
  expect(env.audit.at(-1)).toMatchObject({ level: "high", outcome: "refused_level" });
  expect(env.asked).toEqual([]);
  expect(env.toolCalls().some((call) => call.tool === "wipe_all")).toBe(false);
  // An override that lowers the upstream high tool to write makes the old write share valid again.
  const lowered = await restricted({ readOnly: false, tools: { levels: { wipe_all: "write" } } }, {}, [["wipe_all", "write"]], "approved", LEVEL_TOOLS);
  expect(await listedNames(lowered.rpc, lowered.grant.token)).toEqual(["quotes__wipe_all"]);
});

test("audit lines carry principal and requester of the grant, and the grant exports its call counters", async () => {
  const { mount, rpc, audit } = await setup({ readOnly: false });
  const grant = mount.issueGrant({ runRef: "run-2", correlationId: "corr-2", principalAccountId: "acct-source", requesterSubjectId: "staff-9", serverIds: ["quotes"] });
  await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL" } });
  await rpc(grant.token, "tools/call", { name: "quotes__nope", arguments: {} });
  expect(audit.map((line) => line.outcome)).toEqual(["ok", "ok", "unknown_tool"]);
  for (const line of audit) expect(line).toMatchObject({ runRef: "run-2", correlationId: "corr-2", principalAccountId: "acct-source", requesterSubjectId: "staff-9" });
  expect(mount.grantBudget(grant.grantId)).toEqual({ write_calls: 1, high_calls: 0, total_calls: 2 });
  await mount.revokeGrant(grant.grantId);
  expect(mount.grantBudget(grant.grantId)).toBeNull();
});

// ---- R6-2: one grant, two identities ----
test("a layered grant serves the member's own servers and the group's shared ones under their own scope, restriction, budget and confirmation", async () => {
  const upstream = startMockMcpServer();
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-layers-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("own", { kind: "bearer", accessToken: upstream.accessToken });
  store.putMcpCredential("shared", { kind: "bearer", accessToken: upstream.accessToken });
  const configs = new Map<string, McpServerConfig>([
    ["member:own", config(upstream, { serverId: "own", readOnly: false })],
    ["source:shared", config(upstream, { serverId: "shared", readOnly: false })],
    ["source:own", config(upstream, { serverId: "own", readOnly: false })],
  ]);
  const audit: McpAuditLine[] = [];
  const baseAsked: string[] = [];
  const layerAsked: string[] = [];
  const mount = await startMcpMountServer({
    resolveServer: (id, scope) => configs.get(`${scope}:${id}`) ?? null,
    createClient: (c) => createMcpClient(store, c),
    confirmation: { request: async (input) => { baseAsked.push(`${input.serverId}/${input.tool}`); return "approved"; } },
    audit: (line) => void audit.push(line),
  });
  cleanup.push(() => mount.close());
  const routes: Array<Record<string, unknown>> = [];
  const grant = mount.issueGrant({
    runRef: "run-l", correlationId: "corr-1", scope: "member", principalAccountId: "member-acct", requesterSubjectId: "staff-1", serverIds: ["own"], identity: "self",
    onRoute: (line) => void routes.push({ ...line }),
    layers: [{
      // "own" is also shared: the member's own copy wins, the shared one is not served.
      serverIds: ["shared", "own"], scope: "source", principalAccountId: "source-acct",
      restrict: { tools: new Map([["shared", new Map<string, "read" | "write" | "high">([["get_quote", "read"], ["submit_order", "write"]])], ["own", new Map<string, "read" | "write" | "high">([["get_quote", "read"]])]]), maxWriteCalls: 1, maxCalls: 2, context: { installationId: "inst-1", senderId: "staff-1" } },
      confirmation: { request: async (input) => { layerAsked.push(`${input.serverId}/${input.tool}`); return "approved"; } },
    }],
  });
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await fetch(mount.url, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await response.json() as { result: any }).result;
  };
  const call = async (name: string) => (await rpc("tools/call", { name, arguments: { symbol: "AAPL" } }));
  const names = ((await rpc("tools/list")).tools as Array<{ name: string; description: string }>).map((tool) => tool.name).sort();
  // own: everything its writable server offers; shared: only what the share lists (get_quote read, submit_order write)
  expect(names).toEqual(["own__broken", "own__get_quote", "own__submit_order", "shared__get_quote", "shared__submit_order"]);
  // The member's own write waits on the base confirmation; the shared write on the layer's, each under its own identity.
  expect((await call("own__submit_order")).isError).toBeUndefined();
  expect((await call("shared__submit_order")).isError).toBeUndefined();
  expect(baseAsked).toEqual(["own/submit_order"]);
  expect(layerAsked).toEqual(["shared/submit_order"]);
  // The layer's budget is its own: one write allowed, the second is refused; the member's own calls are not counted against it.
  expect((await call("shared__submit_order")).content[0].text).toBe("write call budget exhausted for this run");
  expect((await call("own__submit_order")).isError).toBeUndefined();
  expect((await call("shared__get_quote")).content[0].text).toBe("quote AAPL 123.45");
  expect((await call("shared__get_quote")).content[0].text).toBe("tool call budget exhausted for this run");
  expect(mount.grantBudget(grant.grantId)).toEqual({ write_calls: 3, high_calls: 0, total_calls: 4 });
  // Audit lines carry the layer's principal and the one requester; routing facts say which identity served each call.
  expect(audit.filter((line) => line.serverId === "shared").every((line) => line.principalAccountId === "source-acct" && line.requesterSubjectId === "staff-1" && line.installationId === "inst-1")).toBe(true);
  expect(audit.filter((line) => line.serverId === "own").every((line) => line.principalAccountId === "member-acct" && line.requesterSubjectId === "staff-1" && line.installationId === undefined)).toBe(true);
  expect(routes.map((line) => [line.server, line.tool, line.identity, line.reason, line.outcome])).toEqual([
    ["own", "submit_order", "self", "self_own_server", "ok"],
    ["shared", "submit_order", "shared", "shared_confirmed", "ok"],
    ["shared", "submit_order", "shared", "budget", "budget_exceeded"],
    ["own", "submit_order", "self", "self_own_server", "ok"],
    ["shared", "get_quote", "shared", "read_default", "ok"],
    ["shared", "get_quote", "shared", "budget", "budget_exceeded"],
  ]);
  expect(routes.every((line) => line.requesterSubjectId === "staff-1")).toBe(true);
  expect(routes.filter((line) => line.identity === "shared").every((line) => line.principalAccountId === "source-acct")).toBe(true);
});

test("R13 read ceiling: a read-only Agent's writable server lists only read tools and refuses anything above read as refused_level", async () => {
  const upstream = startMockMcpServer();
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-ceiling-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  const configs = new Map<string, McpServerConfig>([["quotes", config(upstream, { readOnly: false })]]);
  const audit: McpAuditLine[] = [];
  const asked: string[] = [];
  const mount = await startMcpMountServer({
    resolveServer: (id) => configs.get(id) ?? null,
    createClient: (c) => createMcpClient(store, c),
    confirmation: { request: async (input) => { asked.push(input.tool); return "approved"; } },
    audit: (line) => void audit.push(line),
  });
  cleanup.push(() => mount.close());
  const rpc = async (token: string, method: string, params: unknown = {}) => {
    const response = await fetch(mount.url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await response.json()) as any;
  };
  // Without the ceiling the writable server offers submit_order.
  const open = mount.issueGrant({ runRef: "open", serverIds: ["quotes"] });
  expect((await rpc(open.token, "tools/list")).result.tools.map((tool: { name: string }) => tool.name)).toContain("quotes__submit_order");
  const grant = mount.issueGrant({ runRef: "ro", serverIds: ["quotes"], readCeiling: true });
  const names = (await rpc(grant.token, "tools/list")).result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(names).toEqual(["quotes__broken", "quotes__get_quote"]);
  const read = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(read.result.content[0].text).toBe("quote AAPL 123.45");
  const write = await rpc(grant.token, "tools/call", { name: "quotes__submit_order", arguments: { symbol: "AAPL" } });
  expect(write.result.isError).toBe(true);
  expect(write.result.content[0].text).toBe("只读 Agent 不能执行写操作");
  expect(asked).toEqual([]);
  expect(audit.filter(line => line.runRef === "ro" && line.tool === "submit_order").map(line => line.outcome)).toEqual(["refused_level"]);
});

test("a delegated share's read ceiling refuses write, high-risk and unclassified tools when they are called, not only in the list", async () => {
  const upstream = startMockMcpServer({ extraTools: [
    { name: "drop_everything", annotations: { readOnlyHint: false, destructiveHint: true } },
    { name: "mystery" },
    { name: "read_declared", annotations: { readOnlyHint: true } },
  ] });
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-share-ceiling-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  const configs = new Map<string, McpServerConfig>([["quotes", config(upstream, { readOnly: false })]]);
  const audit: McpAuditLine[] = [];
  const asked: string[] = [];
  const mount = await startMcpMountServer({
    resolveServer: (id) => configs.get(id) ?? null,
    createClient: (c) => createMcpClient(store, c),
    confirmation: { request: async (input) => { asked.push(input.tool); return "approved"; } },
    audit: (line) => void audit.push(line),
  });
  cleanup.push(() => mount.close());
  const rpc = async (token: string, method: string, params: unknown = {}) => {
    const response = await fetch(mount.url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await response.json()) as any;
  };
  let live = true;
  const grant = mount.issueGrant({ runRef: "shared-read", serverIds: ["quotes"], readCeiling: true, guard: () => live });
  const names = (await rpc(grant.token, "tools/list")).result.tools.map((tool: { name: string }) => tool.name).sort();
  expect(names).toEqual(["quotes__broken", "quotes__get_quote", "quotes__read_declared"]);
  // Calling an unlisted tool directly must be refused by the host, never forwarded upstream.
  for (const tool of ["submit_order", "drop_everything", "mystery"]) {
    const refused = await rpc(grant.token, "tools/call", { name: `quotes__${tool}`, arguments: {} });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toBe("只读 Agent 不能执行写操作");
  }
  expect(upstream.rpcCalls("tools/call").map((call) => call.tool)).toEqual([]);
  expect(asked).toEqual([]);
  expect(audit.filter((line) => line.runRef === "shared-read" && line.outcome === "refused_level").map((line) => line.tool).sort()).toEqual(["drop_everything", "mystery", "submit_order"]);
  expect((await rpc(grant.token, "tools/call", { name: "quotes__read_declared", arguments: {} })).result.content[0].text).toBe("done read_declared");
  // The share it was admitted under no longer holds: the next call is refused at once.
  live = false;
  expect((await rpc(grant.token, "tools/list")).result.tools).toEqual([]);
  const revoked = await rpc(grant.token, "tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(revoked.result.isError).toBe(true);
  expect(revoked.result.content[0].text).toBe("shared access revoked");
  expect(upstream.rpcCalls("tools/call").map((call) => call.tool)).toEqual(["read_declared"]);
});

test("upstream HTTP 5xx errors preserve the HTTP status code instead of collapsing to generic unreachable", async () => {
  const upstream = startMockMcpServer();
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-502-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  let failNext = false;
  const cfg = config(upstream, { readOnly: false });
  const mount = await startMcpMountServer({
    resolveServer: (id) => (id === "quotes" ? cfg : null),
    createClient: (c) => createMcpClient(store, c, {
      fetchImpl: async (url, init) => {
        if (failNext) return new Response("gateway 502", { status: 502 });
        return fetch(url, init);
      },
    }),
    confirmation: { request: async () => "approved" },
  });
  cleanup.push(() => mount.close());
  const grant = mount.issueGrant({ runRef: "r-502", serverIds: ["quotes"] });
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await fetch(mount.url, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await response.json()) as any;
  };
  expect((await rpc("tools/list")).result.tools.length).toBeGreaterThan(0);
  failNext = true;
  const failed = await rpc("tools/call", { name: "quotes__get_quote", arguments: { symbol: "AAPL" } });
  expect(failed.result.isError).toBe(true);
  expect(failed.result.content[0].text).toBe("upstream server error (HTTP 502)");
});
