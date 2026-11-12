// /api/admin/v1/teams in an account worker (the only place with a tenant owner id): CRUD, CAS, validation, preview.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";

const OWNER = "33333333-3333-4333-8333-333333333333";
const FOREIGN = "44444444-4444-4444-8444-444444444444";
const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
let previousAccount: string | undefined;
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (previousAccount === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previousAccount;
});

async function worker() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-teams-api-"));
  roots.push(root);
  previousAccount = process.env.VOXLOOM_ACCOUNT_ID;
  process.env.VOXLOOM_ACCOUNT_ID = OWNER;
  const host = await startAdminConsole({ paths: resolvePaths(root), accountWorker: true, port: 0, token: "test-console-token" });
  stops.push(host.stop);
  const headers = { authorization: "Bearer test-console-token", origin: host.origin, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${host.origin}/api/admin/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const agent = async (name: string) => (await call("POST", "/agents", { displayName: name, modelId: "fixture:model" })).body as { agentId: string };
  return { call, agent };
}

test("create, list, get, patch (partial policy, members replaced), CAS 409, delete 404", async () => {
  const { call, agent } = await worker();
  const [c, a, b] = [await agent("协调"), await agent("研究"), await agent("写作")];
  const member = (id: string, role: string, owner = OWNER) => ({ ref: { ownerAccountId: owner, agentId: id }, role, brief: `${role}职责` });
  const created = await call("POST", "/teams", { name: "PM", coordinator: { ownerAccountId: OWNER, agentId: c.agentId }, members: [member(a.agentId, "研究"), member("remote-agent", "外部", FOREIGN)] });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ revision: 1, enabled: true, policy: { restrictCalls: false, allowMemberToMember: true } });
  const teamId = created.body.teamId as string;
  expect((await call("GET", "/teams")).body).toHaveLength(1);
  expect((await call("GET", `/teams/${teamId}`)).body.teamId).toBe(teamId);

  const patched = await call("PATCH", `/teams/${teamId}`, { expectedRevision: 1, members: [member(b.agentId, "写作")], policy: { maxChildrenPerTask: 1 } });
  expect(patched.status).toBe(200);
  expect(patched.body).toMatchObject({ revision: 2, policy: { restrictCalls: false, maxChildrenPerTask: 1, allowMemberToMember: true } });
  expect(patched.body.members).toHaveLength(1);
  const stale = await call("PATCH", `/teams/${teamId}`, { expectedRevision: 1, name: "late" });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe("revision_conflict");

  // An omitted field keeps its stored value (no schema default may silently reset enabled/members/addendum).
  const rename = await call("PATCH", `/teams/${teamId}`, { expectedRevision: 2, enabled: false, instructionsAddendum: "KEEP" });
  const renamed = await call("PATCH", `/teams/${teamId}`, { expectedRevision: 3, name: "PM2" });
  expect(rename.status).toBe(200);
  expect(renamed.body).toMatchObject({ name: "PM2", enabled: false, instructionsAddendum: "KEEP", revision: 4, policy: { maxChildrenPerTask: 1 } });
  expect(renamed.body.members).toHaveLength(1);
  expect(renamed.body.name).toBe("PM2");

  const preview = await call("GET", `/teams/${teamId}/preview`);
  expect(preview.status).toBe(200);
  expect(preview.body.coordinator).toContain("团队工作流：PM2");
  expect(preview.body.coordinator).toContain("写作");
  expect(Object.keys(preview.body.members)).toEqual([b.agentId]);
  expect(preview.body.members[b.agentId]).toContain("担任「写作」");

  expect((await call("DELETE", `/teams/${teamId}`, { expectedRevision: 4 })).status).toBe(200);
  expect((await call("GET", `/teams/${teamId}`)).status).toBe(404);
  expect((await call("DELETE", `/teams/${teamId}`, { expectedRevision: 4 })).status).toBe(404);
  expect((await call("PATCH", `/teams/${teamId}`, { expectedRevision: 1, name: "x" })).status).toBe(404);
});

test("validation: foreign or unknown coordinator, unknown own member, schema errors", async () => {
  const { call, agent } = await worker();
  const c = await agent("协调");
  const ok = { ownerAccountId: OWNER, agentId: c.agentId };
  expect((await call("POST", "/teams", { name: "T", coordinator: { ownerAccountId: FOREIGN, agentId: c.agentId } })).body.code).toBe("team_coordinator_invalid");
  expect((await call("POST", "/teams", { name: "T", coordinator: { ownerAccountId: OWNER, agentId: "missing" } })).body.code).toBe("team_coordinator_invalid");
  expect((await call("POST", "/teams", { name: "T", coordinator: ok, members: [{ ref: { ownerAccountId: OWNER, agentId: "missing" }, role: "r" }] })).body.code).toBe("team_member_invalid");
  expect((await call("POST", "/teams", { name: "T", coordinator: ok, members: [{ ref: ok, role: "r" }] })).status).toBe(400);
  expect((await call("POST", "/teams", { name: "T", coordinator: ok, policy: { maxDepth: 9 } })).status).toBe(400);
  expect((await call("POST", "/teams", { name: "T", coordinator: ok, extra: 1 })).status).toBe(400);
  // A disabled coordinator cannot lead a team.
  const disabled = await agent("停用");
  await call("POST", `/agents/${disabled.agentId}/disable`, { expectedRevision: 1 });
  expect((await call("POST", "/teams", { name: "T", coordinator: { ownerAccountId: OWNER, agentId: disabled.agentId } })).body.code).toBe("team_coordinator_invalid");
  const without = await call("POST", "/teams", { name: "Solo", coordinator: ok });
  expect(without.status).toBe(201);
  expect(without.body.members).toEqual([]);
});

test("DELETE needs a JSON body with expectedRevision: missing is 400, stale is 409, current deletes", async () => {
  const { call, agent } = await worker();
  const c = await agent("协调");
  const created = await call("POST", "/teams", { name: "D", coordinator: { ownerAccountId: OWNER, agentId: c.agentId } });
  const teamId = created.body.teamId as string;
  const missing = await call("DELETE", `/teams/${teamId}`);
  expect(missing.status).toBe(400);
  expect(missing.body).toMatchObject({ code: "invalid_request", message: "删除团队需要 expectedRevision" });
  expect((await call("DELETE", `/teams/${teamId}`, { expectedRevision: 0 })).status).toBe(400);
  expect((await call("DELETE", `/teams/${teamId}`, {})).status).toBe(400);
  const stale = await call("DELETE", `/teams/${teamId}`, { expectedRevision: 7 });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "revision_conflict", currentRevision: 1 });
  expect((await call("GET", `/teams/${teamId}`)).status).toBe(200);
  expect((await call("DELETE", `/teams/${teamId}`, { expectedRevision: 1 })).status).toBe(200);
  expect((await call("DELETE", `/teams/${teamId}`, { expectedRevision: 1 })).status).toBe(404);
});

test("dryRun validates and classifies without writing, for create and patch", async () => {
  const { call, agent } = await worker();
  const [c, a] = [await agent("协调"), await agent("研究")];
  const coordinator = { ownerAccountId: OWNER, agentId: c.agentId };
  const dry = await call("POST", "/teams?dryRun=1", { name: "Dry", coordinator, members: [{ ref: { ownerAccountId: OWNER, agentId: a.agentId }, role: "研究" }], policy: { restrictCalls: true } });
  expect(dry.status).toBe(200);
  // A create is compared with the create-time default (unrestricted): restricting is narrowing, so direct.
  expect(dry.body).toMatchObject({ dryRun: true, before: null, after: { name: "Dry", policy: { restrictCalls: true, allowMemberToMember: true } } });
  expect(dry.body.items.map((item: any) => [item.key, item.tier])).toContainEqual(["policy~:restrictCalls", "direct"]);
  expect((await call("GET", "/teams")).body).toEqual([]);
  // Validation still applies on a dry run.
  expect((await call("POST", "/teams?dryRun=1", { name: "T", coordinator: { ownerAccountId: OWNER, agentId: "missing" } })).body.code).toBe("team_coordinator_invalid");

  const created = await call("POST", "/teams", { name: "Real", coordinator, policy: { restrictCalls: true, allowMemberToMember: false } });
  const teamId = created.body.teamId as string;
  const patch = await call("PATCH", `/teams/${teamId}?dryRun=1`, { expectedRevision: 1, name: "Renamed", policy: { allowMemberToMember: true } });
  expect(patch.status).toBe(200);
  expect(patch.body.before).toMatchObject({ name: "Real", revision: 1 });
  expect(patch.body.after).toMatchObject({ name: "Renamed", policy: { allowMemberToMember: true, restrictCalls: true } });
  expect(patch.body.items.map((item: any) => [item.key, item.tier])).toEqual([["name", "direct"], ["policy~:allowMemberToMember", "confirm"]]);
  expect((await call("GET", `/teams/${teamId}`)).body).toMatchObject({ name: "Real", revision: 1 });
  // A dry run honors CAS too.
  const stale = await call("PATCH", `/teams/${teamId}?dryRun=1`, { expectedRevision: 9, name: "x" });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe("revision_conflict");
});

test("widening the call policy needs acknowledgement by key; narrowing and other edits are direct", async () => {
  const { call, agent } = await worker();
  const c = await agent("协调");
  const coordinator = { ownerAccountId: OWNER, agentId: c.agentId };
  // A create with no policy is the unrestricted default and needs no acknowledgement; asking for the default explicitly is the same.
  const plain = await call("POST", "/teams", { name: "Plain", coordinator });
  expect(plain.status).toBe(201);
  expect(plain.body.policy).toEqual({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true });
  expect((await call("POST", "/teams", { name: "Plain2", coordinator, policy: { restrictCalls: false, allowMemberToMember: true } })).status).toBe(201);
  // The owner can still restrict at create time (narrowing is direct); a partial policy takes the create default for the rest.
  const restricted = await call("POST", "/teams", { name: "R", coordinator, policy: { restrictCalls: true } });
  expect(restricted.status).toBe(201);
  expect(restricted.body.policy).toMatchObject({ restrictCalls: true, allowMemberToMember: true });
  const both = await call("POST", "/teams", { name: "R2", coordinator, policy: { restrictCalls: true, allowMemberToMember: false } });
  expect(both.status).toBe(201);
  expect(both.body.policy).toMatchObject({ restrictCalls: true, allowMemberToMember: false });
  const created = both;
  const teamId = created.body.teamId as string;

  // Widening a restricted team, and member-to-member, need acks.
  const widen = { expectedRevision: 1, policy: { restrictCalls: false, allowMemberToMember: true } };
  const need = await call("PATCH", `/teams/${teamId}`, widen);
  expect(need.status).toBe(409);
  expect(need.body.code).toBe("confirmation_required");
  expect(need.body.items.filter((item: any) => item.tier === "confirm").map((item: any) => item.key).sort()).toEqual(["policy~:allowMemberToMember", "policy~:restrictCalls"]);
  const partial = await call("PATCH", `/teams/${teamId}`, { ...widen, acknowledged: ["policy~:restrictCalls"] });
  expect(partial.status).toBe(409);
  expect((await call("GET", `/teams/${teamId}`)).body.revision).toBe(1);
  const blanket = await call("PATCH", `/teams/${teamId}`, { ...widen, acknowledged: ["policy~:restrictCalls", "policy~:allowMemberToMember", "name"] });
  expect(blanket.status).toBe(400);
  expect(blanket.body.code).toBe("team_ack_invalid");
  const ok = await call("PATCH", `/teams/${teamId}`, { ...widen, acknowledged: ["policy~:restrictCalls", "policy~:allowMemberToMember"] });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ revision: 2, policy: { restrictCalls: false, allowMemberToMember: true } });
  // A non-policy edit while already wide needs no ack; narrowing back is direct.
  expect((await call("PATCH", `/teams/${teamId}`, { expectedRevision: 2, name: "W2" })).status).toBe(200);
  expect((await call("PATCH", `/teams/${teamId}`, { expectedRevision: 3, policy: { restrictCalls: true } })).status).toBe(200);
});
