// The collaboration routes of the real Workbench HTTP root: peer cards in the session and on request, and the activity routes' request
// rules. The account worker is a stub that lists each account's own Agent and the process owning the collaboration store is a fake gateway.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { AccountHttpError } from "../src/accounts/http.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const SECRET = "INSTRUCTIONS-SECRET-9f3a";
const profile = (extra: Record<string, unknown> = {}) => ({ portrait: "engineering" as const, specialty: "数据库", tagline: "查询优化", intro: "擅长慢查询诊断", example: "帮我看下这条 SQL",
  strengths: ["SQL 调优", "索引设计"], whenToCall: "查询变慢", notFor: "前端样式", ...extra });

async function boot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wb-card-route-"))), paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb), accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user;
  const owner = await register("owner"), member = await register("member"), other = await register("other"), outsider = await register("outsider");
  const tenants: Record<string, Registry> = {};
  const agentOf = (user: { userId: string }, displayName: string, extra: Record<string, unknown> = {}) => {
    const layout = prepareAccountTenant(paths, user.userId);
    const tenant = tenants[user.userId] ??= Registry.open(layout.paths.registryDb);
    return tenant.createAgent({ displayName, instructions: SECRET, modelId: "fixture.model", ...extra } as never);
  };
  const sql = agentOf(owner, "SQL 专家", { serviceProfile: profile({ cardFacts: "profile" }), mcpServers: ["docs-mcp"] });
  const hidden = agentOf(owner, "未共享", { serviceProfile: profile() });
  const mine = agentOf(member, "我的助手", { serviceProfile: profile({ specialty: "写作" }), mcpServers: ["notes-mcp"] });
  const bare = agentOf(member, "无名片");
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [owner.userId, member.userId, other.userId]);
  accounts.setWorkbenchAgentShare(owner.userId, sql.agentId, [group.groupId], []);
  const credentials = CredentialStore.open(paths.credentialsFile), workspaces = new WorkspaceManager(paths.workspacesDir);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const own: Record<string, Array<{ agentId: string; displayName: string }>> = {
    [owner.userId]: [sql, hidden].map(a => ({ agentId: a.agentId, displayName: a.displayName })),
    [member.userId]: [mine, bare].map(a => ({ agentId: a.agentId, displayName: a.displayName })),
  };
  const leaf = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const userId = (request.headers.get("authorization") ?? "").replace("Bearer leaf-", "");
    return Response.json({ connectionId: "leaf", agents: (own[userId] ?? []).map(a => ({ ...a, conversationId: `agent:${a.agentId}`, installationId: null, taskMode: "private_task", installationRevision: 1, lastMessage: null, workspace: {} })), teams: [] });
  } });
  const workers = { ensure: async (userId: string) => ({ origin: `http://127.0.0.1:${leaf.port}`, token: `leaf-${userId}` }), reconcile: async () => {}, close: async () => {} };
  const adapter = new WorkbenchAdapter({ paths, registry, credentials, workspaces, accountWorkers: workers, chatWorkers: workers,
    listen: { hostname: "127.0.0.1", port: 0 }, acceptInbound: async () => { throw new Error("unused"); } });
  await adapter.connect(connection);
  const origin = new URL(adapter.openUrl()!).origin, token = decodeURIComponent(adapter.openUrl()!.split("#token=")[1]!);
  const login = async (username: string, userId: string) => {
    const response = await fetch(`${origin}/api/auth/v1/login`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ username, password: "Password-123456" }) });
    return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, "x-voxloom-account-id": userId };
  };
  const as = { owner: await login("owner", owner.userId), member: await login("member", member.userId), other: await login("other", other.userId), outsider: await login("outsider", outsider.userId) };
  const call = (path: string, headers: Record<string, string>, body?: unknown, method?: string) => fetch(`${origin}/api/workbench/v1${path}`, { method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...headers, origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const card = async (ref: string, headers: Record<string, string>) => { const r = await call(`/agents/${encodeURIComponent(ref)}/card`, headers); const copy = r.clone(); return { status: r.status, body: await r.json() as any, text: JSON.stringify(await copy.json().catch(() => null)) }; };
  return { registry, accounts, owner, member, other, outsider, group, sql, hidden, mine, bare, as, call, card, origin, token, adapter, close: async () => {
    await adapter.disconnect(connection.connectionId); leaf.stop(true); workspaces.close(); for (const t of Object.values(tenants)) t.close(); registry.close(); removeBuiltinFixture(root);
  } };
}

test("the session carries compact cards for own, shared and room Agents, and never the instructions", async () => {
  const f = await boot();
  try {
    const session = await (await f.call("/session", f.as.member)).json() as { agents: any[] };
    const byName = (name: string) => session.agents.find(a => a.displayName === name)!;
    expect(byName("我的助手").card).toEqual({ specialty: "写作", tagline: "查询优化", strengths: ["SQL 调优", "索引设计"], whenToCall: "查询变慢", notFor: "前端样式" });
    expect(byName("无名片").card).toBeUndefined();
    expect(byName("SQL 专家")).toMatchObject({ shared: true, card: { specialty: "数据库", strengths: ["SQL 调优", "索引设计"] } });
    expect(Object.keys(byName("SQL 专家").card).sort()).toEqual(["notFor", "specialty", "strengths", "tagline", "whenToCall"]);
    const created = await f.call("/rooms", f.as.member, { title: "发布讨论", groupId: f.group.groupId, memberIds: [f.other.userId], agentRefs: [{ ownerAccountId: f.owner.userId, agentId: f.sql.agentId }] });
    expect(created.status).toBe(201);
    const again = await (await f.call("/session", f.as.member)).json() as { agents: any[] };
    const room = again.agents.find(a => a.isRoom)!;
    expect(room.defaultAgentRef).toBeNull();
    expect(room.cards[`${f.owner.userId}:${encodeURIComponent(f.sql.agentId)}`]).toMatchObject({ specialty: "数据库" });
    const options = await (await f.call("/rooms/options", f.as.member)).json() as { groups: Array<{ agents: any[] }> };
    expect(options.groups[0]!.agents.find(a => a.name === "SQL 专家").card.specialty).toBe("数据库");
    expect(JSON.stringify([session, again, options])).not.toContain(SECRET);
  } finally { await f.close(); }
});

test("a card is readable only for Agents the caller's session lists; everything else is the same 404 as an unknown Agent", async () => {
  const f = await boot();
  try {
    const sharedRef = `shared:${f.owner.userId}:${encodeURIComponent(f.sql.agentId)}`;
    const own = await f.card(f.mine.agentId, f.as.member);
    expect(own.status).toBe(200);
    expect(own.body.card).toMatchObject({ name: "我的助手", isOwner: true, profileFilled: true, tools: ["notes-mcp"], strengths: ["SQL 调优", "索引设计"], examples: ["帮我看下这条 SQL"] });
    expect(await f.card(f.bare.agentId, f.as.member)).toMatchObject({ status: 200, body: { card: { profileFilled: false, isOwner: true } } });
    // Shared to the viewer's Group: the owner's cardFacts "profile" hides the derived facts from other accounts, not from the owner.
    expect((await f.card(sharedRef, f.as.member)).body.card).toMatchObject({ name: "SQL 专家", isOwner: false, ownerDisplayName: "owner", tools: [], skills: [], knowledge: [], specialty: "数据库" });
    expect((await f.card(f.sql.agentId, f.as.owner)).body.card).toMatchObject({ isOwner: true, tools: ["docs-mcp"] });
    expect((await f.card(sharedRef, f.as.other)).status).toBe(200);
    const unknown = await f.card("does-not-exist", f.as.member);
    expect(unknown.status).toBe(404);
    for (const [ref, headers] of [
      [f.mine.agentId, f.as.owner], [f.mine.agentId, f.as.other], [sharedRef, f.as.outsider],
      [`shared:${f.owner.userId}:${encodeURIComponent(f.hidden.agentId)}`, f.as.member], [`shared:${f.member.userId}:${encodeURIComponent(f.mine.agentId)}`, f.as.member],
      [`shared:${f.owner.userId}:%E0%A4%A`, f.as.member], [`room:${"0".repeat(8)}-0000-4000-8000-000000000000:${f.owner.userId}:x`, f.as.member], ["shared:only-two", f.as.member],
    ] as const) {
      const refused = await f.card(ref, headers);
      expect({ ref, status: refused.status, body: refused.body }).toEqual({ ref, status: 404, body: unknown.body });
    }
    expect((await f.call(`/agents/${encodeURIComponent(f.mine.agentId)}/card`, { ...f.as.member, "x-voxloom-account-id": f.owner.userId })).status).toBe(409);
    expect((await f.call(`/agents/${encodeURIComponent(f.mine.agentId)}/card`, f.as.member, {}, "POST")).status).toBe(404);
    expect((await f.call(`/agents/${encodeURIComponent(f.mine.agentId)}/card`, { origin: f.origin })).status).toBe(401);
    expect(own.text + (await f.card(sharedRef, f.as.member)).text).not.toContain(SECRET);
  } finally { await f.close(); }
});

test("a room Agent's card needs the room, and only an Agent on its roster", async () => {
  const f = await boot();
  try {
    const created = await (await f.call("/rooms", f.as.member, { title: "发布讨论", groupId: f.group.groupId, memberIds: [], agentRefs: [{ ownerAccountId: f.owner.userId, agentId: f.sql.agentId }] })).json() as { room: { roomId: string } };
    const ref = (roomId: string, owner: string, agentId: string) => `room:${roomId}:${owner}:${encodeURIComponent(agentId)}`;
    const inRoom = await f.card(ref(created.room.roomId, f.owner.userId, f.sql.agentId), f.as.member);
    expect(inRoom).toMatchObject({ status: 200, body: { card: { name: "SQL 专家", isOwner: false, tools: [] } } });
    const unknown = await f.card("nope", f.as.member);
    for (const [target, headers] of [
      [ref(created.room.roomId, f.owner.userId, f.sql.agentId), f.as.other], [ref(created.room.roomId, f.owner.userId, f.sql.agentId), f.as.outsider],
      [ref(created.room.roomId, f.owner.userId, f.hidden.agentId), f.as.member], [ref(created.room.roomId, f.member.userId, f.mine.agentId), f.as.member],
    ] as const) expect({ target, ...(({ status, body }) => ({ status, body }))(await f.card(target, headers)) }).toEqual({ target, status: 404, body: unknown.body });
    // Leaving the roster takes the card with it.
    await f.call(`/rooms/${created.room.roomId}/members`, f.as.member, { memberIds: [], agentRefs: [] }, "PUT");
    expect((await f.card(ref(created.room.roomId, f.owner.userId, f.sql.agentId), f.as.member)).status).toBe(404);
  } finally { await f.close(); }
});

test("an operator token reads cards of the platform registry's own Agents only", async () => {
  const f = await boot();
  try {
    const platform = f.registry.createAgent({ displayName: "平台助手", instructions: SECRET, modelId: "fixture.model", serviceProfile: profile() } as never);
    const bearer = { authorization: `Bearer ${f.token}`, origin: f.origin };
    const session = await (await fetch(`${f.origin}/api/workbench/v1/session`, { headers: bearer })).json() as { agents: any[] };
    expect(session.agents.find(a => a.agentId === platform.agentId).card).toMatchObject({ specialty: "数据库" });
    const read = async (id: string) => { const r = await fetch(`${f.origin}/api/workbench/v1/agents/${encodeURIComponent(id)}/card`, { headers: bearer }); return { status: r.status, text: await r.text() }; };
    const found = await read(platform.agentId);
    expect(found.status).toBe(200);
    expect(JSON.parse(found.text).card).toMatchObject({ name: "平台助手", isOwner: true, strengths: ["SQL 调优", "索引设计"] });
    expect(found.text).not.toContain(SECRET);
    expect((await read(f.mine.agentId)).status).toBe(404);
    expect((await read(`shared:${f.owner.userId}:${f.sql.agentId}`)).status).toBe(404);
  } finally { await f.close(); }
});

test("activity routes are cookie-session routes with the account, origin and JSON rules, and pass only validated identifiers to the owning process", async () => {
  const f = await boot();
  try {
    const seen: Array<Record<string, any>> = [];
    const path = "/conversations/agent%3Aalpha/activity", cancel = `/conversations/agent%3Aalpha/activity/${"a".repeat(8)}-aaaa-4aaa-8aaa-${"a".repeat(12)}/cancel`;
    expect((await f.call(path, f.as.member)).status).toBe(503);
    f.adapter.setLoopGateway(async input => {
      seen.push(input);
      if (input.action === "activity_cancel" && input.conversationId === "agent:refused") throw new AccountHttpError(404, "not_found", "Not found.");
      return input.action === "activity" ? { calls: [] } : input.action === "records" ? { records: input.refs.map(() => null) } : { call: { callId: (input as { callId?: string }).callId } };
    });
    const read = await f.call(path, f.as.member);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ calls: [] });
    const asked = seen.find(input => input.action === "activity")!;
    expect(asked).toMatchObject({ accountId: f.member.userId, conversationId: "agent:alpha", connectionId: expect.any(String) });
    expect(asked.sessionDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect((await f.call(path, { ...f.as.member, "x-voxloom-account-id": f.owner.userId })).status).toBe(409);
    expect((await f.call(path, { origin: f.origin })).status).toBe(401);
    expect((await f.call(path, f.as.member, {}, "POST")).status).toBe(404);
    const before = seen.length;
    expect((await f.call(cancel, f.as.member)).status).toBe(404);
    expect((await f.call(cancel, f.as.member, {}, "PUT")).status).toBe(404);
    const post = (headers: Record<string, string>, target = cancel, contentType = "application/json") => fetch(`${f.origin}/api/workbench/v1${target}`, { method: "POST", headers: { ...headers, "content-type": contentType }, body: "{}" });
    expect((await post({ ...f.as.member, origin: "http://evil.invalid" })).status).toBe(403);
    expect((await post({ ...f.as.member, origin: f.origin }, cancel, "text/plain")).status).toBe(415);
    expect((await post({ ...f.as.member, origin: f.origin }, "/conversations/agent%3Aalpha/activity/not-a-uuid/cancel")).status).toBe(400);
    expect(seen.length).toBe(before);
    const ok = await post({ ...f.as.member, origin: f.origin });
    expect(ok.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ action: "activity_cancel", callId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", accountId: f.member.userId });
    const refused = await post({ ...f.as.member, origin: f.origin }, cancel.replace("agent%3Aalpha", "agent%3Arefused"));
    expect(refused.status).toBe(404);
    // An operator token has no account and so no activity.
    const operator = await fetch(`${f.origin}/api/workbench/v1${path}`, { headers: { authorization: `Bearer ${f.token}`, origin: f.origin } });
    expect(operator.status).toBe(404);
  } finally { await f.close(); }
});

test("observed records reach the cards through the owning process, and a gateway that fails leaves cards without one", async () => {
  const f = await boot();
  try {
    const asked: Array<Array<{ ownerAccountId: string; agentId: string }>> = [];
    let broken = false;
    f.adapter.setLoopGateway(async input => {
      if (input.action !== "records") return {};
      asked.push(input.refs);
      if (broken) throw new Error("console down");
      return { records: input.refs.map(ref => ref.agentId === f.sql.agentId ? { windowDays: 30, handled: 6, completed: 5, failed: 1, medianSeconds: 90, lastActiveAt: "2026-11-11T00:00:00.000Z" } : null) };
    });
    const session = await (await f.call("/session", f.as.member)).json() as { agents: any[] };
    expect(session.agents.find(a => a.displayName === "SQL 专家").card.record).toBe("近30天被委派 6 次，完成 5（83%），失败 1，中位 2 分钟");
    expect(session.agents.find(a => a.displayName === "我的助手").card.record).toBeUndefined();
    expect(asked[0]!.map(ref => ref.agentId).sort()).toEqual([f.sql.agentId, f.mine.agentId, f.bare.agentId].sort());
    const full = await f.card(`shared:${f.owner.userId}:${encodeURIComponent(f.sql.agentId)}`, f.as.other);
    expect(full.body.card.recordLine).toBe("近30天被委派 6 次，完成 5（83%），失败 1，中位 2 分钟");
    expect(full.body.card.record).toMatchObject({ handled: 6, completed: 5 });
    // Cached: a second session read does not ask again; a failure is cached too and never fails the session.
    await f.call("/session", f.as.member);
    expect(asked).toHaveLength(1);
    broken = true;
    const other = await f.call("/session", f.as.owner);
    expect(other.status).toBe(200);
    expect(((await other.json()) as { agents: any[] }).agents.length).toBeGreaterThan(0);
  } finally { await f.close(); }
});

test("a card read before any session read carries the record, reads it once, and is the same 404 for whoever may not see the Agent", async () => {
  const f = await boot();
  try {
    const asked: Array<Array<{ ownerAccountId: string; agentId: string }>> = [];
    let broken = false;
    const record = { windowDays: 30, handled: 6, completed: 5, failed: 1, medianSeconds: 90, lastActiveAt: "2026-11-11T00:00:00.000Z" };
    f.adapter.setLoopGateway(async input => {
      if (input.action !== "records") return {};
      asked.push(input.refs);
      if (broken) throw new Error("console down");
      return { records: input.refs.map(ref => ref.agentId === f.sql.agentId ? record : null) };
    });
    const sharedRef = `shared:${f.owner.userId}:${encodeURIComponent(f.sql.agentId)}`;
    const cold = await f.card(sharedRef, f.as.member);
    expect(cold.body.card).toMatchObject({ recordLine: "近30天被委派 6 次，完成 5（83%），失败 1，中位 2 分钟", record: { handled: 6 } });
    expect(asked).toEqual([[{ ownerAccountId: f.owner.userId, agentId: f.sql.agentId }]]);
    await f.card(sharedRef, f.as.other);
    expect(asked).toHaveLength(1);
    // An Agent without a record has none, and asking for it is not repeated within the window.
    expect((await f.card(f.mine.agentId, f.as.member)).body.card.record).toBeUndefined();
    // A caller who may not see the Agent causes no read of its record.
    asked.length = 0;
    expect((await f.card(`shared:${f.owner.userId}:${encodeURIComponent(f.hidden.agentId)}`, f.as.member)).status).toBe(404);
    expect((await f.card(sharedRef, f.as.outsider)).status).toBe(404);
    expect(asked).toEqual([]);
  } finally { await f.close(); }
});

test("a card is still served, without a record, when the owning process cannot answer", async () => {
  const f = await boot();
  try {
    f.adapter.setLoopGateway(async () => { throw new Error("console down"); });
    const card = await f.card(f.mine.agentId, f.as.member);
    expect(card.status).toBe(200);
    expect(card.body.card.record).toBeUndefined();
  } finally { await f.close(); }
});

test("the consent routes belong to the requester alone: validation, one 404 for everything unknown, and the rules of every other mutation", async () => {
  const f = await boot();
  try {
    const sent: Array<Record<string, any>> = [];
    f.adapter.setLoopGateway(async input => { sent.push(input); return { cancelled: 0 }; });
    const ref = `shared:${f.owner.userId}:${encodeURIComponent(f.sql.agentId)}`;
    const path = `/shares/consent/${encodeURIComponent(ref)}`;
    const read = async (headers: Record<string, string>, target = path) => { const r = await f.call(target, headers); return { status: r.status, body: await r.json() as any }; };
    const put = (headers: Record<string, string>, body: unknown, target = path) => f.call(target, headers, body, "PUT");
    const listed = await read(f.as.member);
    expect(listed.status).toBe(200);
    expect(listed.body.revision).toBe(0);
    expect([...listed.body.agents].sort((a: any, b: any) => a.name.localeCompare(b.name, "zh"))).toEqual([
      { agentId: f.mine.agentId, name: "我的助手", specialty: "写作", allowed: false }, { agentId: f.bare.agentId, name: "无名片", allowed: false }].sort((a, b) => a.name.localeCompare(b.name, "zh")));
    // Choosing: the response is the new state, and nothing is told to the running-task process because nothing was withdrawn.
    const saved = await put(f.as.member, { agentIds: [f.mine.agentId, f.bare.agentId] });
    expect(saved.status).toBe(200);
    const after = await saved.json() as any;
    expect(after.revision).toBe(1);
    expect(after.agents.filter((a: any) => a.allowed).map((a: any) => a.agentId).sort()).toEqual([f.mine.agentId, f.bare.agentId].sort());
    expect(sent).toEqual([]);
    // Withdrawing one tells the process that owns the running tasks which Agents remain allowed.
    expect((await put(f.as.member, { agentIds: [f.bare.agentId] })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ action: "consult_revoked", accountId: f.member.userId, leadOwnerId: f.owner.userId, leadAgentId: f.sql.agentId, allowed: [f.bare.agentId] });
    expect((await read(f.as.member)).body.agents.filter((a: any) => a.allowed).map((a: any) => a.agentId)).toEqual([f.bare.agentId]);
    // Another member with no Agents of their own sees an empty list; their choice is theirs alone.
    expect((await read(f.as.other)).body).toEqual({ agents: [], revision: 0 });
    // Validation: only the caller's own enabled Agents, at most sixteen, nothing extra. Nothing is stored by a refused write.
    const before = (await read(f.as.member)).body;
    for (const bad of [{ agentIds: [f.sql.agentId] }, { agentIds: [f.hidden.agentId] }, { agentIds: ["nope"] }, { agentIds: Array.from({ length: 17 }, (_, i) => `a${i}`) },
      { agentIds: [f.mine.agentId], extra: 1 }, { agentIds: "x" }, {}, { agentIds: [""] }]) expect((await put(f.as.member, bad)).status).toBe(400);
    expect((await read(f.as.member)).body).toEqual(before);
    // The same 404 for an unknown Agent, a malformed reference, an Agent not shared to the caller, an outsider, and the shared Agent's owner.
    const unknown = await read(f.as.member, `/shares/consent/${encodeURIComponent(`shared:${f.owner.userId}:nope`)}`);
    expect(unknown.status).toBe(404);
    for (const probe of [read(f.as.member, `/shares/consent/${encodeURIComponent("shared:x")}`), read(f.as.member, `/shares/consent/${encodeURIComponent(`shared:${f.owner.userId}:${encodeURIComponent(f.hidden.agentId)}`)}`),
      read(f.as.member, `/shares/consent/${encodeURIComponent(`agent:${f.mine.agentId}`)}`), read(f.as.outsider), read(f.as.owner)]) expect(await probe).toEqual(unknown);
    expect((await put(f.as.owner, { agentIds: [] })).status).toBe(404);
    expect((await put(f.as.outsider, { agentIds: [] })).status).toBe(404);
    expect((await f.call(path, f.as.member, {}, "POST")).status).toBe(405);
    expect((await f.call(path, f.as.member, undefined, "DELETE")).status).toBe(405);
    // The rules of any cookie mutation: account header, origin, JSON, a session.
    expect((await put({ ...f.as.member, "x-voxloom-account-id": f.owner.userId }, { agentIds: [] })).status).toBe(409);
    expect((await fetch(`${f.origin}/api/workbench/v1${path}`, { method: "PUT", headers: { ...f.as.member, origin: "http://evil.invalid", "content-type": "application/json" }, body: JSON.stringify({ agentIds: [] }) })).status).toBe(403);
    expect((await fetch(`${f.origin}/api/workbench/v1${path}`, { method: "PUT", headers: { ...f.as.member, origin: f.origin, "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await fetch(`${f.origin}/api/workbench/v1${path}`, { method: "PUT", headers: { origin: f.origin, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // An operator token has no account and so no consent.
    expect((await fetch(`${f.origin}/api/workbench/v1${path}`, { headers: { authorization: `Bearer ${f.token}`, origin: f.origin } })).status).toBe(404);
    expect((await fetch(`${f.origin}/api/workbench/v1${path}`, { method: "PUT", headers: { authorization: `Bearer ${f.token}`, origin: f.origin, "content-type": "application/json" }, body: JSON.stringify({ agentIds: [] }) })).status).toBe(404);
    // The owner neither sees nor changes the member's consent.
    expect((await read(f.as.member)).body.agents.filter((a: any) => a.allowed).map((a: any) => a.agentId)).toEqual([f.bare.agentId]);
    // Withdrawing the share makes the consent unreachable, and a new share does not revive it.
    f.accounts.setWorkbenchAgentShare(f.owner.userId, f.sql.agentId, [], []);
    expect((await read(f.as.member)).status).toBe(404);
    f.accounts.setWorkbenchAgentShare(f.owner.userId, f.sql.agentId, [f.group.groupId], []);
    expect((await read(f.as.member)).body).toMatchObject({ revision: 0, agents: expect.any(Array) });
    expect((await read(f.as.member)).body.agents.some((a: any) => a.allowed)).toBe(false);
  } finally { await f.close(); }
});
