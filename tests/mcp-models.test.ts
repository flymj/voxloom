import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { listTenantModels, withReasoningProfiles } from "../src/mcp/inbound/models.ts";
import { executeInboundTool } from "../src/mcp/inbound/execute.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const accountId = "00000000-0000-4000-8000-000000000001";
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-models-")));
  roots.push(root);
  const paths = resolvePaths(root, {});
  const tenant = prepareAccountTenant(paths, accountId).paths;
  mkdirSync(tenant.runtimeDataDir, { recursive: true });
  const file = join(tenant.runtimeDataDir, "runtime-models.json");
  return { paths, tenant, file };
}

test("withReasoningProfiles marks only models with a profile, and never mutates the rows", () => {
  const rows = [{ modelId: "a", label: "A", default: true }, { modelId: "b", label: "B", default: false }];
  const marked = withReasoningProfiles(rows, {
    a: { levels: ["none", "low", "high"], default: "low", off_allowed: false },
    b: { levels: [] },
  });
  expect(marked[0]).toEqual({ modelId: "a", label: "A", default: true, reasoning: { levels: ["none", "low", "high"], default: "low", offAllowed: false } });
  expect(marked[1]).toEqual({ modelId: "b", label: "B", default: false });
  expect(rows[0]).toEqual({ modelId: "a", label: "A", default: true });
  // off_allowed true/absent means off is allowed: the flag only crosses when it forbids off.
  expect(withReasoningProfiles([{ modelId: "a" }], { a: { levels: ["low"], off_allowed: true } })[0]!.reasoning).toEqual({ levels: ["low"] });
});

test("model discovery identifies exact managed models, not colliding private provider names", () => {
  const f = fixture();
  writeSharedProvisionsRoot(f.tenant.root, {
    schemaVersion: 1, revision: 1, channels: [], knowledge: [], defaultModel: null,
    providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["gpt-x"] }],
  });
  writeProvisionsStateRoot(f.tenant.root, {
    digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
    providers: { shared: { digest: "fixture", models: ["gpt-x"], runtimeProviderId: "shared-alias", modelIds: { "gpt-x": "managed" } } },
  });
  writeFileSync(f.file, JSON.stringify({ catalog: {
    private: { provider: "shared", upstream_model: "gpt-x" },
    duplicate: { provider: "shared-alias", upstream_model: "gpt-x" },
    managed: { provider: "shared-alias", upstream_model: "gpt-x" },
  } }));
  expect(listTenantModels(f.paths, accountId).map(row => [row.modelId, row.shared])).toEqual([
    ["private", false], ["duplicate", false], ["managed", true],
  ]);
  writeSharedProvisionsRoot(f.tenant.root, { schemaVersion: 1, revision: 2, providers: [], channels: [], knowledge: [], defaultModel: null });
  expect(listTenantModels(f.paths, accountId).every(row => row.shared === false)).toBe(true);
});

test("unreadable catalog returns unavailable through MCP rather than a successful empty list", async () => {
  const f = fixture();
  writeFileSync(f.file, "broken catalog");
  expect(() => listTenantModels(f.paths, accountId)).toThrow();
  const result = await executeInboundTool("list_models", {}, {
    principal: { userId: accountId, displayName: "Fixture" },
    agents: { list: () => [], get: () => null }, service: {} as never,
    models: () => listTenantModels(f.paths, accountId),
  });
  expect(result).toMatchObject({ isError: true, payload: { code: "unavailable" } });
});

test("a genuine empty model catalog is distinct from missing or malformed data", () => {
  const f = fixture();
  expect(() => listTenantModels(f.paths, accountId)).toThrow();
  writeFileSync(f.file, JSON.stringify({ catalog: {} }));
  expect(listTenantModels(f.paths, accountId)).toEqual([]);
  writeFileSync(f.file, JSON.stringify({ providers: {} }));
  expect(() => listTenantModels(f.paths, accountId)).toThrow();
});

test("malformed catalog entries never become a successful empty model directory", () => {
  const f = fixture();
  for (const entry of [null, {}, { provider: "" }, { provider: 42 }, []]) {
    writeFileSync(f.file, JSON.stringify({ catalog: { broken: entry } }));
    expect(() => listTenantModels(f.paths, accountId)).toThrow();
  }
});

test("corrupt provision state cannot silently relabel managed models as private", () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify({ catalog: {} }));
  writeFileSync(join(f.tenant.root, "provisions-state.json"), "broken");
  expect(() => listTenantModels(f.paths, accountId)).toThrow();
});
