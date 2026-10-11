import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { KnowLoomTenantReconciler } from "../src/knowledge/tenant-reconciler.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
const prefix = "/api/admin/v1/ops";
// The fixture boots the real console, which wires the execution worker, so the
// API truthfully advertises executionAvailable.
const flags = { schemaVersion: 1, executionAvailable: true, manualEffectApprovalAvailable: false };
// Synthetic, process-local fixtures only. Never read a user's key or credential store.
const key = generateKeyPairSync("ed25519");
const privateKey = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.from(value), length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
const hostBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(key.publicKey.export({ type: "spki", format: "der" }).subarray(-32))]);
const knownHosts = `synthetic.invalid ssh-ed25519 ${hostBlob.toString("base64")}\n`;
function profile(targetId = "host-a") {
  return { expectedConfigVersion: 0, targetId, displayName: "Synthetic host", transport: "ssh", host: "synthetic.invalid",
    user: "fixture", defaultCwd: "/srv", enforcement: "supervised", pathScopes: ["/srv"], privateKey, knownHosts };
}
function root() {
  const value = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-ops-api-")));
  cleanup.push(() => removeAccountTestRoot(value));
  return value;
}
type Call = (path: string, method?: string, body?: unknown, headers?: Record<string, string | null>) => Promise<Response>;
function caller(host: { origin: string }, defaults: Record<string, string>): Call {
  return (path, method = "GET", body, overrides = {}) => {
    const headers = new Headers({ origin: host.origin, "content-type": "application/json", ...defaults });
    for (const [name, value] of Object.entries(overrides)) value === null ? headers.delete(name) : headers.set(name, value);
    return fetch(host.origin + prefix + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
}
async function payload(response: Response, status = 200): Promise<any> {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  for (const secret of [privateKey.trim(), knownHosts.trim(), hostBlob.toString("base64"), "credentialRef", "knownHostsRef", "ssh-target:", "BEGIN PRIVATE KEY"]) {
    expect(text).not.toContain(secret);
  }
  const result = JSON.parse(text);
  expect(result).toMatchObject(flags);
  return result;
}
async function fixture() {
  const paths = resolvePaths(root(), {});
  const registry = Registry.open(paths.registryDb);
  cleanup.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["assistant", "exec"] });
  const runtimeCalls: string[] = [];
  const host = await startAdminConsole({ paths, port: 0, accountWorker: true, token: "synthetic-console-token",
    runtimeConfig: async method => { runtimeCalls.push(method); throw new Error("Runtime must not be called"); } });
  cleanup.push(() => host.stop());
  cleanup.push(() => { expect(runtimeCalls).toEqual([]); });
  return { paths, registry, agent, host, call: caller(host, { authorization: `Bearer ${host.token}` }) };
}
async function boardFixture() {
  const f = await fixture();
  const { board } = await payload(await f.call("/boards", "POST", { displayName: "Operations" }), 201);
  const base = `/boards/${board.boardId}`;
  const slot = `${base}/agents/${f.agent.agentId}`;
  const { binding } = await payload(await f.call(slot, "POST", { expectedRevision: null }));
  const input = { agentId: f.agent.agentId, expectedBindingEpoch: binding.bindingEpoch, expectedAgentRevision: f.agent.revision,
    clientRequestId: "request-1", prompt: "Inspect the service", targets: [] as Array<{ targetId: string; configVersion: number }> };
  return { ...f, board, binding, base, slot, input };
}
async function targetTaskFixture(grant = true) {
  const f = await boardFixture();
  await payload(await f.call("/targets", "POST", profile()), 201);
  await payload(await f.call(`/agents/${f.agent.agentId}/targets/host-a`, "POST", { expectedRevision: 0 }));
  const input = { ...f.input, targets: [{ targetId: "host-a", configVersion: 1 }],
    ...(grant ? { grant: { mode: "full_control", durationMs: 60_000 } } : {}) };
  const { task } = await payload(await f.call(`${f.base}/tasks`, "POST", input), 201);
  return { ...f, input, task, taskPath: `${f.base}/tasks/${task.taskId}` };
}

test("ops mounts after bearer, Origin and JSON gates", async () => {
  const f = await fixture();
  expect((await f.call("/boards", "GET", undefined, { authorization: null })).status).toBe(401);
  expect((await f.call("/boards", "POST", { displayName: "Denied" }, { authorization: "Bearer forged" })).status).toBe(401);
  for (const origin of [null, "http://evil.invalid"]) {
    expect((await f.call("/boards", "POST", { displayName: "Denied" }, { origin })).status).toBe(403);
  }
  expect((await f.call("/boards", "POST", {}, { "content-type": "text/plain" })).status).toBe(415);
  expect((await payload(await f.call("/boards"))).boards).toEqual([]);
  expect((await payload(await f.call("/targets"))).targets).toEqual([]);
});

test("board creation, retained bindings, composer and CAS use real DTOs", async () => {
  const f = await boardFixture();
  expect(f.board).toMatchObject({ provider: "board", revision: 1 });
  expect((await payload(await f.call("/boards"))).boards).toEqual([f.board]);
  expect(await payload(await f.call(f.base))).toMatchObject({ board: f.board, bindings: [f.binding] });
  expect(await payload(await f.call(`${f.slot}/composer`))).toMatchObject({ board: f.board, binding: f.binding,
    agent: { agentId: f.agent.agentId, revision: f.agent.revision }, targets: [] });
  await payload(await f.call(f.slot, "POST", { expectedRevision: null }), 409);
  await payload(await f.call(f.slot, "DELETE", { expectedRevision: 99 }), 409);
  const { binding: unbound } = await payload(await f.call(f.slot, "DELETE", { expectedRevision: f.binding.revision }));
  expect(unbound.enabled).toBe(false);
  const { binding: rebound } = await payload(await f.call(f.slot, "POST", { expectedRevision: unbound.revision }));
  expect(rebound.installationId).toBe(f.binding.installationId);
  expect(rebound.bindingEpoch).toBeGreaterThan(f.binding.bindingEpoch);
});

test("target configuration and assignment CAS return public projections including tombstones", async () => {
  const f = await fixture();
  const { target } = await payload(await f.call("/targets", "POST", profile()), 201);
  expect(target).toMatchObject({ configVersion: 1, credentialStatus: "configured", attestationStatus: "n/a" });
  expect((await payload(await f.call("/targets/host-a"))).target).toEqual(target);
  expect((await payload(await f.call("/targets"))).targets).toEqual([target]);
  await payload(await f.call("/targets", "POST", profile()), 409);
  await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 9, displayName: "Changed" }), 409);
  const { target: updated } = await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 1, displayName: "Changed", privateKey, knownHosts }));
  expect(updated.configVersion).toBe(2);
  expect((await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 2, displayName: "Changed" }))).target.configVersion).toBe(2);
  const pair = `/agents/${f.agent.agentId}/targets/host-a`;
  const { binding } = await payload(await f.call(pair, "POST", { expectedRevision: 0 }));
  await payload(await f.call(pair, "POST", { expectedRevision: 0 }), 409);
  expect((await payload(await f.call(`/agents/${f.agent.agentId}/targets`))).bindings).toEqual([binding]);
  await payload(await f.call(pair, "DELETE", { expectedRevision: 2 }), 409);
  const { binding: removed } = await payload(await f.call(pair, "DELETE", { expectedRevision: 1 }));
  expect(removed.unboundAt).not.toBeNull();
  expect((await payload(await f.call(`/agents/${f.agent.agentId}/targets`))).bindings).toEqual([removed]);
  const { binding: rebound } = await payload(await f.call(pair, "POST", { expectedRevision: removed.revision }));
  expect(rebound.bindingId).toBe(binding.bindingId);
  await payload(await f.call("/targets/host-a", "DELETE", { expectedConfigVersion: 1 }), 409);
  const { target: retired } = await payload(await f.call("/targets/host-a", "DELETE", { expectedConfigVersion: 2 }));
  expect(retired.configVersion).toBe(3);
  expect(retired.retiredAt).not.toBeNull();
  await payload(await f.call("/targets/host-a"), 404);
  expect((await payload(await f.call("/targets?includeRetired=true"))).targets).toEqual([retired]);
  expect((await payload(await f.call("/targets/host-a?includeRetired=true"))).target).toEqual(retired);
  expect((await payload(await f.call("/targets", "POST", { ...profile(), expectedConfigVersion: 3 }), 201)).target.configVersion).toBe(4);
});

test("explicit login test uses only the selected account key and current machine version", async () => {
  const f = await fixture();
  await payload(await f.call("/targets", "POST", profile()), 201);
  const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: any, options: any) => {
    expect(argv[0]).toBe("/usr/bin/ssh");
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("IdentityAgent=none");
    expect(argv).toContain("PreferredAuthentications=publickey");
    expect(argv.at(-1)).toContain("true");
    expect(options.env).not.toHaveProperty("SSH_AUTH_SOCK");
    return { stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }),
      exited: Promise.resolve(0), kill() {} } as any;
  }) as typeof Bun.spawn);
  try {
    const result = await payload(await f.call("/targets/host-a/test-login", "POST", { expectedConfigVersion: 1 }));
    expect(result.login).toMatchObject({ targetId: "host-a", configVersion: 1, status: "connected" });
    expect(spawn).toHaveBeenCalledTimes(1);
    const saved = await payload(await f.call("/targets/test-logins"));
    expect(saved.logins).toEqual([result.login]);
    await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 1, displayName: "Renamed" }));
    expect((await payload(await f.call("/targets/test-logins"))).logins).toEqual([]);
    await payload(await f.call("/targets/host-a/test-login", "POST", { expectedConfigVersion: 9 }), 409);
    await payload(await f.call("/targets/other/test-login", "POST", { expectedConfigVersion: 1 }), 404);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally { spawn.mockRestore(); }
});

test("failed login hides SSH diagnostics and concurrent configuration changes invalidate results", async () => {
  const f = await fixture();
  await payload(await f.call("/targets", "POST", profile()), 201);
  let finish!: (code: number) => void, nextSpawn: (() => void) | null = null;
  let code: number | Promise<number> = 255;
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
    nextSpawn?.();
    return { stdout: new ReadableStream({ start(c) { c.close(); } }),
      stderr: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(privateKey + f.paths.root)); c.close(); } }),
      exited: Promise.resolve(code), kill() {} } as any;
  }) as typeof Bun.spawn);
  try {
    const failed = await payload(await f.call("/targets/host-a/test-login", "POST", { expectedConfigVersion: 1 }));
    expect(failed.login.status).toBe("failed"); expect(JSON.stringify(failed)).not.toContain(f.paths.root);
    code = new Promise<number>(resolve => { finish = resolve; });
    const dispatched = new Promise<void>(resolve => { nextSpawn = resolve; });
    const pending = f.call("/targets/host-a/test-login", "POST", { expectedConfigVersion: 1 });
    await dispatched;
    await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 1, displayName: "Changed" }));
    finish(0); await payload(await pending, 409);
  } finally { spawn.mockRestore(); }
});

test("empty-target admission is durable, idempotent, paged, cancellable and retryable without dispatch", async () => {
  const f = await boardFixture();
  expect(await payload(await f.call(`${f.base}/tasks`))).toMatchObject({ items: [], nextCursor: null });
  expect(await payload(await f.call(`${f.base}/tasks/lookup`, "POST", f.input))).toMatchObject({ task: null });
  const accepted = await payload(await f.call(`${f.base}/tasks`, "POST", f.input), 201);
  const task = accepted.task, path = `${f.base}/tasks/${task.taskId}`;
  expect(accepted.duplicate).toBe(false);
  expect(task).toMatchObject({ status: "queued", revision: 1, runId: null, sessionId: null, dispatch: null, result: null, grantId: null,
    scope: { operatorId: "console-owner", boardId: f.board.boardId }, delivery: { state: "not_requested" } });
  expect(await payload(await f.call(`${f.base}/tasks`, "POST", f.input))).toMatchObject({ task, duplicate: true });
  expect((await payload(await f.call(`${f.base}/tasks/lookup`, "POST", f.input))).task).toEqual(task);
  await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, prompt: "Changed" }), 409);
  await payload(await f.call(`${path}/retry`, "POST", { ...f.input, clientRequestId: "retry" }), 409);
  await payload(await f.call(`${path}/cancel`, "POST", { expectedRevision: 9 }), 409);
  const { task: cancelled } = await payload(await f.call(`${path}/cancel`, "POST", { expectedRevision: task.revision }));
  expect(cancelled).toMatchObject({ status: "cancelled", runId: null, dispatch: null, terminalOrigin: { kind: "never_dispatched" } });
  expect((await payload(await f.call(`${path}/cancel`, "POST", { expectedRevision: cancelled.revision }))).task).toEqual(cancelled);
  const retried = await payload(await f.call(`${path}/retry`, "POST", { ...f.input, clientRequestId: "retry" }), 201);
  expect(retried.task).toMatchObject({ retryOfTaskId: task.taskId, status: "queued", dispatch: null });
  expect(retried.task.taskId).not.toBe(task.taskId);
  expect((await payload(await f.call(`${path}/retry`, "POST", { ...f.input, clientRequestId: "retry" }))).duplicate).toBe(true);
  const first = await payload(await f.call(`${f.base}/tasks?limit=1`));
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeNumber();
  expect((await payload(await f.call(`${f.base}/tasks?after=${first.nextCursor}&limit=1`))).items).toHaveLength(1);
  const detail = await payload(await f.call(path + "?limit=1"));
  expect(detail).toMatchObject({ task: cancelled, pendingAction: null, grants: [], grantAudit: [] });
  expect(detail.events.items).toHaveLength(1);
  const reopened = await startAdminConsole({ paths: f.paths, port: 0, accountWorker: true, token: "second-synthetic-token" });
  cleanup.push(() => reopened.stop());
  const read = caller(reopened, { authorization: `Bearer ${reopened.token}` });
  expect((await payload(await read(path))).task).toEqual(cancelled);
});

test("finite grants are distinct from notification state and support CAS narrowing and revocation", async () => {
  const f = await targetTaskFixture();
  const detail = await payload(await f.call(f.taskPath));
  const grant = detail.grants[0];
  expect(f.task).toMatchObject({ status: "queued", runId: null, dispatch: null, result: null, delivery: { state: "not_requested" } });
  expect(grant).toMatchObject({ revision: 1, grantee: { operatorId: "console-owner" }, issuer: { operatorId: "console-owner", surface: "console" },
    scope: { targetIds: [{ targetId: "host-a", configVersion: 1 }], sideEffectCeiling: "mutating" } });
  expect(grant.scope.operationKinds).toContain("exec");
  expect(grant.expiresAt - grant.issuedAt).toBeGreaterThan(0);
  expect(grant.expiresAt - grant.issuedAt).toBeLessThanOrEqual(60_000);
  const restriction = { scope: { ...grant.scope, operationKinds: ["handle_read"], sideEffectCeiling: "read_only" } };
  const { grant: narrowed } = await payload(await f.call(`${f.taskPath}/grant/narrow`, "POST", { grantId: grant.grantId, expectedGrantRevision: 1, restriction }));
  expect(narrowed.revision).toBe(2);
  expect(narrowed.scope.operationKinds).not.toContain("exec");
  await payload(await f.call(`${f.taskPath}/grant/narrow`, "POST", { grantId: grant.grantId, expectedGrantRevision: 1, restriction }), 409);
  await payload(await f.call(`${f.taskPath}/grant/narrow`, "POST", { grantId: grant.grantId, expectedGrantRevision: 2, restriction: { scope: grant.scope } }), 403);
  const revoked = await payload(await f.call(`${f.taskPath}/grant/revoke`, "POST", { grantId: grant.grantId, expectedGrantRevision: 2,
    expectedRevision: f.task.revision, mode: "revoke_only" }));
  expect(revoked.grant.revokedAt).not.toBeNull();
  expect(revoked.task.status).toBe("queued");
  const cancelled = await payload(await f.call(`${f.taskPath}/grant/revoke`, "POST", { grantId: grant.grantId,
    expectedGrantRevision: revoked.grant.revision, expectedRevision: revoked.task.revision, mode: "revoke_and_cancel" }));
  expect(cancelled.task.status).toBe("cancelled");
});

test("pending grant issue requires explicit action and finite choice, with no manual effect approval", async () => {
  const f = await targetTaskFixture(false);
  const detail = await payload(await f.call(f.taskPath));
  expect(f.task).toMatchObject({ status: "waiting", grantId: null, runId: null, dispatch: null });
  expect(detail.pendingAction.kind).toBe("grant");
  const issue = { expectedRevision: f.task.revision, choice: { mode: "full_control", expiresAt: Date.now() + 60_000 },
    pendingAction: { actionId: detail.pendingAction.actionId, expectedRevision: detail.pendingAction.revision } };
  await payload(await f.call(`${f.taskPath}/grant`, "POST", { ...issue, pendingAction: undefined }), 409);
  const issued = await payload(await f.call(`${f.taskPath}/grant`, "POST", issue));
  expect(issued.task.grantId).toBe(issued.grant.grantId);
  expect(issued.task).toMatchObject({ status: "queued", pendingActionId: null, dispatch: null });
  await payload(await f.call(`${f.taskPath}/grant`, "POST", issue), 409);
  const reissued = await payload(await f.call(`${f.taskPath}/grant`, "POST", { expectedRevision: issued.task.revision,
    choice: { mode: "full_control", durationMs: 30_000 }, supersedes: { grantId: issued.grant.grantId, expectedRevision: 1 } }));
  expect(reissued.grant.supersedes).toBe(issued.grant.grantId);
  for (const action of ["approve", "approval", "approve-effect", "answer", "dispatch", "run", "complete"]) {
    await payload(await f.call(`${f.taskPath}/${action}`, "POST", {}), 404);
  }
});

test("strict DTOs reject authority, URL identities, sensitive extras and invalid grant choices", async () => {
  const f = await boardFixture();
  for (const extra of ["operatorId", "accountId", "root", "boardId", "taskId", "scope", "grantee", "issuer", "snapshot", "runId", "notifications", "privateKey", "credentialRef"]) {
    await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, [extra]: extra === "boardId" ? f.board.boardId : "injected" }), 400);
  }
  for (const grant of [{ mode: "full_control" }, { mode: "full_control", durationMs: 0 }, { mode: "full_control", expiresAt: null },
    { mode: "full_control", durationMs: 1, expiresAt: 1 }, { mode: "full_control", durationMs: 60_000, issuer: {} }]) {
    await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, grant }), 400);
  }
  await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, grant: { mode: "full_control", durationMs: 1000 } }), 403);
  for (const body of [null, [], {}, { ...f.input, prompt: " " }, { ...f.input, prompt: "x".repeat(32_769) },
    { ...f.input, targets: [{ targetId: "a", configVersion: 1 }, { targetId: "a", configVersion: 1 }] }]) {
    await payload(await f.call(`${f.base}/tasks`, "POST", body), 400);
  }
  for (const extra of ["credentialRef", "knownHostsRef", "operatorId", "identityFile", "enforcementAttestation", "scope"]) {
    await payload(await f.call("/targets", "POST", { ...profile(), [extra]: "/private/synthetic-secret" }), 400);
  }
  await payload(await f.call("/targets", "POST", { ...profile(), privateKey: "/private/synthetic-secret" }), 400);
  await payload(await f.call(f.slot, "POST", { expectedRevision: 1, agentId: f.agent.agentId }), 400);
  expect((await payload(await f.call(`${f.base}/tasks`))).items).toEqual([]);
  expect((await payload(await f.call("/targets"))).targets).toEqual([]);
});

test("task controls reject mismatched URL IDs and nested authority without changing durable state", async () => {
  const f = await targetTaskFixture();
  const original = await payload(await f.call(f.taskPath));
  const grant = original.grants[0];
  const controls: Array<[string, Record<string, unknown>]> = [
    ["cancel", { expectedRevision: f.task.revision }],
    ["grant", { expectedRevision: f.task.revision, choice: { mode: "full_control", durationMs: 1000 },
      supersedes: { grantId: grant.grantId, expectedRevision: grant.revision } }],
    ["grant/narrow", { grantId: grant.grantId, expectedGrantRevision: grant.revision, restriction: { expiresAt: grant.expiresAt - 1 } }],
    ["grant/revoke", { grantId: grant.grantId, expectedGrantRevision: grant.revision, expectedRevision: f.task.revision, mode: "revoke_only" }],
    ["retry", { ...f.input, clientRequestId: "retry" }],
  ];
  for (const [action, input] of controls) {
    for (const extra of [{ boardId: f.board.boardId }, { taskId: "foreign-task" }, { operatorId: "foreign-owner" },
      { issuer: { operatorId: "forged" } }, { grantee: {} }, { scope: {} }, { privateKey }, { predecessorTaskId: f.task.taskId }]) {
      await payload(await f.call(`${f.taskPath}/${action}`, "POST", { ...input, ...extra }), 400);
    }
  }
  await payload(await f.call(`${f.taskPath}/grant/narrow`, "POST", { grantId: grant.grantId, expectedGrantRevision: 1,
    restriction: { expiresAt: grant.expiresAt - 1, issuer: {} } }), 400);
  await payload(await f.call(`${f.taskPath}/grant`, "POST", { expectedRevision: f.task.revision,
    choice: { mode: "full_control", durationMs: 1000 }, supersedes: { grantId: grant.grantId, expectedRevision: 1, issuer: {} } }), 400);
  await payload(await f.call("/targets/host-a", "PATCH", { expectedConfigVersion: 1, targetId: "foreign-target" }), 400);
  await payload(await f.call(`/agents/${f.agent.agentId}/targets/host-a`, "DELETE", { expectedRevision: 1, bindingId: "foreign-binding" }), 400);
  expect(await payload(await f.call(f.taskPath))).toEqual(original);
});

test("admission preserves version, explicit selection and finite-expiry checks at HTTP boundary", async () => {
  const f = await targetTaskFixture();
  for (const change of [{ expectedBindingEpoch: 99 }, { expectedAgentRevision: 99 },
    { targets: [{ targetId: "host-a", configVersion: 99 }] }, { grant: { mode: "full_control", expiresAt: 1 } }]) {
    await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, clientRequestId: "new", ...change }), 409);
  }
  await payload(await f.call(`${f.base}/tasks`, "POST", { ...f.input, clientRequestId: "new", targets: [{ targetId: "unassigned", configVersion: 1 }] }), 403);
  await payload(await f.call(`${f.base}/tasks/lookup`, "POST", { ...f.input, prompt: "changed" }), 409);
  expect((await payload(await f.call(`${f.base}/tasks`))).items).toEqual([f.task]);
});

test("closed routing rejects duplicate/unknown queries, malformed JSON and methods without leaking errors", async () => {
  const f = await boardFixture();
  for (const path of ["/boards?root=/private/secret", "/targets?includeRetired=true&includeRetired=false", "/targets?includeRetired=1",
    `${f.base}/tasks?limit=1&limit=2`, `${f.base}/tasks?after=0&after=1`, `${f.base}/tasks?limit=101`, `${f.base}/tasks?limit=`,
    `${f.base}/tasks?operatorId=other`, `${f.base}/tasks?limit=1e1`, `${f.base}?accountId=other`, "/boards/%ZZ"]) {
    await payload(await f.call(path), 400);
  }
  for (const path of ["", "/unknown", `${f.base}/tasks/unknown/action`, "/targets/host-a/test", "/targets/host-a/attest"]) {
    await payload(await f.call(path, "POST", {}), 404);
  }
  await payload(await f.call("/boards", "PUT", {}), 405);
  await payload(await f.call(`${f.base}/tasks/lookup`, "GET"), 405);
  expect((await f.call("/targets", "HEAD")).status).toBe(405);
  for (const header of ["x-voxloom-account-id", "x-voxloom-operator-id", "x-operator-id", "x-voxloom-root",
    "operatorId", "x-voxloom-operatorId", "x-voxloom-user-id", "x-tenant-id", "x-issuer", "x-scope"]) {
    await payload(await f.call("/boards", "GET", undefined, { [header]: "forged" }), 400);
  }
  const bad = await fetch(f.host.origin + prefix + "/boards", { method: "POST", headers: { authorization: `Bearer ${f.host.token}`,
    origin: f.host.origin, "content-type": "application/json" }, body: '{"displayName":"/private/synthetic-secret",' });
  expect(await payload(bad, 400)).toMatchObject({ code: "invalid_request", message: "One or more fields are invalid." });
  const oversized = await f.call("/boards", "POST", { displayName: "x".repeat(128 * 1024) });
  expect(oversized.status).toBe(413);
  const unknownBoard = await payload(await f.call("/boards/00000000-0000-4000-8000-000000000000"), 404);
  expect(unknownBoard.message).toBe("Item not found.");
});

test("actual credential IO failures return static errors, not filesystem paths or secret material", async () => {
  const f = await fixture();
  mkdirSync(f.paths.credentialsFile); // An unusable vault in this test's otherwise empty root.
  for (const [path, input] of [["/boards", { displayName: "Board" }], ["/targets", profile()]] as const) {
    const failure = await payload(await f.call(path, "POST", input), 400);
    expect(failure).toEqual({ ...flags, code: "request_failed", message: "The request could not be completed." });
    expect(JSON.stringify(failure)).not.toContain(f.paths.root);
  }
  expect((await payload(await f.call("/boards"))).boards).toEqual([]);
  expect((await payload(await f.call("/targets"))).targets).toEqual([]);
});

test("cookie accounts proxy to isolated roots; forged headers, bodies and foreign IDs cannot cross tenants", async () => {
  // Disable only optional background supervision: this suite must make loopback API calls only.
  const reconcile = spyOn(KnowLoomTenantReconciler.prototype, "reconcile").mockResolvedValue();
  cleanup.push(() => reconcile.mockRestore());
  const a = await fixture(), b = await fixture();
  const platformPaths = resolvePaths(root(), {}), registry = Registry.open(platformPaths.registryDb);
  cleanup.push(() => registry.close());
  const accounts = registry.accounts(), invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ invitationCode: invitation.code, username: "alice", password: "Synthetic-password-123" });
  const bob = await accounts.register({ invitationCode: invitation.code, username: "bobby", password: "Synthetic-password-123" });
  const leaves = new Map([[alice.user.userId, a.host], [bob.user.userId, b.host]]);
  const parent = await startAdminConsole({ paths: platformPaths, port: 0, token: "platform-synthetic-token",
    accountWorkers: { ensure: async id => leaves.get(id)!, reconcile: async () => {}, close: async () => {} } });
  cleanup.push(() => parent.stop());
  const callA = caller(parent, { cookie: `voxloom_session=${alice.sessionToken}`, "x-voxloom-account-id": alice.user.userId });
  const callB = caller(parent, { cookie: `voxloom_session=${bob.sessionToken}`, "x-voxloom-account-id": bob.user.userId });
  expect((await callA("/boards", "GET", undefined, { authorization: "Bearer forged" })).status).toBe(401);
  expect((await callA("/boards", "GET", undefined, { "x-voxloom-account-id": bob.user.userId })).status).toBe(409);
  expect((await callA("/boards", "GET", undefined, { "x-voxloom-account-id": null })).status).toBe(409);
  for (const origin of [null, "http://evil.invalid"]) expect((await callA("/boards", "POST", { displayName: "Denied" }, { origin })).status).toBe(403);
  const { board } = await payload(await callA("/boards", "POST", { displayName: "Alice board" }), 201);
  const base = `/boards/${board.boardId}`;
  const { binding } = await payload(await callA(`${base}/agents/${a.agent.agentId}`, "POST", { expectedRevision: null }));
  const input = { agentId: a.agent.agentId, expectedBindingEpoch: binding.bindingEpoch, expectedAgentRevision: a.agent.revision,
    clientRequestId: "isolated", prompt: "Alice prompt", targets: [] };
  const { task } = await payload(await callA(`${base}/tasks`, "POST", input, { "x-operator-id": "bob", "x-voxloom-root": b.paths.root }), 201);
  expect(task.scope.operatorId).toBe("console-owner"); // Proxy discards untrusted identity headers.
  await payload(await callA("/targets", "POST", profile("alice-host")), 201);
  await payload(await callB("/targets", "POST", profile("bob-host")), 201);
  for (const [call, foreignTarget] of [[callA, "bob-host"], [callB, "alice-host"]] as const) {
    await payload(await call(`/targets/${foreignTarget}`), 404);
  }
  expect((await payload(await callB("/boards"))).boards).toEqual([]);
  for (const path of [base, `${base}/tasks`, `${base}/tasks/${task.taskId}`]) await payload(await callB(path), 404);
  await payload(await callB(`${base}/tasks/${task.taskId}/cancel`, "POST", { expectedRevision: task.revision }), 404);
  await payload(await callB(`${base}/tasks/lookup`, "POST", input), 404);
  await payload(await callB(`${base}/tasks`, "POST", { ...input, accountId: alice.user.userId }), 400);
  const { board: bobBoard } = await payload(await callB("/boards", "POST", { displayName: "Bob board" }), 201);
  await payload(await callB(`/boards/${bobBoard.boardId}/tasks/${task.taskId}`), 404);
  const { binding: bobBinding } = await payload(await callB(`/boards/${bobBoard.boardId}/agents/${b.agent.agentId}`, "POST", { expectedRevision: null }));
  const { task: bobTask } = await payload(await callB(`/boards/${bobBoard.boardId}/tasks`, "POST", { ...input, agentId: b.agent.agentId,
    expectedBindingEpoch: bobBinding.bindingEpoch, expectedAgentRevision: b.agent.revision, prompt: "Bob prompt" }), 201);
  await payload(await callA(`/boards/${bobBoard.boardId}/tasks/${bobTask.taskId}`), 404);
  expect((await payload(await callA(`${base}/tasks`))).items.map((item: any) => item.taskId)).toEqual([task.taskId]);
  expect((await payload(await caller(parent, { authorization: `Bearer ${parent.token}` })("/targets"))).targets).toEqual([]);
});

test("detail returns real owner action flags and the wired execution availability", async () => {
  // With an active finite grant the owner may cancel, re-issue, narrow and revoke.
  const granted = await targetTaskFixture(true);
  const withGrant = await payload(await granted.call(granted.taskPath));
  expect(withGrant.executionAvailable).toBe(true);
  expect(withGrant.actions).toEqual({ cancel: true, retry: false, issueGrant: true, narrowGrant: true, revokeGrant: true });
  // Without a grant there is nothing to narrow or revoke, but cancel and issue remain.
  const ungranted = await targetTaskFixture(false);
  const noGrant = await payload(await ungranted.call(ungranted.taskPath));
  expect(noGrant.actions).toEqual({ cancel: true, retry: false, issueGrant: true, narrowGrant: false, revokeGrant: false });
});
