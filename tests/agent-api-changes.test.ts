// V2 of conversational management over the Agent API: Changes (host-held frozen configuration writes) over the real server
// fixture: applied / pending / approved / rejected / expired / stale, the digest, preset and ownership refusals, the catalog
// scope, and undo of an Agent definition change.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { AGENT_API_VERSION } from "../src/agents/api/contract.ts";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";
import { PARK_TTL_MS } from "../src/accounts/personal-tools/park-store.ts";

setDefaultTimeout(90_000);
afterEach(() => { setSystemTime(); return runFixtureCleanups(); });

type Setup = Awaited<ReturnType<typeof setup>>;
const ref = (f: Setup) => `${f.agent.ownerAccountId}/${f.agent.agentId}`;
const revisionOf = async (f: Setup): Promise<number> => (await f.call(f.token, "get_agent", { ref: ref(f) })).payload.revision;
const change = (f: Setup, tool: string, args: Record<string, unknown>, token = f.token) => f.api(token, "POST", "/changes", { tool, args });
const update = async (f: Setup, patch: Record<string, unknown>) => change(f, "update_agent", { ref: ref(f), expectedRevision: await revisionOf(f), ...patch });
const decide = (f: Setup, id: string, digest: string, decision: unknown = "approve", token = f.token) => f.api(token, "POST", `/changes/${id}`, { decision, digest });
const mcp = (serverId: string, extra: Record<string, unknown> = {}) => ({ serverId, label: serverId, url: "https://example.com/mcp", readOnly: false, ...extra });

test("meta advertises Changes and host approvals", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.api.agent).toEqual(AGENT_API_VERSION);
  expect(meta.body.capabilities).toMatchObject({ changes: true, hostApprovals: true });
});

test("a shared procedure is reviewable through the Agent API and takes effect in the owner's next chat turn", async () => {
  const f = await setup();
  const instructions = `${"Owner-approved procedure. ".repeat(18)}SHARED-PROCEDURE-END`;
  const submitted = await change(f, "set_shared_instructions", { instructions, expectedRevision: 1 });
  expect(submitted.status).toBe(201);
  const proposal = submitted.body.change;
  expect(proposal).toMatchObject({ tool: "set_shared_instructions", tier: "confirm", state: "pending", items: [
    { key: "scope", after: expect.stringContaining("仅限本人私有会话") }, { key: "sharedInstructions", text: instructions },
  ] });
  expect((await f.api(f.token, "GET", "/changes?state=pending")).body.changes).toEqual([proposal]);
  expect((await decide(f, proposal.changeId, "0".repeat(64))).body.code).toBe("confirmation_mismatch");
  const before = await f.run("Check context before approval", { conversation: "shared-procedure" });
  expect(before.status).toBe(201);
  expect((await f.finish(before.body.run.taskId)).status).toBe("completed");
  expect(gatewayTexts.filter(text => text.includes("Check context before approval") && text.includes(instructions))).toEqual([]);
  const bobToken = await f.mcpToken(f.bob);
  expect((await decide(f, proposal.changeId, proposal.digest, "approve", bobToken)).status).toBe(404);
  expect((await decide(f, proposal.changeId, proposal.digest)).body.change).toMatchObject({ state: "applied" });
  const after = await f.run("Check context after approval", { conversation: "shared-procedure" });
  expect(after.status).toBe(201);
  expect((await f.finish(after.body.run.taskId)).status).toBe("completed");
  expect(gatewayTexts.some(text => text.includes("Check context after approval") && text.includes(instructions))).toBe(true);
});

test("an applied app-origin change is recorded, listed, read and undone; the second undo is refused", async () => {
  const f = await setup();
  const before = await revisionOf(f);
  const instructions = `Be precise. ${"x".repeat(600)}`;
  const made = await update(f, { instructions, name: "改名助手" });
  expect(made.status).toBe(201);
  expect(made.body.result.revision).toBe(before + 1);
  const c = made.body.change;
  expect(c).toMatchObject({ origin: "app", tool: "update_agent", tier: "direct", state: "applied", undoable: true, fields: [], undoneAt: null });
  expect(c.runId).toBeUndefined();
  expect(c.digest).toMatch(/^[0-9a-f]{64}$/u);
  const item = c.items.find((entry: { label: string }) => entry.label === "指令");
  expect(item.after.length).toBeLessThan(instructions.length);
  expect(item.text).toBe(instructions); // the clip never hides what was written
  expect(c.items.find((entry: { label: string }) => entry.label === "显示名称").text).toBeUndefined();
  expect((await f.api(f.token, "GET", `/changes/${c.changeId}`)).body.change).toEqual(c);
  expect((await f.api(f.token, "GET", "/changes?state=applied")).body.changes.map((x: { changeId: string }) => x.changeId)).toContain(c.changeId);
  expect((await f.api(f.token, "GET", "/changes?state=pending")).body.changes).toEqual([]);
  const undone = await f.api(f.token, "POST", `/changes/${c.changeId}/undo`);
  expect(undone.status).toBe(200);
  expect(undone.body.change).toMatchObject({ undoable: false, state: "applied" });
  expect(undone.body.change.undoneAt).toBeGreaterThan(0);
  expect(await revisionOf(f)).toBe(before + 2);
  const again = await f.api(f.token, "POST", `/changes/${c.changeId}/undo`);
  expect([again.status, again.body.code]).toEqual([409, "revision_conflict"]);
});

test("undo is refused as stale once the Agent moved, and the change reports undoable false from then on", async () => {
  const f = await setup();
  const first = (await update(f, { name: "一号" })).body.change;
  const second = (await update(f, { name: "二号" })).body.change;
  const stale = await f.api(f.token, "POST", `/changes/${first.changeId}/undo`);
  expect([stale.status, stale.body.code]).toEqual([409, "revision_conflict"]);
  expect((await f.api(f.token, "GET", `/changes/${first.changeId}`)).body.change.undoable).toBe(false);
  expect((await f.api(f.token, "GET", `/changes/${second.changeId}`)).body.change.undoable).toBe(true);
  expect((await f.api(f.token, "POST", `/changes/${second.changeId}/undo`)).status).toBe(200);
});

test("a widening agent change is pending with no run, approved with its digest, then applied and undoable", async () => {
  const f = await setup();
  const before = await revisionOf(f);
  const made = await update(f, { thinkingEffort: "high", name: "待确认" });
  expect(made.status).toBe(201);
  expect(made.body.result).toBeUndefined();
  const c = made.body.change;
  expect(c).toMatchObject({ origin: "app", tier: "confirm", state: "pending", undoable: false, tool: "update_agent" });
  expect(c.expiresAt - c.createdAt).toBe(PARK_TTL_MS);
  expect(await revisionOf(f)).toBe(before); // nothing written yet
  expect((await f.api(f.token, "GET", "/changes?state=pending")).body.changes).toHaveLength(1);
  // The decision is never defaulted, a bad digest is a mismatch, and fields are not accepted in V2.
  expect((await f.api(f.token, "POST", `/changes/${c.changeId}`, { digest: c.digest })).body.code).toBe("invalid_request");
  expect((await decide(f, c.changeId, c.digest, "maybe")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", `/changes/${c.changeId}`, { decision: "approve", digest: c.digest, fields: [] })).body.code).toBe("invalid_request");
  const wrong = await decide(f, c.changeId, "0".repeat(64));
  expect([wrong.status, wrong.body.code]).toEqual([409, "confirmation_mismatch"]);
  expect(await revisionOf(f)).toBe(before);
  const approved = await decide(f, c.changeId, c.digest);
  expect(approved.status).toBe(200);
  expect(approved.body.change).toMatchObject({ state: "applied", undoable: true });
  expect(await revisionOf(f)).toBe(before + 1);
  // Already decided: refused, with the state in the message.
  const twice = await decide(f, c.changeId, c.digest);
  expect([twice.status, twice.body.code]).toEqual([409, "revision_conflict"]);
  expect((await f.api(f.token, "POST", `/changes/${c.changeId}/undo`)).status).toBe(200);
});

test("reject writes nothing; an expired change cannot be decided; a moved Agent makes approval stale", async () => {
  const f = await setup();
  const before = await revisionOf(f);
  const rejected = (await update(f, { thinkingEffort: "high" })).body.change;
  const out = await decide(f, rejected.changeId, rejected.digest, "reject");
  expect(out.body.change).toMatchObject({ state: "rejected", undoable: false });
  expect(await revisionOf(f)).toBe(before);

  const expiring = (await update(f, { thinkingEffort: "high", name: "过期" })).body.change;
  setSystemTime(new Date(Date.now() + PARK_TTL_MS + 1_000));
  const late = await decide(f, expiring.changeId, expiring.digest);
  expect([late.status, late.body.code]).toEqual([409, "revision_conflict"]);
  expect((await f.api(f.token, "GET", `/changes/${expiring.changeId}`)).body.change.state).toBe("expired");
  setSystemTime();

  const moving = (await update(f, { thinkingEffort: "high", name: "移动" })).body.change;
  expect((await update(f, { name: "别处改了" })).status).toBe(201);
  const stale = await decide(f, moving.changeId, moving.digest);
  expect(stale.body.change).toMatchObject({ state: "stale", undoable: false });
});

test("a control-plane proposal becomes a pending change and approving re-executes with the owner flag", async () => {
  const f = await setup();
  const made = await change(f, "add_mcp_server", mcp("srv-one"));
  expect(made.status).toBe(201);
  const c = made.body.change;
  expect(c).toMatchObject({ origin: "app", tool: "add_mcp_server", state: "pending", tier: "confirm" });
  expect(c.summary).toContain("srv-one");
  expect(JSON.stringify(c)).not.toContain("example.com"); // no URL in a Change
  expect((await f.call(f.token, "list_mcp_servers", {})).payload.servers ?? []).toHaveLength(0);
  const done = await decide(f, c.changeId, c.digest);
  expect(done.body.change).toMatchObject({ state: "applied", undoable: false });
  expect(JSON.stringify((await f.call(f.token, "list_mcp_servers", {})).payload)).toContain("srv-one");
  // A change by a tool other than update_agent has no inverse in V2: undo is refused, not attempted.
  const undo = await f.api(f.token, "POST", `/changes/${c.changeId}/undo`);
  expect([undo.status, undo.body.code]).toEqual([400, "invalid_request"]);
  // A second proposal for the same id is frozen while the id is free; approved after the first exists, the tool answers a conflict: stale.
  const dup = await change(f, "add_mcp_server", mcp("srv-one", { label: "other" }));
  expect(dup.status).toBe(201);
  const late = await decide(f, dup.body.change.changeId, dup.body.change.digest);
  expect(late.body.change.state).toBe("stale");
});

test("the MCP catalog projects trusted; enabling it waits for the owner, disabling is direct", async () => {
  const f = await setup();
  const added = (await change(f, "add_mcp_server", mcp("srv-trust"))).body.change;
  expect((await decide(f, added.changeId, added.digest)).body.change.state).toBe("applied");
  const listed = (await f.api(f.token, "GET", "/mcp-servers")).body.servers.find((s: { serverId: string }) => s.serverId === "srv-trust");
  expect(listed).toMatchObject({ serverId: "srv-trust", readOnly: false, trusted: false });
  const enabling = await change(f, "update_mcp_server", { serverId: "srv-trust", trusted: true });
  expect(enabling.status).toBe(201);
  const c = enabling.body.change;
  expect(c).toMatchObject({ tool: "update_mcp_server", tier: "confirm", state: "pending" });
  expect(JSON.stringify(c.items)).toContain("免审批");
  expect((await f.api(f.token, "GET", "/mcp-servers")).body.servers.find((s: { serverId: string }) => s.serverId === "srv-trust").trusted).toBe(false);
  expect((await decide(f, c.changeId, c.digest)).body.change).toMatchObject({ state: "applied" });
  expect((await f.api(f.token, "GET", "/mcp-servers")).body.servers.find((s: { serverId: string }) => s.serverId === "srv-trust").trusted).toBe(true);
  const disabling = await change(f, "update_mcp_server", { serverId: "srv-trust", trusted: false });
  expect(disabling.body.change).toMatchObject({ tier: "direct", state: "applied" });
  expect((await f.api(f.token, "GET", "/mcp-servers")).body.servers.find((s: { serverId: string }) => s.serverId === "srv-trust").trusted).toBe(false);
});

test("presets, ownership and the catalog scope: usage key, other account, MCP-only and read tools, operator tools", async () => {
  const f = await setup();
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  const pending = (await update(f, { thinkingEffort: "high" })).body.change;
  for (const [method, path, body] of [["POST", "/changes", { tool: "update_agent", args: {} }], ["GET", "/changes", undefined], ["GET", `/changes/${pending.changeId}`, undefined],
    ["POST", `/changes/${pending.changeId}`, { decision: "approve", digest: pending.digest }], ["POST", `/changes/${pending.changeId}/undo`, undefined]] as const) {
    const refused = await f.api(usage.token, method, path, body);
    expect([path, refused.status, refused.body.code]).toEqual([path, 403, "scope_required"]);
  }
  expect((await f.api(f.token, "GET", "/changes?state=pending")).body.changes).toHaveLength(1); // untouched
  // Another account's management key sees none of it.
  const bobToken = await f.mcpToken(f.bob);
  for (const [method, path, body] of [["GET", `/changes/${pending.changeId}`, undefined], ["POST", `/changes/${pending.changeId}`, { decision: "approve", digest: pending.digest }], ["POST", `/changes/${pending.changeId}/undo`, undefined]] as const) {
    const hidden = await f.api(bobToken, method, path, body);
    expect([path, hidden.status, hidden.body.code]).toEqual([path, 404, "not_found"]);
  }
  expect((await f.api(bobToken, "GET", "/changes")).body.changes).toEqual([]);
  // MCP-only task tools, read tools and unknown tools are not changes.
  for (const tool of ["submit_task", "approve_task", "reply_task", "cancel_task", "get_task", "server_info", "list_agents", "list_models", "nope"]) {
    const refused = await change(f, tool, {});
    expect([tool, refused.status, refused.body.code]).toEqual([tool, 400, "invalid_request"]);
  }
  // Platform tools need an operator account (alice is none).
  const operator = await change(f, "set_user_enabled", { userId: f.alice.user.userId, enabled: true });
  expect([operator.status, operator.body.code]).toEqual([403, "scope_required"]);
  // Bad request shapes.
  expect((await f.api(f.token, "POST", "/changes", { tool: "update_agent", args: "x" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/changes", { tool: "update_agent", extra: 1 })).body.code).toBe("invalid_request");
  expect((await update(f, { dryRun: true })).body.code).toBe("invalid_request");
  expect((await update(f, { kind: "qca" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/changes?state=bogus")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/changes?limit=0")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "PUT", "/changes")).status).toBe(405);
  expect((await f.api(f.token, "GET", "/changes/nope")).body.code).toBe("not_found");
});
