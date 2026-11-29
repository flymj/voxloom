import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyProvisions,
  writeProvisionsRoot,
  withProviderProvision,
  withoutProviderProvision,
} from "../src/config/provisions.ts";
import { mutateProvisionsRoot } from "../src/config/provision-mutations.ts";
import {
  syncPlatformModels,
  enablePlatformModelProjection,
  readPlatformModelSyncStatus,
  assertPlatformModelsReady,
} from "../src/config/platform-model-sync.ts";
const roots: string[] = [];
afterEach(() => {
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "platform-sync-"));
  roots.push(root);
  mkdirSync(join(root, "runtime"));
  writeFileSync(
    join(root, "runtime/runtime-models.json"),
    JSON.stringify({
      providers: { legacy: { base_url: "https://old.invalid" } },
      catalog: { old: { provider: "legacy", model: "old" } },
    }),
  );
  writeProvisionsRoot(
    root,
    withProviderProvision(emptyProvisions(), {
      providerId: "p",
      label: "P",
      baseUrl: "https://p.invalid",
      apiKey: "private-key",
      apiFormat: "openai",
      models: ["m"],
      sharedModels: [],
    }),
  );
  return root;
}
const snapshot = (root: string) =>
  JSON.parse(readFileSync(join(root, "runtime/runtime-models.json"), "utf8"));
test("unmanaged startup does not touch legacy models", async () => {
  const root = fixture();
  expect((await syncPlatformModels({ root, references: [] })).state).toBe(
    "unmanaged",
  );
  expect(snapshot(root).catalog.old).toBeDefined();
});
test("managed writes converge and Runtime ACK determines readiness", async () => {
  const root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  expect((await syncPlatformModels({ root, references: [] })).state).toBe(
    "applied",
  );
  expect(snapshot(root).catalog["p:m"].model).toBe("m");
  await Promise.all([
    syncPlatformModels({ root, references: [] }),
    mutateProvisionsRoot(root, (current) => ({
      status: 200,
      payload: withProviderProvision(current, {
        ...current.providers[0]!,
        baseUrl: "https://new.invalid",
      }),
    })),
  ]);
  expect(snapshot(root).providers.p.base_url).toBe("https://new.invalid");
  expect(readPlatformModelSyncStatus(root).appliedRevision).toBe(
    snapshot(root).platform_projection.revision,
  );
});
test("RPC failure is pending and cannot fall back to the old configuration", async () => {
  const root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  const failed = await syncPlatformModels({
    root,
    references: [],
    runtimeConfig: async () => {
      throw Error("private-key https://secret.invalid");
    },
  });
  expect(failed.state).toBe("pending");
  expect(JSON.stringify(failed)).not.toContain("private-key");
  await expect(
    assertPlatformModelsReady(root, async () => {
      throw Error("down");
    }),
  ).rejects.toThrow("platform_models_pending");
  expect((await syncPlatformModels({ root, references: [] })).state).toBe(
    "applied",
  );
});
test("referenced removal is rejected before writing provisions", async () => {
  const root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  const before = readFileSync(join(root, "provisions.json"), "utf8");
  const result = await mutateProvisionsRoot(
    root,
    (current) => ({
      status: 200,
      payload: withoutProviderProvision(current, "p"),
    }),
    [{ modelId: "p:m", kind: "agent", id: "agent-1" }],
  );
  expect(result.status).toBe(409);
  expect(readFileSync(join(root, "provisions.json"), "utf8")).toBe(before);
});
test("account worker cannot opt into or apply root projection", async () => {
  const root = fixture(),
    previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  try {
    process.env.VOXLOOM_ACCOUNT_WORKER = "1";
    expect(() =>
      enablePlatformModelProjection(root, { providers: {}, catalog: {} }),
    ).toThrow("platform_root_required");
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER;
    else process.env.VOXLOOM_ACCOUNT_WORKER = previous;
  }
});
test("disabled Agents retain configured backup model references", async () => {
  const { Registry } = await import("../src/storage/registry.ts"), { readPlatformModelReferences } = await import("../src/config/platform-model-sync.ts");
  const root = fixture(), registry = Registry.open(join(root, "registry.sqlite"));
  const agent = registry.createAgent({ displayName: "A", modelId: "old", backupModelId: "backup" });
  registry.setAgentEnabled(agent.agentId, false, agent.revision); registry.close();
  expect(readPlatformModelReferences(root)).toContainEqual({ modelId: "backup", kind: "agent", id: agent.agentId });
});

test("external agents do not create Runtime model references", async () => {
  const { Database } = await import("bun:sqlite"),
    { readPlatformModelReferences } = await import(
      "../src/config/platform-model-sync.ts"
    ),
    root = fixture(),
    db = new Database(join(root, "registry.sqlite"));
  db.exec(
    "CREATE TABLE agents(agent_id TEXT,model_id TEXT,kind TEXT,enabled INTEGER)",
  );
  db.exec(
    "INSERT INTO agents VALUES('qca','qca:remote','qca',1),('a','p:m','local',1)",
  );
  db.close();
  expect(readPlatformModelReferences(root)).toEqual([
    { modelId: "p:m", kind: "agent", id: "a" },
  ]);
});
test("provider edits preserve learned facts", async () => {
  const { configRecordTestResult } = await import(
      "../../flyclaw-runtime/agent-core/src/rpc-server/model-config-write.ts"
    ),
    root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  await configRecordTestResult(join(root, "runtime"), "p:m", {
    capabilities: ["vision", "text_generation"],
    checks: { vision: "passed" },
    coding_ready: true,
  });
  await mutateProvisionsRoot(root, (current) => ({
    status: 200,
    payload: withProviderProvision(current, {
      ...current.providers[0]!,
      label: "Renamed",
    }),
  }));
  expect(snapshot(root).catalog["p:m"].capability_checks).toEqual({
    vision: "passed",
  });
  expect(snapshot(root).catalog["p:m"].capabilities).toContain("vision");
});
test("published new binding survives a lost ACK before seed update", async () => {
  const { localPlatformRuntimeConfig } = await import(
      "../src/config/platform-model-sync.ts"
    ),
    root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  const p = JSON.parse(readFileSync(join(root, "provisions.json"), "utf8"));
  p.providers[0].models.push("new");
  writeProvisionsRoot(root, p);
  const dispatch = localPlatformRuntimeConfig(root);
  await syncPlatformModels({
    root,
    references: [],
    runtimeConfig: async (m, p) => {
      const result = await dispatch(m, p);
      if (m.endsWith("apply_platform_projection")) throw Error("lost ACK");
      return result;
    },
  });
  expect(snapshot(root).catalog["p:new"]).toBeDefined();
  expect(
    (
      await syncPlatformModels({
        root,
        references: [{ kind: "agent", id: "new-agent", modelId: "p:new" }],
      })
    ).state,
  ).toBe("applied");
});
test("references created while waiting on provisions lock block deletion", async () => {
  const { Database } = await import("bun:sqlite"),
    { unlinkSync } = await import("node:fs"),
    root = fixture(),
    db = new Database(join(root, "registry.sqlite"));
  db.exec("CREATE TABLE agents(agent_id TEXT,model_id TEXT,enabled INTEGER)");
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  writeFileSync(join(root, "provisions.json.lock"), "held");
  const deleting = mutateProvisionsRoot(root, (current) => ({
    status: 200,
    payload: withoutProviderProvision(current, "p"),
  }));
  await Bun.sleep(30);
  db.exec("INSERT INTO agents VALUES('new','p:m',1)");
  db.close();
  unlinkSync(join(root, "provisions.json.lock"));
  expect((await deleting).status).toBe(409);
  expect(snapshot(root).catalog["p:m"]).toBeDefined();
});
test("saved Runtime session defaults do not pin models, regardless of owner", async () => {
  const { sessionManager } = await import("@aerie/agent-core"),
    { readPlatformModelReferences } = await import(
      "../src/config/platform-model-sync.ts"
    ),
    root = fixture();
  const store = new sessionManager.SqliteCodingSessionStore(
    join(root, "runtime/coding"),
  );
  store.createSession({
    owner: "host",
    repositoryId: "repo",
    approvalMode: "default",
    defaultModelId: "p:m",
  });
  expect(
    readPlatformModelReferences(root).some(
      (r) => r.kind === "session" && r.modelId === "p:m",
    ),
  ).toBe(false);
  expect(readPlatformModelReferences(root).some(r => r.id.startsWith("session-owner:"))).toBe(false);
  store.close();
});
test("ownerless legacy directory cannot permanently block synchronization", async () => {
  const root = fixture();
  mkdirSync(join(root, "runtime/platform-model-projection.lock"));
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  expect((await syncPlatformModels({ root, references: [] })).state).toBe(
    "applied",
  );
}, 15000);
test("new Agent references cannot resurrect a removed managed binding", async () => {
  const { Registry } = await import("../src/storage/registry.ts"),
    root = fixture(),
    registry = Registry.open(join(root, "registry.sqlite"));
  try {
    enablePlatformModelProjection(root, { providers: {}, catalog: {} });
    await syncPlatformModels({ root, references: [] });
    await mutateProvisionsRoot(root, (current) => ({
      status: 200,
      payload: withoutProviderProvision(current, "p"),
    }));
    expect(() =>
      registry.createAgent({ displayName: "New", modelId: "p:m" }),
    ).toThrow("platform_model_unavailable");
  } finally {
    registry.close();
  }
});
test("CLI exposes saved but pending root application", async () => {
  const { runCli } = await import("../src/cli.ts"),
    root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  const result = await runCli([
    "--data-dir",
    root,
    "provisions",
    "add-provider",
    "--provider",
    "p",
    "--label",
    "P",
    "--base-url",
    "invalid-url",
    "--api-key",
    "private-key",
    "--models",
    "m",
    "--no-share",
    "--json",
  ]);
  expect(JSON.parse(result.stdout).modelSync.state).toBe("pending");
  expect(result.code).toBe(1);
  expect(result.stdout).not.toContain("private-key");
});
test("publication alone is distinct from live service adoption", async () => {
  const { readPlatformModelSyncStatus } = await import(
      "../src/config/platform-model-sync.ts"
    ),
    root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  expect(readPlatformModelSyncStatus(root).processAdoption?.state).toBe(
    "unverified",
  );
});
test("service adoption requires two live distinct processes at the current revision", async () => {
  const root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  const status = await syncPlatformModels({ root, references: [] });
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(30000)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    for (const [role, pid] of [
      ["console", process.pid],
      ["serve", child.pid],
    ] as const)
      writeFileSync(
        join(root, `runtime/platform-model-adoption-${role}.json`),
        JSON.stringify({
          role,
          pid,
          revision: status.appliedRevision,
          observedAt: Date.now(),
        }),
      );
    expect(readPlatformModelSyncStatus(root).processAdoption?.state).toBe(
      "verified",
    );
    writeFileSync(
      join(root, "runtime/platform-model-adoption-serve.json"),
      JSON.stringify({
        role: "serve",
        pid: child.pid,
        revision: status.appliedRevision,
        observedAt: 0,
      }),
    );
    expect(readPlatformModelSyncStatus(root).processAdoption?.state).toBe(
      "unverified",
    );
  } finally {
    child.kill();
    await child.exited;
  }
});
test("learned facts do not change the routing revision during a model round", async () => {
  const { configRecordTestResult } = await import(
      "../../flyclaw-runtime/agent-core/src/rpc-server/model-config-write.ts"
    ),
    root = fixture();
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  const before = await syncPlatformModels({ root, references: [] });
  await configRecordTestResult(join(root, "runtime"), "p:m", {
    capabilities: ["vision"],
    checks: { vision: "passed" },
  });
  await assertPlatformModelsReady(root);
  expect(readPlatformModelSyncStatus(root).appliedRevision).toBe(
    before.appliedRevision,
  );
});
test("waiting Runtime runs retain their own model reference after session selection changes", async () => {
  const { sessionManager } = await import("@aerie/agent-core"),
    { readPlatformModelReferences } = await import(
      "../src/config/platform-model-sync.ts"
    ),
    root = fixture();
  const store = new sessionManager.SqliteCodingSessionStore(
    join(root, "runtime/coding"),
  );
  const session = store.createSession({
    repositoryId: "repo",
    owner: "host",
    approvalMode: "default",
    defaultModelId: "p:m",
  });
  store.database.db
    .query(
      "INSERT INTO coding_runs(run_id,session_id,task_id,owner,created_at,client_request_id,payload) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "waiting-run",
      session.session_id,
      "task-1",
      "host",
      0,
      "",
      JSON.stringify({
        run_id: "waiting-run",
        session_id: session.session_id,
        status: "waiting_user",
        model_id: "old:model",
      }),
    );
  store.close();
  expect(readPlatformModelReferences(root)).toContainEqual({
    modelId: "old:model",
    kind: "queued_attempt",
    id: "waiting-run",
  });
});
