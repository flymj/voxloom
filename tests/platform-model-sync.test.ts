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
  mutateProvisionsRoot,
  withoutProviderProvision,
} from "../src/config/provisions.ts";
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
