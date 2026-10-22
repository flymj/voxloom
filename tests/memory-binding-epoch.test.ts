import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { Registry, REGISTRY_SCHEMA_VERSION, type RuntimeSessionRecord } from "../src/storage/registry.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function world() {
  const fixture = makeDispatchFixture();
  const first = fixture.bind("g1", "A", "Agent A");
  const other = fixture.bind("g2", "B", "Agent B");
  const installation = fixture.registry.findInstallation("dingtalk", "c1", "g1")!;
  return { ...fixture, root: dirname(fixture.registry.chatDatabase().filename), first, other, installation };
}
function session(scope: string): RuntimeSessionRecord {
  return { sessionScopeId: scope, createdInstructionRevision: 1, repositoryId: "repo", runtimeSessionId: `runtime:${scope}`,
    requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1,
    boundEpoch: 1, invalidatedAt: null };
}

test("A→B→A advances binding epoch twice and invalidates only exact foreground scopes", () => {
  const { registry, installation, other } = world();
  expect(installation.bindingEpoch).toBe(1);
  for (const suffix of [":foreground", ":foreground:alice", ":foreground:alice:x", ":foreground-extra", ":dream"]) {
    registry.recordRuntimeSession(session(installation.installationId + suffix));
  }
  const b = registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
  const a = registry.rebindInstallation(installation.installationId, installation.agentId, b.revision);
  expect(a.bindingEpoch).toBe(3);
  for (const suffix of [":foreground", ":foreground:alice", ":foreground:alice:x"]) {
    expect(registry.getRuntimeSession(installation.installationId + suffix)?.invalidatedAt).not.toBeNull();
  }
  for (const suffix of [":foreground-extra", ":dream"]) {
    expect(registry.getRuntimeSession(installation.installationId + suffix)?.invalidatedAt).toBeNull();
  }
  expect(registry.getForegroundBindingEpoch(installation.installationId + ":foreground:alice")).toBe(3);
});

test("unbind then bind advances epoch; instruction revision and reply mode do not", () => {
  const { registry, installation } = world();
  const agent = registry.getAgent(installation.agentId)!;
  registry.updateAgent(agent.agentId, agent.revision, { instructions: "new instructions" });
  const mode = registry.setInstallationReplyMode(installation.installationId, "adaptive", installation.revision);
  expect(mode.bindingEpoch).toBe(1);
  const unbound = registry.unbindInstallation(mode.installationId, mode.revision);
  const bound = registry.bindGroup("c1", "g1", installation.agentId, unbound.revision);
  expect(bound.bindingEpoch).toBe(2);
});

test("session replacement clears invalidation, records new epoch and retains generation CAS", () => {
  const { registry, installation, other } = world();
  const original = session(installation.installationId + ":foreground:alice");
  registry.recordRuntimeSession(original);
  registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
  const replacement = { ...original, runtimeSessionId: "new-session", boundEpoch: 2, generation: 2 };
  // M4: a replaced session is always tracked precisely.
  expect(registry.replaceRuntimeSession(replacement, 1)).toEqual({ ...replacement, trackingMode: "precise" });
  expect(() => registry.replaceRuntimeSession({ ...replacement, generation: 2 }, 1)).toThrow("conflict");
});

test("v44 migration attributes historical sessions before any post-upgrade rebind", () => {
  const { registry, installation, other, root } = world();
  const untouchedScope = `${other.installationId}:foreground:bob`;
  const oldScope = `${installation.installationId}:foreground:alice`;
  registry.recordRuntimeSession(session(oldScope));
  registry.recordRuntimeSession(session(untouchedScope));
  registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
  // Copy the live database into an independent old-schema image to test the real reopen migration.
  const legacyPath = join(root, "v44.sqlite");
  const source = new Database(join(root, "registry.sqlite"));
  source.query("VACUUM INTO ?").run(legacyPath);
  source.close();
  const legacy = new Database(legacyPath);
  for (const [table, column] of [["installations", "binding_epoch"], ["runtime_sessions", "bound_epoch"], ["runtime_sessions", "invalidated_at"]]) {
    if ((legacy.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(row => row.name === column)) legacy.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  legacy.exec("UPDATE schema_meta SET version=44");
  legacy.close();
  const reopened = Registry.open(legacyPath);
  try {
    expect(reopened.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // current registry version (board channel + robot subscriptions + service profiles)
    expect(reopened.getRuntimeSession(oldScope)?.invalidatedAt).not.toBeNull();
    expect(reopened.getRuntimeSession(untouchedScope)).toMatchObject({ boundEpoch: 1, invalidatedAt: null });
    const current = reopened.getInstallation(other.installationId)!;
    reopened.rebindInstallation(current.installationId, installation.agentId, current.revision);
    expect(reopened.getRuntimeSession(untouchedScope)?.invalidatedAt).not.toBeNull();
  } finally { reopened.close(); }
});

import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { resolvePaths } from "../src/config/paths.ts";

test("RuntimeHost replaces stale foreground session, clears its marker and ignores its old question", async () => {
  const { registry, installation, other, root } = world();
  const scope = `${installation.installationId}:foreground:alice`;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let sessionNumber = 0;
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      let result: unknown;
      switch (method) {
        case "runtime.coding.register_repository": result = { repository: { repository_id: "repo" } }; break;
        case "runtime.coding.create_session": result = { session: { session_id: `session-${++sessionNumber}`, capability_defaults: ["read"] } }; break;
        case "runtime.coding.lookup_submission": result = { receipt: { run_id: `run-${sessionNumber}` }, run: { run_id: `run-${sessionNumber}`, session_id: params.session_id } }; break;
        case "runtime.coding.get_run": result = { task: { task_id: "task", status: "completed", message: "done", error: "" } }; break;
        case "runtime.coding.delivery_state": result = { delivery_state: { status: "completed", message: "done", questions: [] } }; break;
        case "runtime.coding.list_questions": result = { questions: [] }; break;
        default: throw new Error(`unexpected ${method}`);
      }
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths: resolvePaths(root), sessionStore: registry }, undefined]) as RuntimeHost;
  const input: GenericRunInput = { correlationId: "first", sessionScopeId: scope, workspaceId: installation.workspaceId,
    instructionRevision: 1, requestedCapabilities: ["read"], instructions: [], modelId: "fixture:model", message: "hello" };
  await host.run(input);
  expect(registry.getRuntimeSession(scope)?.boundEpoch).toBe(1);
  registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
  const beforeQuestion = calls.length;
  expect(await host.hasPendingQuestion(scope)).toBe(false);
  expect(calls.length).toBe(beforeQuestion); // Must never even query the old Runtime session.
  await host.run({ ...input, correlationId: "second" });
  expect(registry.getRuntimeSession(scope)).toMatchObject({ boundEpoch: 2, invalidatedAt: null, generation: 2, runtimeSessionId: "session-2" });
  await host.run({ ...input, correlationId: "third", instructionRevision: 2 });
  expect(sessionNumber).toBe(2);
});

import { mkdirSync, writeFileSync } from "node:fs";
import { llmGateway } from "@aerie/agent-core";

test("embedded Runtime does not carry Agent A transcript into B or back into A after rebind", async () => {
  const { registry, installation, other, root } = world();
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const delegate = new llmGateway.ScriptedCorpusGateway(["old_copperfalcon", "new_amberfalcon", "fresh_silverfalcon"].map(delta => [
    { kind: "model.request.started" as const, payload: { request_id: delta } },
    { kind: "model.content.delta" as const, payload: { delta } },
    { kind: "model.stop" as const, payload: { reason: "stop" } },
  ]));
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: {
    async *astream(request) {
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      requests.push(request); yield* delegate.astream(request);
    },
  } });
  const scope = `${installation.installationId}:foreground:alice`;
  const input: GenericRunInput = { correlationId: "a", sessionScopeId: scope, workspaceId: installation.workspaceId,
    instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Respond briefly."], modelId: "fixture:model", message: "hello" };
  try {
    const a = await host.run(input);
    const boundB = registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
    const b = await host.run({ ...input, correlationId: "b" });
    registry.rebindInstallation(installation.installationId, installation.agentId, boundB.revision);
    const back = await host.run({ ...input, correlationId: "back" });
    expect([a.status, b.status, back.status]).toEqual(["completed", "completed", "completed"]);
    expect(new Set([a.runtimeSessionId, b.runtimeSessionId, back.runtimeSessionId]).size).toBe(3);
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1])).not.toContain("old_copperfalcon");
    expect(JSON.stringify(requests[2])).not.toContain("old_copperfalcon");
    expect(JSON.stringify(requests[2])).not.toContain("new_amberfalcon");
    expect(registry.getRuntimeSession(scope)).toMatchObject({ boundEpoch: 3, generation: 3, invalidatedAt: null });
  } finally { await host.close(); }
});
