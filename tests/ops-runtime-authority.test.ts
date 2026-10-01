import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { OpsAdmin } from "../src/ops/ops-admin.ts";
import { OpsExecutionAuthority } from "../src/ops/runtime-authority.ts";
import { prepareRemoteExecutionBinding } from "../../flyclaw-runtime/agent-core/src/in-process/remote-execution.ts";
import { evaluateRemoteExecutionPreflight } from "../../flyclaw-runtime/agent-core/src/tool-execution/remote-exec-preflight.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-ops-authority-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(join(root, "credentials.json"));
  let time = Date.now() + 1000;
  const now = () => time;
  const operatorId = "console:owner";
  const admin = new OpsAdmin({ registry, credentials, operatorId, now });
  const agent = registry.createAgent({ displayName: "Remote", modelId: "fixture:model", capabilityPacks: ["exec"] });
  const board = admin.boards.createBoard({ displayName: "Isolated ops" });
  const slot = admin.boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  const targets = registry.executionTargets();
  for (const targetId of ["host-a", "host-b"]) {
    targets.createTarget({ targetId, displayName: targetId, transport: "ssh", host: "fixture.invalid", user: "test",
      credentialRef: "credential:PRIVATE_CREDENTIAL_REF", knownHostsRef: "hosts:PRIVATE_HOSTS_REF", defaultCwd: "/srv", enforcement: "supervised", pathScopes: ["/srv"] });
    targets.bind({ agentId: agent.agentId, targetId });
  }
  const input = { boardId: board.boardId, agentId: agent.agentId, expectedBindingEpoch: slot.bindingEpoch,
    expectedAgentRevision: agent.revision, clientRequestId: "request-a", prompt: "Inspect the service",
    targets: [{ targetId: "host-a", configVersion: 1 }], grant: { mode: "full_control" as const, durationMs: 60_000 } };
  let task = admin.admit(input).task;
  const authority = new OpsExecutionAuthority({ registry, operatorId, now });
  const binding = authority.bindingForTask(task.taskId);
  const bindRun = () => {
    const tasks = registry.opsTasks(now);
    task = tasks.reserveDispatch({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision, source: "runtime", submissionId: "submission-a" });
    task = tasks.attachRun({ taskId: task.taskId, scope: task.scope, expectedRevision: task.revision, source: "runtime", submissionId: "submission-a", runId: "run-a", sessionId: "session-a" });
  };
  const check = (target = "host-a") => evaluateRemoteExecutionPreflight({ binding: prepareRemoteExecutionBinding(binding), services: authority,
    now: time, call: { callId: "call-a", toolId: "remote.exec", operation: "exec", targetId: target, arguments: { target, command: "test-command" } } });
  return { registry, admin, agent, board, slot, targets, input, authority, binding, bindRun, check, now,
    task: () => registry.opsTasks(now).get(task.taskId)!, setNow: (value: number) => { time = value; } };
}

test("binding is derived from the scoped durable task, not client identity or all Agent context", async () => {
  const f = fixture();
  expect(f.binding).toMatchObject({ source_provider: "board", subject_id: f.agent.agentId,
    subject_revision: 1, task_id: f.task().taskId, installation_id: f.slot.installationId, operator_id: "console:owner",
    target_versions: [{ targetId: "host-a", configVersion: 1 }, { targetId: "host-b", configVersion: 1 }] });
  expect(JSON.stringify(f.binding)).not.toMatch(/PRIVATE_|prompt|instructions|workspace|credential/i);
  expect(await f.check()).toMatchObject({ status: "denied", reasonCode: "task_inactive" });
  f.bindRun();
  expect(await f.check()).toMatchObject({ status: "allow" });
  expect(await f.check("host-b")).toMatchObject({ status: "authorization_required", missingScope: { targetIds: [{ targetId: "host-b", configVersion: 1 }] } });
  const facts = f.authority.resolveAuthority(f.binding, "host-a");
  expect(JSON.stringify(facts)).not.toMatch(/PRIVATE_|credentialRef|knownHostsRef|instructions/);
});

test("fresh authority reads see narrowing and revocation without replacing the binding", async () => {
  const f = fixture(); f.bindRun();
  const before = await f.check();
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: f.task().taskId }).grants[0]!;
  f.admin.narrowGrant({ boardId: f.board.boardId, taskId: f.task().taskId, grantId: grant.grantId, expectedGrantRevision: grant.revision,
    restriction: { expiresAt: f.now() + 30_000 } });
  const after = await f.check();
  expect(before.status).toBe("allow"); expect(after.status).toBe("allow");
  if (before.status === "allow" && after.status === "allow") expect(after.proofDigest).not.toBe(before.proofDigest);
  f.admin.revokeGrant({ boardId: f.board.boardId, taskId: f.task().taskId, expectedRevision: f.task().revision,
    grantId: grant.grantId, expectedGrantRevision: 2, mode: "revoke_only" });
  expect(await f.check()).toMatchObject({ status: "denied", reasonCode: "grant_revoked" });
});

for (const mutation of ["unassign", "target_version", "disable_agent", "remove_exec", "unbind", "cancel", "expire"] as const) {
  test(`current ${mutation} blocks the next call without cached authority`, async () => {
    const f = fixture(); f.bindRun(); expect((await f.check()).status).toBe("allow");
    if (mutation === "unassign") { const b = f.targets.bindingFor(f.agent.agentId, "host-a")!; f.targets.unbind(b.bindingId, b.revision); }
    if (mutation === "target_version") f.targets.updateTarget("host-a", 1, { displayName: "Changed" });
    if (mutation === "disable_agent") f.registry.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
    if (mutation === "remove_exec") f.registry.updateAgent(f.agent.agentId, f.agent.revision, { capabilityPacks: ["assistant"] });
    if (mutation === "unbind") f.admin.boards.unbindAgent({ boardId: f.board.boardId, agentId: f.agent.agentId, expectedRevision: f.slot.revision });
    if (mutation === "cancel") f.admin.cancel({ boardId: f.board.boardId, taskId: f.task().taskId, expectedRevision: f.task().revision });
    if (mutation === "expire") f.setNow(f.now() + 60_000);
    expect((await f.check()).status).toBe("denied");
  });
}

test("a frozen Agent revision stays pinned while current capability revocation remains effective", async () => {
  const f = fixture(); f.bindRun();
  f.registry.updateAgent(f.agent.agentId, 1, { displayName: "Renamed" });
  expect(f.binding.subject_revision).toBe(1);
  expect((await f.check()).status).toBe("allow");
});

test("foreign operators, tasks and forged admission target/version identities get no authority", () => {
  const f = fixture(); f.bindRun();
  const stranger = new OpsExecutionAuthority({ registry: f.registry, operatorId: "other", now: f.now });
  expect(() => stranger.bindingForTask(f.task().taskId)).toThrow("ops_execution_unavailable");
  expect(stranger.resolveAuthority(f.binding, "host-a")).toBeNull();
  for (const patch of [{ subject_revision: 99 }, { operator_id: "other" }, { source_provider: "chat" },
    { installation_id: "other" }, { binding_epoch: 99 }, { target_versions: [{ targetId: "host-a", configVersion: 2 }] },
    { target_versions: [{ targetId: "host-a", configVersion: 1 }] }]) {
    expect(f.authority.resolveAuthority({ ...f.binding, ...patch }, "host-a")).toBeNull();
  }
  const other = f.admin.admit({ ...f.input, clientRequestId: "request-b" }).task;
  expect(f.authority.resolveAuthority({ ...f.binding, task_id: other.taskId }, "host-a")).toBeNull();
});

test("ungranted and cancelled tasks cannot mint a new dispatch binding", () => {
  const f = fixture();
  const { grant: _grant, ...input } = f.input;
  const waiting = f.admin.admit({ ...input, clientRequestId: "waiting" }).task;
  expect(() => f.authority.bindingForTask(waiting.taskId)).toThrow("ops_execution_unavailable");
  f.admin.cancel({ boardId: f.board.boardId, taskId: f.task().taskId, expectedRevision: f.task().revision });
  expect(() => f.authority.bindingForTask(f.task().taskId)).toThrow("ops_execution_unavailable");
});
