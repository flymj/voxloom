import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import type { AccountUser } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { createGrantAdminHandler, GrantAccountHttp, GrantAdminService, skillGrantLevelsAt } from "../src/grants/http.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { GRANT_PLATFORM_HOST_ID } from "../src/grants/model.ts";
import { GrantStore } from "../src/grants/store.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

const ORIGIN = "http://127.0.0.1:47821";
const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const SKILL_ITEMS = [{ kind: "skill", name: "weekly-report" }];

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-grant-http-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const store = GrantStore.open(paths.root);
  cleanups.push(() => store.close());
  const accounts = registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 3 });
  const users = new Map<string, AccountUser>();
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const install = (conversationId: string, kind: "group" | "direct" = "group") => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: kind, displayName: `name-${conversationId}`, seenAt: 1 });
    return registry.bindGroup("c1", conversationId, agent.agentId, null);
  };
  const service = new GrantAdminService(store, registry);
  const admin = createGrantAdminHandler(service);
  const levelsAdmin = createGrantAdminHandler(new GrantAdminService(store, registry, skillGrantLevelsAt(paths.root)));
  const lop = async (method: string, path: string, body?: unknown) => (await levelsAdmin(new Request(`${ORIGIN}${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })))!;
  const auth = { user: (request: Request): AccountUser | null => { const id = request.headers.get("x-test-user"); return id === null ? null : users.get(id) ?? null; } };
  const authHttp = new GrantAccountHttp({ auth, store, registry, origin: ORIGIN });
  const op = async (method: string, path: string, body?: unknown) => (await admin(new Request(`${ORIGIN}${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })))!;
  const as = (user: string | null, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    authHttp.handle(new Request(`${ORIGIN}${path}`, { method, headers: { ...(user === null ? {} : { "x-test-user": user }), origin: ORIGIN, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))!;
  const makeUser = async (name: string): Promise<string> => {
    const session = await accounts.register({ invitationCode: invitation.code, username: name, password: "Account-password-123" });
    users.set(session.user.userId, session.user);
    return session.user.userId;
  };
  const body = (installationId: string, principal: unknown, extra: Record<string, unknown> = {}) => ({
    family: "skill", principal, audience: { kind: "installation_members", installationId }, items: SKILL_ITEMS, ...extra });
  return { registry, store, install, op, lop, as, makeUser, body, root: paths.root };
}

test("operator creates with a 409 preview first, then with acknowledgement; list filters and show returns audit", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const inst = f.install("g1");
  const preview = await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, `account:${alice}`));
  expect(preview.status).toBe(409);
  const pj = await preview.json() as any;
  expect(pj.code).toBe("confirmation_required");
  expect(pj.details.preview).toContain("Skill");
  expect(pj.details.changes.length).toBeGreaterThan(0);
  expect(f.store.list()).toEqual([]);

  const created = await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, `account:${alice}`, { acknowledged: ["grant:skill"] }));
  expect(created.status).toBe(201);
  const grant = (await created.json() as any).grant;
  expect(grant).toMatchObject({ family: "skill", status: "active", revision: 1, principal: { kind: "account", accountId: alice },
    audience: { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref: inst.installationId, bindingEpoch: inst.bindingEpoch } });

  const dup = await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, "platform", { acknowledged: ["grant:skill"] }));
  expect(dup.status).toBe(409);
  expect((await dup.json() as any).code).toBe("grant_conflict");

  const byAudience = await (await f.op("GET", `/api/admin/v1/grants?audience=installation:${inst.installationId}&family=skill&principal=account:${alice}&status=active`)).json() as any;
  expect(byAudience.grants.map((g: any) => g.grantId)).toEqual([grant.grantId]);
  expect((await (await f.op("GET", "/api/admin/v1/grants?principal=platform")).json() as any).grants).toEqual([]);
  expect((await f.op("GET", "/api/admin/v1/grants?family=bogus")).status).toBe(400);

  const shown = await (await f.op("GET", `/api/admin/v1/grants/${grant.grantId}`)).json() as any;
  expect(shown.grant.grantId).toBe(grant.grantId);
  expect(shown.audit.map((a: any) => a.action)).toEqual(["created"]);
  expect((await f.op("GET", "/api/admin/v1/grants/nope")).status).toBe(404);
});

test("update widens only with acknowledgement; suspend, resume, revoke honour expectedRevision", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const inst = f.install("g1");
  const grant = (await (await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, `account:${alice}`, { acknowledged: ["grant:skill"] }))).json() as any).grant;
  const id = grant.grantId;
  const wider = [...SKILL_ITEMS, { kind: "skill", name: "standup" }];
  const needs = await f.op("PUT", `/api/admin/v1/grants/${id}`, { items: wider, expectedRevision: 1 });
  expect(needs.status).toBe(409);
  expect((await needs.json() as any).code).toBe("confirmation_required");
  const updated = await f.op("PUT", `/api/admin/v1/grants/${id}`, { items: wider, expectedRevision: 1, acknowledged: ["grant:skill"] });
  expect(updated.status).toBe(200);
  expect((await updated.json() as any).grant.revision).toBe(2);

  const stale = await f.op("POST", `/api/admin/v1/grants/${id}/suspend`, { expectedRevision: 1 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "grant_revision_conflict", details: { currentRevision: 2 } });
  expect((await (await f.op("POST", `/api/admin/v1/grants/${id}/suspend`, { expectedRevision: 2 })).json() as any).grant.status).toBe("suspended");
  expect((await (await f.op("POST", `/api/admin/v1/grants/${id}/resume`, { expectedRevision: 3 })).json() as any).grant.status).toBe("active");
  expect((await f.op("DELETE", `/api/admin/v1/grants/${id}`)).status).toBe(400);
  expect((await f.op("DELETE", `/api/admin/v1/grants/${id}?expectedRevision=3`)).status).toBe(409);
  const revoked = await (await f.op("DELETE", `/api/admin/v1/grants/${id}?expectedRevision=4`)).json() as any;
  expect(revoked.grant.status).toBe("revoked");
  const actions = (await (await f.op("GET", `/api/admin/v1/grants/${id}`)).json() as any).audit.map((a: any) => a.action);
  expect(actions).toEqual(["created", "updated", "suspended", "resumed", "revoked"]);
});

test("mcp and plugin families are refused with grant_family_not_enforced, on create and update", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const inst = f.install("g1");
  for (const [family, items] of [["mcp", [{ kind: "mcp_tool", serverId: "crm", tool: "lookup", access: "read" }]], ["plugin", [{ kind: "plugin", pluginId: "dws" }]]] as const) {
    const response = await f.op("POST", "/api/admin/v1/grants", { ...f.body(inst.installationId, `account:${alice}`, { acknowledged: [`grant:${family}`] }), family, items });
    expect(response.status).toBe(400);
    expect((await response.json() as any).code).toBe("grant_family_not_enforced");
  }
  expect(f.store.list()).toEqual([]);
  // The store still supports the family; a pre-existing mcp grant cannot be updated through the interface.
  const stored = f.store.create({ kind: "operator" }, { family: "mcp", principal: { kind: "account", accountId: alice },
    audience: { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref: inst.installationId, bindingEpoch: inst.bindingEpoch },
    items: [{ kind: "mcp_tool", serverId: "crm", tool: "lookup", access: "read" }] }, { acknowledged: ["grant:mcp"] });
  const update = await f.op("PUT", `/api/admin/v1/grants/${stored.grantId}`, { policy: { network: false }, expectedRevision: 1 });
  expect(update.status).toBe(400);
  expect((await update.json() as any).code).toBe("grant_family_not_enforced");
});

test("audience validation: direct conversations, unknown installations and bad shapes are grant_audience_invalid", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const direct = f.install("d1", "direct");
  const ack = { acknowledged: ["grant:skill"] };
  const r1 = await f.op("POST", "/api/admin/v1/grants", f.body(direct.installationId, `account:${alice}`, ack));
  expect(r1.status).toBe(400);
  expect((await r1.json() as any).code).toBe("grant_audience_invalid");
  const r2 = await f.op("POST", "/api/admin/v1/grants", f.body("missing", `account:${alice}`, ack));
  expect((await r2.json() as any).code).toBe("grant_audience_invalid");
  const r3 = await f.op("POST", "/api/admin/v1/grants", { ...f.body("x", `account:${alice}`, ack), audience: { kind: "self" } });
  expect((await r3.json() as any).code).toBe("grant_audience_invalid");
  expect(f.store.list()).toEqual([]);
});

test("the principal must be an enabled account or the platform", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const inst = f.install("g1");
  const ack = { acknowledged: ["grant:skill"] };
  const unknown = await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, `account:${Y}`, ack));
  expect(unknown.status).toBe(400);
  expect((await unknown.json() as any).code).toBe("grant_principal_invalid");
  f.registry.accounts().setUserEnabled(alice, false);
  expect((await (await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, `account:${alice}`, ack))).json() as any).code).toBe("grant_principal_invalid");
  const bad = await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, "nonsense", ack));
  expect((await bad.json() as any).code).toBe("grant_invalid");
  expect((await f.op("POST", "/api/admin/v1/grants", f.body(inst.installationId, "platform", ack))).status).toBe(201);
});

test("a cookie user sees only grants where they are the principal; withdraw checks origin, ownership and revision", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const bobby = await f.makeUser("bobby");
  const g1 = f.install("g1"), g2 = f.install("g2");
  const ack = { acknowledged: ["grant:skill"] };
  const mine = (await (await f.op("POST", "/api/admin/v1/grants", f.body(g1.installationId, `account:${alice}`, ack))).json() as any).grant;
  const theirs = (await (await f.op("POST", "/api/admin/v1/grants", f.body(g2.installationId, `account:${bobby}`, ack))).json() as any).grant;

  const list = await (await f.as(alice, "GET", "/api/auth/v1/grants"))!.json() as any;
  expect(list.grants.map((g: any) => g.grantId)).toEqual([mine.grantId]);
  expect(list.grants[0].audienceName).toBe("name-g1");
  expect((await f.as(null, "GET", "/api/auth/v1/grants"))!.status).toBe(401);
  expect((await f.as(alice, "GET", "/api/auth/v1/grants", { authorization: "Bearer vlu_x" }))!.status).toBe(401);

  expect((await f.as(alice, "POST", `/api/auth/v1/grants/${mine.grantId}/withdraw`, { origin: "http://evil.test" }))!.status).toBe(403);
  expect(f.store.get(mine.grantId)!.status).toBe("active");
  expect((await f.as(alice, "POST", `/api/auth/v1/grants/${theirs.grantId}/withdraw`))!.status).toBe(404);
  expect((await f.as(alice, "POST", "/api/auth/v1/grants/nope/withdraw"))!.status).toBe(404);
  expect(f.store.get(theirs.grantId)!.status).toBe("active");
  const stale = await f.as(alice, "POST", `/api/auth/v1/grants/${mine.grantId}/withdraw`, {}, { expectedRevision: 9 });
  expect(stale!.status).toBe(409);
  expect((await stale!.json() as any).code).toBe("grant_revision_conflict");

  expect((await f.as(alice, "POST", `/api/auth/v1/grants/${mine.grantId}/withdraw`))!.status).toBe(204);
  expect(f.store.get(mine.grantId)!.status).toBe("revoked");
  expect(f.store.audit(mine.grantId).at(-1)).toMatchObject({ action: "withdrawn", actor: { kind: "account", accountId: alice } });
  expect((await (await f.as(alice, "GET", "/api/auth/v1/grants"))!.json() as any).grants).toEqual([]);
  expect((await f.as(alice, "POST", `/api/auth/v1/grants/${mine.grantId}/withdraw`))!.status).toBe(404);
});

test("root console serves the operator routes; an account worker answers 403 operator_required", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-grant-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const rootConsole = await startAdminConsole({ paths: resolvePaths(join(root, "platform")), port: 0, token: "platform-console-token" });
  cleanups.push(() => rootConsole.stop());
  const worker = await startAdminConsole({ paths: resolvePaths(join(root, "worker")), port: 0, accountWorker: true, token: "worker-console-token" });
  cleanups.push(() => worker.stop());
  const get = (c: { origin: string; token: string }, path: string) => fetch(c.origin + path, { headers: { authorization: `Bearer ${c.token}` } });
  const ok = await get(rootConsole, "/api/admin/v1/grants");
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ grants: [] });
  expect((await get(rootConsole, "/api/auth/v1/grants")).status).toBe(401);
  for (const path of ["/api/admin/v1/grants", "/api/admin/v1/grants/abc"]) {
    const denied = await get(worker, path);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "operator_required" });
  }
});

test("skill levels over HTTP: write and high skills need grant:skill:write / grant:skill:high, maxLevel is stored and shown in the preview", async () => {
  const f = setup();
  const alice = await f.makeUser("alice");
  const inst = f.install("g-levels");
  const home = join(f.root, "users", alice);
  const library = SkillLibrary.open(home);
  const mk = (name: string, extra: string) => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "vox-grant-src-"))), name); cleanups.push(() => removeAccountTestRoot(join(dir, ".."))); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} d\n${extra}---\nbody\n`);
    library.install({ kind: "path", path: dir }, { actor: "t" });
  };
  mk("reader", "voxloom-access: read\n");
  mk("runner", "voxloom-access: write\n");
  mk("sender", "voxloom-access: high\n");
  const create = (items: unknown[], acknowledged: string[], extra: Record<string, unknown> = {}) =>
    f.lop("POST", "/api/admin/v1/grants", { ...f.body(inst.installationId, `account:${alice}`), items, acknowledged, ...extra });

  const readOnly = await create([{ kind: "skill", name: "reader" }], ["grant:skill"]);
  expect(readOnly.status).toBe(201);
  const id = ((await readOnly.json()) as any).grant.grantId as string;
  expect(f.store.get(id)!.policy.maxLevel).toBe("read");

  const addWrite = await f.lop("PUT", `/api/admin/v1/grants/${id}`, { items: [{ kind: "skill", name: "reader" }, { kind: "skill", name: "runner" }], expectedRevision: 1, acknowledged: ["grant:skill"] });
  expect(addWrite.status).toBe(409);
  const aw = await addWrite.json() as any;
  expect(aw.details.required).toEqual(["grant:skill", "grant:skill:write"]);
  expect(aw.details.preview).toContain("runner「写」");
  const okWrite = await f.lop("PUT", `/api/admin/v1/grants/${id}`, { items: [{ kind: "skill", name: "reader" }, { kind: "skill", name: "runner" }], expectedRevision: 1, acknowledged: ["grant:skill", "grant:skill:write"] });
  expect(okWrite.status).toBe(200);
  expect(((await okWrite.json()) as any).grant.policy.maxLevel).toBe("write");

  // widening to the whole library: the preview reports the counts and the high skill needs its own key
  const whole = await f.lop("PUT", `/api/admin/v1/grants/${id}`, { items: [{ kind: "skill_library", all: true }], expectedRevision: 2, acknowledged: ["grant:skill", "grant:skill:write"] });
  expect(whole.status).toBe(409);
  const wj = await whole.json() as any;
  expect(wj.details.required).toEqual(["grant:skill", "grant:skill:high"]);
  expect(wj.details.preview).toContain("库中当前有 1 个写、1 个高风险 Skill；以后加入库的高风险 Skill 需要重新确认");
  const wholeOk = await f.lop("PUT", `/api/admin/v1/grants/${id}`, { items: [{ kind: "skill_library", all: true }], expectedRevision: 2, acknowledged: ["grant:skill", "grant:skill:high"] });
  expect(wholeOk.status).toBe(200);
  expect(f.store.get(id)!.policy.maxLevel).toBe("high");

  // without the lookup (old wiring) the plain ack still works and leaves no ceiling
  const inst2 = f.install("g-plain");
  const plain = await f.op("POST", "/api/admin/v1/grants", { ...f.body(inst2.installationId, `account:${alice}`), items: [{ kind: "skill", name: "runner" }], acknowledged: ["grant:skill"] });
  expect(plain.status).toBe(201);
});
