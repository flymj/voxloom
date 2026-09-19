import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyTenantProvisions, type ProvisionRuntimeConfig } from "../src/accounts/provision-applier.ts";
import {
  distributeProvisions,
  mutateProvisionsRoot,
  presentProvisions,
  provisionsDigest,
  readProvisionsRoot,
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  withChannelProvision,
  withProviderProvision,
  withoutChannelProvision,
  withoutProviderProvision,
  writeProvisionsRoot,
  writeProvisionsStateRoot,
  type VoxLoomProvisions,
} from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-provisions-"));
  roots.push(root);
  return resolvePaths(root, {});
}

function recorder() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    runtimeConfig: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return { ok: true, config: { providers: {}, catalog: {} } };
    },
  };
}

const provider = {
  providerId: "shared-openai",
  label: "Shared OpenAI",
  baseUrl: "https://api.example/v1",
  apiKey: "sk-shared",
  apiFormat: "openai" as const,
  models: ["gpt-4o"],
  sharedModels: ["gpt-4o"],
};
const proxy = { url: "http://127.0.0.1:9", token: "proxy-token" };
const channel = {
  key: "shared-bot",
  displayName: "共享机器人",
  clientId: "ding-shared",
  robotCode: "robot-shared",
  clientSecret: "secret-shared",
};

test("provisions store round-trips entries, bumps revisions and redacts secrets in DTOs", () => {
  const platform = fixture();
  let payload: VoxLoomProvisions = readProvisionsRoot(platform.root);
  expect(payload.providers).toEqual([]);
  payload = withProviderProvision(payload, provider);
  payload = withChannelProvision(payload, channel);
  expect(payload.revision).toBe(3);
  writeProvisionsRoot(platform.root, payload);
  const presented = presentProvisions(readProvisionsRoot(platform.root));
  expect(presented.providers[0]).toEqual({
    providerId: "shared-openai",
    label: "Shared OpenAI",
    baseUrl: "https://api.example/v1",
    apiFormat: "openai",
    apiKeyConfigured: true,
    models: ["gpt-4o"],
    sharedModels: ["gpt-4o"],
  });
  expect(presented.channels[0]?.clientSecretConfigured).toBe(true);
  expect(JSON.stringify(presented)).not.toContain("sk-shared");
  expect(JSON.stringify(presented)).not.toContain("secret-shared");
  const removed = withoutChannelProvision(withoutProviderProvision(payload, "shared-openai"), "shared-bot");
  expect(removed.providers).toEqual([]);
  expect(removed.channels).toEqual([]);
  expect(() => withoutProviderProvision(payload, "missing")).toThrow("not found");
});

test("distribute copies shared provider views without endpoints or keys", () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  const distributed = distributeProvisions(platform.root, tenant.root);
  expect(provisionsDigest(distributed)).toBe(provisionsDigest(readProvisionsRoot(platform.root)));
  const shared = readSharedProvisionsRoot(tenant.root).providers[0];
  expect(shared?.providerId).toBe("shared-openai");
  expect(shared?.models).toEqual(["gpt-4o"]);
  expect(JSON.stringify(shared)).not.toContain("sk-shared");
  expect(JSON.stringify(shared)).not.toContain("api.example");
});

test("only authorized models are distributed and withdrawing share removes them", () => {
  const platform = fixture();
  const tenant = fixture();
  const partial = withProviderProvision(readProvisionsRoot(platform.root), {
    ...provider,
    models: ["gpt-4o", "gpt-4o-mini"],
    sharedModels: ["gpt-4o"],
  });
  writeProvisionsRoot(platform.root, partial);
  distributeProvisions(platform.root, tenant.root);
  expect(readSharedProvisionsRoot(tenant.root).providers[0]?.models).toEqual(["gpt-4o"]);
  const withdrawn = withProviderProvision(readProvisionsRoot(platform.root), { ...provider, models: ["gpt-4o", "gpt-4o-mini"], sharedModels: [] });
  writeProvisionsRoot(platform.root, withdrawn);
  distributeProvisions(platform.root, tenant.root);
  expect(readSharedProvisionsRoot(tenant.root).providers).toEqual([]);
});

test("apply provisions creates shared provider and channel once, then stays idempotent", async () => {
  const platform = fixture();
  const tenant = fixture();
  let payload = withProviderProvision(readProvisionsRoot(platform.root), provider);
  payload = withChannelProvision(payload, channel);
  writeProvisionsRoot(platform.root, payload);
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const first = recorder();
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: first.runtimeConfig,
    proxy,
  });
  expect(report.errors).toEqual([]);
  expect(report.applied).toEqual(["provider:shared-openai", "channel:shared-bot"]);
  expect(first.calls).toEqual([{
    method: "runtime.config.get",
    params: {},
  }, {
    method: "runtime.config.upsert_provider",
    params: {
      provider_id: "shared-openai",
      label: "Shared OpenAI",
      base_url: "http://127.0.0.1:9/p/shared-openai",
      api_key: "proxy-token",
      api_format: "openai",
    },
  }, {
    method: "runtime.config.upsert_model",
    params: {
      model_id: "shared-openai.gpt-4o",
      provider_id: "shared-openai",
      upstream_model: "gpt-4o",
      label: "Shared OpenAI gpt-4o",
      capabilities: ["text_generation"],
    },
  }]);
  const connections = registry.listConnections();
  expect(connections.length).toBe(1);
  expect(connections[0]).toMatchObject({
    provider: "dingtalk",
    clientId: "ding-shared",
    robotCode: "robot-shared",
    displayName: "共享机器人",
    enabled: true,
  });
  expect(credentials.getDingTalkSecret(connections[0]!.secretRef).value).toBe("secret-shared");
  expect(readProvisionsStateRoot(tenant.root)?.channels["shared-bot"]?.connectionId).toBe(connections[0]!.connectionId);

  const second = recorder();
  const replay = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: second.runtimeConfig,
    proxy,
  });
  expect(replay.applied).toEqual([]);
  expect(second.calls).toEqual([
    { method: "runtime.config.delete_model", params: { model_id: "shared-openai/gpt-4o" } },
  ]);
  expect(registry.listConnections().length).toBe(1);
  registry.close();
});

test("apply provisions rotates changed channel secrets and removes withdrawn entries", async () => {
  const platform = fixture();
  const tenant = fixture();
  let payload = withProviderProvision(readProvisionsRoot(platform.root), provider);
  payload = withChannelProvision(payload, channel);
  writeProvisionsRoot(platform.root, payload);
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig: recorder().runtimeConfig, proxy });
  const created = registry.listConnections()[0]!;

  let updated = withChannelProvision(readProvisionsRoot(platform.root), { ...channel, clientSecret: "rotated" });
  updated = withoutProviderProvision(updated, "shared-openai");
  writeProvisionsRoot(platform.root, updated);
  distributeProvisions(platform.root, tenant.root);
  const calls = recorder();
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: calls.runtimeConfig,
    proxy,
  });
  expect(report.errors).toEqual([]);
  expect(calls.calls).toEqual([
    { method: "runtime.config.delete_model", params: { model_id: "shared-openai.gpt-4o" } },
    { method: "runtime.config.delete_model", params: { model_id: "shared-openai/gpt-4o" } },
    { method: "runtime.config.delete_provider", params: { provider_id: "shared-openai" } },
  ]);
  const rotated = registry.listConnections()[0]!;
  expect(rotated.connectionId).toBe(created.connectionId);
  expect(rotated.secretGeneration).toBe(created.secretGeneration + 1);
  expect(credentials.getDingTalkSecret(rotated.secretRef).value).toBe("rotated");

  writeProvisionsRoot(platform.root, withoutChannelProvision(readProvisionsRoot(platform.root), "shared-bot"));
  distributeProvisions(platform.root, tenant.root);
  const withdrawn = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(withdrawn.applied).toEqual(["channel:shared-bot disabled"]);
  expect(registry.listConnections()[0]?.enabled).toBe(false);
  const retired = readProvisionsStateRoot(tenant.root)?.channels["shared-bot"];
  expect(retired?.retired).toBe(true);
  expect(() => credentials.getDingTalkSecret(`dingtalk/${retired?.connectionId}`)).toThrow();
  registry.close();
});

test("missing proxy endpoint reports an error without touching provider config", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const calls = recorder();
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: calls.runtimeConfig,
    proxy: null,
  });
  expect(report.errors).toEqual(["provider shared-openai: platform LLM proxy endpoint missing"]);
  expect(calls.calls).toEqual([]);
  registry.close();
});

test("invalid tenant provisions file reports an error without touching storage", async () => {
  const tenant = fixture();
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  writeProvisionsRoot(tenant.root, withProviderProvision(readProvisionsRoot(tenant.root), provider));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(tenant.root, "provisions.json"), "{ nope", "utf8");
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(report.digest).toBe("");
  expect(report.errors.length).toBe(1);
  expect(registry.listConnections()).toEqual([]);
  registry.close();
});

test("apply prunes orphaned channel secrets whose connections are gone", async () => {
  const tenant = fixture();
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  credentials.putDingTalkSecret("dingtalk/ghost-connection", "leftover");
  writeProvisionsStateRoot(tenant.root, {
    digest: "stale",
    appliedAt: "2026-01-01T00:00:00Z",
    errors: [],
    providers: {},
    channels: { ghost: { digest: "stale", connectionId: "ghost-connection", retired: false } },
  });
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(report.applied).toContain("channel:ghost removed");
  expect(() => credentials.getDingTalkSecret("dingtalk/ghost-connection")).toThrow();
  registry.close();
});

test("a provider colliding with an account-owned endpoint is skipped and retried once free", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  let occupied = true;
  const snapshot: ProvisionRuntimeConfig = async (method) => {
    if (method === "runtime.config.get") {
      return {
        config: {
          providers: occupied ? { "shared-openai": { base_url: "https://account.example/v1" } } : {},
          catalog: {},
        },
      };
    }
    return { ok: true };
  };
  const first = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: snapshot,
    proxy,
  });
  expect(first.errors.join("\n")).toContain("collides with an account-owned provider");
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]).toBeUndefined();
  occupied = false;
  const second = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: snapshot,
    proxy,
  });
  expect(second.errors).toEqual([]);
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]?.models).toEqual(["gpt-4o"]);
  registry.close();
});

test("models already registered through the proxy are re-synced, not treated as collisions", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const calls = recorder();
  const selfOwned: ProvisionRuntimeConfig = async (method) => {
    if (method === "runtime.config.get") {
      return {
        config: {
          providers: { "shared-openai": { base_url: `${proxy.url}/p/shared-openai` } },
          catalog: { "shared-openai.gpt-4o": { provider: "shared-openai" } },
        },
      };
    }
    return calls.runtimeConfig(method);
  };
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: selfOwned,
    proxy,
  });
  expect(report.errors).toEqual([]);
  expect(calls.calls.some((call) => call.method === "runtime.config.upsert_model")).toBe(true);
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]?.models).toEqual(["gpt-4o"]);
  registry.close();
});

test("removing a channel retires it and re-adding the same client ID re-adopts it", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withChannelProvision(readProvisionsRoot(platform.root), channel));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const first = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(first.errors).toEqual([]);
  const connectionId = readProvisionsStateRoot(tenant.root)?.channels["shared-bot"]?.connectionId;
  writeProvisionsRoot(platform.root, withoutChannelProvision(readProvisionsRoot(platform.root), "shared-bot"));
  distributeProvisions(platform.root, tenant.root);
  const second = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(second.applied).toContain("channel:shared-bot disabled");
  expect(registry.listConnections()[0]?.enabled).toBe(false);
  expect(() => credentials.getDingTalkSecret(`dingtalk/${connectionId}`)).toThrow();
  writeProvisionsRoot(platform.root, withChannelProvision(readProvisionsRoot(platform.root), channel));
  distributeProvisions(platform.root, tenant.root);
  const third = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(third.errors).toEqual([]);
  expect(third.applied).toContain("channel:shared-bot");
  const rows = registry.listConnections();
  expect(rows.length).toBe(1);
  expect(rows[0]?.enabled).toBe(true);
  expect(rows[0]?.connectionId).toBe(connectionId);
  expect(credentials.getDingTalkSecret(`dingtalk/${connectionId}`).value).toBe("secret-shared");
  registry.close();
});

test("retired channel markers survive repeated syncs while the channel stays removed", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withChannelProvision(readProvisionsRoot(platform.root), channel));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  writeProvisionsRoot(platform.root, withoutChannelProvision(readProvisionsRoot(platform.root), "shared-bot"));
  distributeProvisions(platform.root, tenant.root);
  await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  const again = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(again.applied).not.toContain("channel:shared-bot disabled");
  expect(readProvisionsStateRoot(tenant.root)?.channels["shared-bot"]?.retired).toBe(true);
  registry.close();
});

test("unreadable runtime config fails the sync instead of wedging providers", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const malformed: ProvisionRuntimeConfig = async () => ({});
  const blocked = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: malformed,
    proxy,
  });
  expect(blocked.errors.length).toBeGreaterThan(0);
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]).toBeUndefined();
  const recovered = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: recorder().runtimeConfig,
    proxy,
  });
  expect(recovered.errors).toEqual([]);
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]).toBeDefined();
  registry.close();
});

test("state writes truncate oversized error lists instead of wedging the sync", async () => {
  const platform = fixture();
  const tenant = fixture();
  const models = Array.from({ length: 128 }, (_, index) => `m${index}`);
  let payload = readProvisionsRoot(platform.root);
  const catalog: Record<string, unknown> = {};
  for (const providerId of ["prov-a", "prov-b", "prov-c"]) {
    payload = withProviderProvision(payload, {
      providerId,
      label: providerId,
      baseUrl: "https://api.example/v1",
      apiKey: "sk-shared",
      apiFormat: "openai",
      models,
      sharedModels: models,
    });
    for (const modelId of models) catalog[`${providerId}.${modelId}`] = { provider: "account" };
  }
  writeProvisionsRoot(platform.root, payload);
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const colliding: ProvisionRuntimeConfig = async (method) => {
    if (method === "runtime.config.get") return { config: { providers: {}, catalog } };
    return { ok: true };
  };
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: colliding,
    proxy,
  });
  expect(report.errors.length).toBe(384);
  expect(readProvisionsStateRoot(tenant.root)?.errors.length).toBe(256);
  registry.close();
});

test("mutateProvisionsRoot serializes writers, skips failed mutations, and leaves no lock", async () => {
  const platform = fixture();
  const bump = () => mutateProvisionsRoot(platform.root, (current) => ({
    status: 200 as const,
    payload: { ...current, revision: current.revision + 1 },
  }));
  await Promise.all([bump(), bump(), bump()]);
  expect(readProvisionsRoot(platform.root).revision).toBe(4);
  const failed = await mutateProvisionsRoot(platform.root, () => ({
    status: 400 as const,
    failure: { code: "nope", message: "nope" },
  }));
  expect(failed.status).toBe(400);
  expect(readProvisionsRoot(platform.root).revision).toBe(4);
  expect(existsSync(join(platform.root, "provisions.json.lock"))).toBe(false);
});

test("mutateProvisionsRoot takes over a stale lock left by a crashed writer", async () => {
  const platform = fixture();
  const lockPath = join(platform.root, "provisions.json.lock");
  writeFileSync(lockPath, "crashed.writer\n");
  const past = new Date(Date.now() - 60_000);
  utimesSync(lockPath, past, past);
  const result = await mutateProvisionsRoot(platform.root, (current) => ({
    status: 200 as const,
    payload: { ...current, revision: current.revision + 1 },
  }));
  expect(result.status).toBe(200);
  expect(readProvisionsRoot(platform.root).revision).toBe(2);
  expect(existsSync(lockPath)).toBe(false);
});
