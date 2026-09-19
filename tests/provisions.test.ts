import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyTenantProvisions } from "../src/accounts/provision-applier.ts";
import {
  distributeProvisions,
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
      return { ok: true };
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
      model_id: "shared-openai/gpt-4o",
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
  expect(second.calls).toEqual([]);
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
  expect(readProvisionsStateRoot(tenant.root)?.channels).toEqual({});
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
