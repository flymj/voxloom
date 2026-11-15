// V1 of conversational management over the Agent API: the door + preset + explicit-ask marker on the run source and the
// eligibility rule that reads it. Pure cases (adminRefusal, validateAdmission, submitTask with a fake service) and one
// end-to-end case over the real server fixture.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { adminRefusal } from "../src/accounts/personal-tools/admin-protocol.ts";
import { validateAdmission } from "../src/accounts/personal-tools/control-validation.ts";
import { authorityForAccount, type RunAuthority } from "../src/accounts/run-authority.ts";
import { McpToolError } from "../src/control/catalog.ts";
import { submitTask } from "../src/control/task-ops.ts";
import type { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(60_000);
afterEach(runFixtureCleanups);

const own = authorityForAccount("alice");
const door = { provider: "mcp" as const, agentApiManagement: true, authority: own, delegated: false, sharedPlugins: false, rehearsal: false, wired: true };

test("eligibility: an MCP-provider run is eligible only with the Agent API management marker, and every other rule still applies", () => {
  expect(adminRefusal(door)).toBeNull();
  // A plain remote MCP run (no marker) stays delegated.
  expect(adminRefusal({ ...door, agentApiManagement: false })).toBe("delegated_run");
  // The marker never lifts another provider.
  for (const provider of ["agent", "a2a", "digital_twin"] as const) expect(adminRefusal({ ...door, provider })).toBe("delegated_run");
  expect(adminRefusal({ ...door, provider: "routine" })).toBe("scheduled_run");
  for (const provider of ["web", "workbench", "dingtalk", "connector"] as const) expect(adminRefusal({ ...door, provider, agentApiManagement: false })).toBeNull();
  // Delegation, requester != principal, shared group, rehearsal and wiring are all still evaluated.
  expect(adminRefusal({ ...door, delegated: true })).toBe("delegated_run");
  const other: RunAuthority = { principal: { kind: "account", accountId: "alice" }, requester: { kind: "account", accountId: "bob" } };
  expect(adminRefusal({ ...door, authority: other })).toBe("not_account_owner");
  expect(adminRefusal({ ...door, sharedPlugins: true })).toBe("shared_group_run");
  expect(adminRefusal({ ...door, rehearsal: true })).toBe("rehearsal");
  expect(adminRefusal({ ...door, wired: false })).toBe("unavailable");
});

const admission = (source: Record<string, unknown>) => ({
  source, agent: { ownerAccountId: randomUUID(), agentId: "a", revision: 1 }, input: "hi", policy: { revision: 1, catalogRevision: 1, actionIds: [] }, idempotencyKey: "k",
});
const mcpSource = { provider: "mcp", connectionScope: "mcp:u", conversationId: "mcp:u", messageId: "m" };

test("source schema: the marker is additive, strict, and only valid on an MCP-provider source", () => {
  const plain = validateAdmission(admission(mcpSource), { allowEmptyPolicy: true });
  expect(plain.source.agentApi).toBeUndefined();
  expect(plain.admission).not.toContain("agentApi"); // an ordinary run keeps its admission identity (replays across an upgrade still match)
  const marked = validateAdmission(admission({ ...mcpSource, agentApi: { management: true } }), { allowEmptyPolicy: true });
  expect(marked.source.agentApi).toEqual({ management: true });
  expect(marked.admission).not.toBe(plain.admission); // replaying a key in the other mode is a conflict, never a silent upgrade
  for (const bad of [{ management: false }, { management: "yes" }, {}, { management: true, extra: 1 }, true]) {
    expect(() => validateAdmission(admission({ ...mcpSource, agentApi: bad }), { allowEmptyPolicy: true })).toThrow();
  }
  for (const provider of ["web", "agent", "a2a", "routine"]) {
    expect(() => validateAdmission(admission({ ...mcpSource, provider, agentApi: { management: true } }), { allowEmptyPolicy: true })).toThrow();
  }
});

function fakes(entry: unknown = null) {
  const created: Array<{ provider: unknown; options: unknown }> = [];
  const service = {
    mcpEntry: () => entry,
    mcpEntryUsable: () => ({ ok: true }),
    createTask: async (_user: string, _input: unknown, provider: unknown, options: unknown) => { created.push({ provider, options }); return { request: { requestId: "r" } }; },
  } as unknown as PersonalToolsService;
  const agents = { get: () => ({ kind: "local", revision: 1 }), getPublic: () => null } as never;
  return { service, agents, created };
}
const args = { ref: { ownerAccountId: "alice", agentId: "a" }, input: "hi", idempotencyKey: "k", uploads: [] };

test("submitTask: the marker is requested only by the Agent API door and only a management-preset credential gets it", async () => {
  const ok = fakes();
  await submitTask(ok.service, ok.agents, { userId: "alice", preset: "management" }, { ...args, management: true });
  expect(ok.created).toEqual([{ provider: "mcp", options: { agentApi: { management: true } } }]);
  const withConversation = fakes();
  await submitTask(withConversation.service, withConversation.agents, { userId: "alice", preset: "management" }, { ...args, management: true, conversation: "c1" });
  expect(withConversation.created[0]!.options).toEqual({ conversation: "c1", agentApi: { management: true } });
  // Flag absent or false (remote MCP submit_task never passes it): no marker at all.
  for (const extra of [{}, { management: false }]) {
    const plain = fakes();
    await submitTask(plain.service, plain.agents, { userId: "alice", preset: "management" }, { ...args, ...extra });
    expect(plain.created).toEqual([{ provider: "mcp", options: undefined }]);
  }
  // Usage preset, no preset, anonymous and guest callers are refused rather than silently downgraded.
  for (const caller of [{ userId: "alice", preset: "usage" as const }, { userId: "alice" }, { userId: "alice", preset: "management" as const, anonymous: true }, { userId: "alice", preset: "management" as const, guest: true }]) {
    const f = fakes();
    const error = await submitTask(f.service, f.agents, caller, { ...args, management: true }).catch(e => e);
    expect([error instanceof McpToolError, error.code]).toEqual([true, "scope_required"]);
    expect(f.created).toEqual([]);
  }
});

test("submitTask: a published-entry call refuses management like it refuses conversation", async () => {
  const entry = { audience: "public", anonymousExecution: false, agentRevision: 1, ownerAccountId: "carol" };
  const f = fakes(entry);
  const error = await submitTask(f.service, f.agents, { userId: "alice", preset: "management" }, { ...args, ref: { ownerAccountId: "carol", agentId: "a" }, management: true }).catch(e => e);
  expect([error.code, /management is not supported/.test(error.message)]).toEqual(["invalid_arguments", true]);
  expect(f.created).toEqual([]);
});

const durableSource = (root: string, id: string): Record<string, unknown> => {
  const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
  try { return JSON.parse((db.query("SELECT source_json FROM personal_requests WHERE request_id=?").get(id) as { source_json: string }).source_json); } finally { db.close(); }
};

test("POST /runs management: marker on a management key's run, refusals for a usage key and bad types, none on remote MCP submit_task", async () => {
  const f = await setup();
  // Non-boolean: invalid_request.
  for (const management of ["true", 1, null, {}]) {
    const refused = await f.run("MARK-OK", { management });
    expect([management, refused.status, refused.body.code]).toEqual([management, 400, "invalid_request"]);
  }
  // Usage preset with the flag: scope_required, nothing admitted; without the flag it still runs.
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  const denied = await f.api(usage.token, "POST", "/runs", { agent: f.agent, input: "MARK-OK", idempotencyKey: randomUUID(), management: true });
  expect([denied.status, denied.body.code]).toEqual([403, "scope_required"]);
  const usagePlain = await f.api(usage.token, "POST", "/runs", { agent: f.agent, input: "MARK-OK", idempotencyKey: randomUUID(), management: false });
  expect(usagePlain.status).toBe(201);
  expect(durableSource(f.paths.root, usagePlain.body.run.taskId).agentApi).toBeUndefined();
  // Management key: flag absent -> no marker; flag true -> marker, recorded by the server.
  const absent = await f.run("MARK-OK");
  expect(durableSource(f.paths.root, absent.body.run.taskId).agentApi).toBeUndefined();
  const key = randomUUID();
  const on = await f.run("MARK-OK", { management: true }, key);
  expect(on.status).toBe(201);
  expect(durableSource(f.paths.root, on.body.run.taskId)).toMatchObject({ provider: "mcp", agentApi: { management: true } });
  // The public view never carries the marker, and the same key without the flag is a conflict, not a replay.
  expect(JSON.stringify(on.body)).not.toContain("agentApi");
  expect((await f.run("MARK-OK", { management: true }, key)).body.run.taskId).toBe(on.body.run.taskId);
  expect((await f.run("MARK-OK", {}, key)).status).toBe(409);
  // A remote MCP submit_task run never gets the marker, whatever it sends.
  const viaMcp = await f.call(f.token, "submit_task", { agent: f.agent, input: "MARK-OK", idempotencyKey: randomUUID() });
  expect(durableSource(f.paths.root, viaMcp.payload.taskId).agentApi).toBeUndefined();
});
