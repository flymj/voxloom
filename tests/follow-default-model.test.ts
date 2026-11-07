import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAgentModelDefault } from "../src/admin/agent-model-defaults.ts";
import { buildPersonalAgentRun, resolveAgentRuntimeModel, resolveDispatchModel } from "../src/accounts/personal-tools/agent-run.ts";
import { PLATFORM_DEFAULT_MODEL_ID, assertManagedModelSelection } from "../src/config/managed-model-selection.ts";
import { resolvePaths } from "../src/config/paths.ts";
import {
  writeProvisionsRoot,
  writeProvisionsStateRoot,
  writeSharedProvisionsRoot,
} from "../src/config/provisions.ts";
import { buildExecutorModelConfig } from "../src/executor/link-server.ts";
import { Registry } from "../src/storage/registry.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const MODEL_A = "shared.gpt-a";
const MODEL_B = "shared.gpt-b";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/**
 * A real temporary platform root plus one tenant: platform provisions drive the executor catalog, the tenant has its
 * own distributed provisions and applied state. The default can be switched to A, B or none, exactly like a console
 * default change reaching the tenant.
 */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "follow-default-model-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const tenantRoot = join(root, "users", OWNER);
  mkdirSync(tenantRoot, { recursive: true });
  const platformProvider = {
    providerId: "shared", label: "Shared", baseUrl: "https://example.invalid/v1", apiKey: "",
    apiFormat: "openai" as const, models: ["gpt-a", "gpt-b"], sharedModels: ["gpt-a", "gpt-b"],
  };
  const tenantProvider = {
    providerId: "shared", label: "Shared", apiFormat: "openai" as const, models: ["gpt-a", "gpt-b"],
  };
  let revision = 1;
  const setDefault = (selection: { providerId: string; model: string } | null) => {
    writeProvisionsRoot(root, {
      schemaVersion: 1, revision: ++revision, providers: [platformProvider], channels: [], defaultModel: selection,
    });
    writeSharedProvisionsRoot(tenantRoot, {
      schemaVersion: 1, revision, providers: [tenantProvider], channels: [], knowledge: [], defaultModel: selection,
    });
    writeProvisionsStateRoot(tenantRoot, {
      digest: "fixture", appliedAt: new Date().toISOString(), errors: [], channels: {},
      providers: { shared: {
        digest: "fixture", models: ["gpt-a", "gpt-b"], runtimeProviderId: "shared",
        modelIds: { "gpt-a": MODEL_A, "gpt-b": MODEL_B },
      } },
    });
  };
  setDefault({ providerId: "shared", model: "gpt-a" });
  const catalog = buildExecutorModelConfig(root).runtimeModels.catalog;
  const defaultFor = async (displayName: string, extra: Record<string, unknown> = {}) => {
    const fields: Record<string, unknown> = { displayName, ...extra };
    const resolved = await applyAgentModelDefault(fields, {
      provisionsRoot: tenantRoot,
      loadCatalog: async () => ({ catalog }),
    });
    return { fields, resolved };
  };
  const create = (displayName: string, modelId: string) => {
    const registry = Registry.open(join(tenantRoot, "registry.sqlite"));
    try {
      return registry.createAgent({ displayName, instructions: "owner instructions", modelId });
    } finally {
      registry.close();
    }
  };
  const ref = (agent: { agentId: string; revision: number }) => ({
    ownerAccountId: OWNER, agentId: agent.agentId, revision: agent.revision,
  });
  return { root, paths, tenantRoot, catalog, setDefault, defaultFor, create, ref };
}

test("an omitted or blank model persists the platform-default sentinel and reports the current effective model", async () => {
  const f = fixture();
  const omitted = await f.defaultFor("跟随默认");
  expect(omitted.resolved).toEqual({
    ok: true, modelSource: "platform_default", effectiveModelId: MODEL_A,
  });
  expect(omitted.fields.modelId).toBe(PLATFORM_DEFAULT_MODEL_ID);

  const created = f.create("跟随默认", omitted.fields.modelId as string);
  const stored = Registry.openReadOnly(join(f.tenantRoot, "registry.sqlite"))!;
  try {
    // The persisted definition follows the platform; it is not frozen to today's resolved model.
    expect(stored.getAgent(created.agentId)?.modelId).toBe(PLATFORM_DEFAULT_MODEL_ID);
  } finally {
    stored.close();
  }

  const blank = await f.defaultFor("空白模型", { modelId: "   " });
  expect(blank.resolved).toEqual({ ok: true, modelSource: "platform_default", effectiveModelId: MODEL_A });
  expect(blank.fields.modelId).toBe(PLATFORM_DEFAULT_MODEL_ID);

  const explicit = await f.defaultFor("显式模型", { modelId: MODEL_A });
  expect(explicit.resolved).toEqual({ ok: true, modelSource: "explicit" });
  expect(explicit.fields.modelId).toBe(MODEL_A);
});

test("a sentinel Agent resolves the current default on every dispatch while an explicit Agent keeps its model", () => {
  const f = fixture();
  const following = f.create("跟随默认", PLATFORM_DEFAULT_MODEL_ID);
  const explicit = f.create("显式模型", MODEL_A);
  const run = (agent: { agentId: string; revision: number }, requestId: string, adminWorkspace?: boolean) =>
    buildPersonalAgentRun({
      paths: f.paths, requestId, correlationId: requestId, agent: f.ref(agent), message: "hello",
      ...(adminWorkspace === undefined ? {} : { adminWorkspace }),
    });

  expect(resolveDispatchModel(f.paths, OWNER, PLATFORM_DEFAULT_MODEL_ID).modelId).toBe(MODEL_A);
  expect(resolveAgentRuntimeModel(f.paths, { ownerAccountId: OWNER, agentId: following.agentId }, PLATFORM_DEFAULT_MODEL_ID)).toBe(MODEL_A);
  expect(resolveAgentRuntimeModel(f.paths, { ownerAccountId: OWNER, agentId: explicit.agentId }, MODEL_A)).toBe(MODEL_A);
  expect(run(following, "before-in-process").input.modelId).toBe(MODEL_A);
  expect(run(following, "before-executor", false).input.modelId).toBe(MODEL_A);
  expect(run(explicit, "before-explicit").input.modelId).toBe(MODEL_A);

  // The platform default moves to B: the sentinel follows it, the explicit A Agent does not.
  f.setDefault({ providerId: "shared", model: "gpt-b" });
  expect(resolveDispatchModel(f.paths, OWNER, PLATFORM_DEFAULT_MODEL_ID).modelId).toBe(MODEL_B);
  const inProcess = run(following, "after-in-process");
  const executor = run(following, "after-executor", false);
  expect(inProcess.input.modelId).toBe(MODEL_B);
  expect(executor.input.modelId).toBe(MODEL_B);
  // The sentinel itself never reaches the Runtime, including the in-process path.
  expect(inProcess.input.modelId).not.toBe(PLATFORM_DEFAULT_MODEL_ID);
  expect(executor.input.modelId).not.toBe(PLATFORM_DEFAULT_MODEL_ID);
  expect(inProcess.self).toBeUndefined();
  expect(run(explicit, "after-explicit").input.modelId).toBe(MODEL_A);
  expect(run(explicit, "after-explicit-executor", false).input.modelId).toBe(MODEL_A);
});

test("without a usable default creation stays a stable failure and sentinel dispatch refuses to guess", async () => {
  const f = fixture();
  const following = f.create("跟随默认", PLATFORM_DEFAULT_MODEL_ID);
  const explicit = f.create("显式模型", MODEL_A);
  f.setDefault(null);

  const fields: Record<string, unknown> = { displayName: "无默认" };
  const resolved = await applyAgentModelDefault(fields, {
    provisionsRoot: f.tenantRoot,
    loadCatalog: async () => ({ catalog: f.catalog }),
  });
  expect(resolved).toEqual({ ok: false, reason: "default_model_unavailable" });
  expect("modelId" in fields).toBe(false);
  const again = await f.defaultFor("无默认2");
  expect(again.resolved).toEqual({ ok: false, reason: "default_model_unavailable" });

  const offline = await applyAgentModelDefault({ displayName: "目录离线" }, {
    provisionsRoot: f.tenantRoot,
    loadCatalog: async () => { throw new Error("catalog offline"); },
  });
  expect(offline).toEqual({ ok: false, reason: "catalog_unavailable" });

  expect(() => resolveDispatchModel(f.paths, OWNER, PLATFORM_DEFAULT_MODEL_ID)).toThrow("personal_model_unavailable");
  const run = (requestId: string, adminWorkspace?: boolean) => () => buildPersonalAgentRun({
    paths: f.paths, requestId, correlationId: requestId, agent: f.ref(following), message: "hello",
    ...(adminWorkspace === undefined ? {} : { adminWorkspace }),
  });
  expect(run("missing-in-process")).toThrow("personal_model_unavailable");
  expect(run("missing-executor", false)).toThrow("personal_model_unavailable");
  // An explicit model does not depend on the default at all.
  expect(resolveDispatchModel(f.paths, OWNER, MODEL_A).modelId).toBe(MODEL_A);
  expect(buildPersonalAgentRun({
    paths: f.paths, requestId: "explicit-still-works", correlationId: "c", agent: f.ref(explicit), message: "hello",
    adminWorkspace: false,
  }).input.modelId).toBe(MODEL_A);
});

test("managed selection admits the local sentinel while explicit models are still validated", () => {
  const f = fixture();
  mkdirSync(join(f.tenantRoot, "runtime"), { recursive: true });
  writeFileSync(join(f.tenantRoot, "runtime", "platform-model-projection.json"), "{}");
  writeFileSync(join(f.tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({ catalog: f.catalog }));

  expect(() => assertManagedModelSelection(f.tenantRoot, {
    kind: "local", modelId: PLATFORM_DEFAULT_MODEL_ID,
  })).not.toThrow();
  expect(() => assertManagedModelSelection(f.tenantRoot, { kind: "local", modelId: MODEL_A })).not.toThrow();
  // A stored sentinel created while managed models are projected is also accepted by the real registry.
  const created = f.create("跟随默认", PLATFORM_DEFAULT_MODEL_ID);
  expect(created.modelId).toBe(PLATFORM_DEFAULT_MODEL_ID);
  expect(() => assertManagedModelSelection(f.tenantRoot, { kind: "local", modelId: "missing:model" }))
    .toThrow("platform_model_unavailable");
  // The A2A sentinel rule is untouched: kind a2a never validates its fixed model id here.
  expect(() => assertManagedModelSelection(f.tenantRoot, { kind: "a2a", modelId: "a2a:remote" })).not.toThrow();
  // Account-worker consumers hold a tenant root, not the platform root; sentinel resolution must still find it.
  const tenantPaths = resolvePaths(f.tenantRoot);
  expect(resolveAgentRuntimeModel(tenantPaths, { ownerAccountId: OWNER, agentId: created.agentId }, PLATFORM_DEFAULT_MODEL_ID)).toBe(MODEL_A);
});

test("private model selection does not open the platform registry when no managed binding is selected", () => {
  const f = fixture();
  // Account sandboxes cannot open this database. An invalid file makes accidental
  // access deterministic here without weakening the real-worker sandbox test.
  writeFileSync(join(f.root, "registry.sqlite"), "platform registry must remain inaccessible");
  expect(() => assertManagedModelSelection(f.tenantRoot, { kind: "local", modelId: "private:chat" })).not.toThrow();
});
