import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyTenantProvisions, type ProvisionRuntimeConfig } from "../src/accounts/provision-applier.ts";
import {
  distributeProvisions,
  effectiveDefaultModel,
  presentProvisions,
  provisionsDigest,
  readProvisionsRoot,
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  resolveDefaultModel,
  sharedProviderView,
  withChannelProvision,
  withDefaultModel,
  withProviderProvision,
  withoutChannelProvision,
  withoutProviderProvision,
  writeProvisionsRoot,
  writeProvisionsStateRoot,
  type ProviderProvisionInput,
  type VoxLoomProvisions,
} from "../src/config/provisions.ts";
import { mutateProvisionsRoot } from "../src/config/provision-mutations.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { runCli } from "../src/cli.ts";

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

function statefulRecorder() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const providers: Record<string, Record<string, unknown>> = {};
  const catalog: Record<string, Record<string, unknown>> = {};
  const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "runtime.config.upsert_provider") providers[String(params.provider_id)] = {
      base_url: params.base_url, api_key: params.api_key, request_profile: params.request_profile,
    };
    if (method === "runtime.config.upsert_model") catalog[String(params.model_id)] = {
      provider: params.provider_id, model: params.upstream_model, capabilities: params.capabilities, api_format: params.api_format,
      // As the Runtime does: a submitted profile is stamped user-owned, an empty one clears it.
      ...(typeof params.reasoning_profile === "object" && params.reasoning_profile !== null && Object.keys(params.reasoning_profile).length > 0
        ? { reasoning_profile: { ...params.reasoning_profile, source: "user" } } : {}),
    };
    if (method === "runtime.config.delete_model") delete catalog[String(params.model_id)];
    if (method === "runtime.config.delete_provider") {
      delete providers[String(params.provider_id)];
      for (const [modelId, model] of Object.entries(catalog)) {
        if (model.provider === params.provider_id) delete catalog[modelId];
      }
    }
    return { config: { providers, catalog } };
  };
  return { calls, providers, catalog, runtimeConfig };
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

function sharedProvider(providerId: string, models: string[], sharedModels = models): ProviderProvisionInput {
  return {
    providerId,
    label: providerId,
    baseUrl: "https://api.example/v1",
    apiKey: "sk-shared",
    apiFormat: "openai",
    models,
    sharedModels,
  };
}
const channel = {
  key: "shared-bot",
  displayName: "共享机器人",
  clientId: "ding-shared",
  robotCode: "robot-shared",
  clientSecret: "secret-shared",
};

test("shared request profiles survive redaction and Zen to Go changes", () => {
  const zen = sharedProviderView({ ...provider, baseUrl: "https://opencode.ai/zen/v1" });
  expect(zen).toMatchObject({ requestProfile: "opencode-zen" });
  expect(JSON.stringify(zen)).not.toContain("opencode.ai");
  expect(sharedProviderView(zen)).toEqual(zen);
  const go = sharedProviderView({ ...provider, baseUrl: "https://opencode.ai/zen/go/v1" });
  expect(go).toMatchObject({ requestProfile: "opencode-go" });
  expect(sharedProviderView(go)).toEqual(go);
  const snapshot = readSharedProvisionsRoot(fixture().root);
  expect(provisionsDigest({ ...snapshot, providers: [zen] })).not.toBe(provisionsDigest({ ...snapshot, providers: [go] }));
});

test("tenant provider aliases preserve the profile and configured model wire format", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), {
    ...provider, baseUrl: "https://opencode.ai/zen/v1",
  }));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  try {
    const runtime = statefulRecorder();
    runtime.providers[provider.providerId] = { base_url: "https://owner.example/v1" };
    const report = await applyTenantProvisions({ root: tenant.root, registry, credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig: runtime.runtimeConfig, proxy });
    expect(report.errors).toEqual([]);
    const managed = runtime.calls.find((call) => call.method === "runtime.config.upsert_provider")!;
    expect(managed.params.provider_id).not.toBe(provider.providerId);
    expect(managed.params).toMatchObject({ request_profile: "opencode-zen", api_format: "openai" });
    expect(runtime.calls.find((call) => call.method === "runtime.config.upsert_model")?.params).toMatchObject({ api_format: "openai" });
  } finally { registry.close(); }
});

test("managed catalog upgrades missing api format without resetting probed metadata", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  try {
    const runtime = statefulRecorder();
    const options = { root: tenant.root, registry, credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig: runtime.runtimeConfig, proxy };
    await applyTenantProvisions(options);
    runtime.catalog["shared-openai.gpt-4o"] = { provider: "shared-openai", model: "gpt-4o", capabilities: ["text_generation", "vision"], purpose: ["coding"], label: "Probed model", compatibility: { tool_choice: false } };
    runtime.calls.length = 0;
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(runtime.calls.find((call) => call.method === "runtime.config.upsert_model")?.params).toMatchObject({ api_format: "openai", capabilities: ["text_generation", "vision", "image_input", "pdf_input"], purpose: ["coding"], label: "Probed model" });
  } finally { registry.close(); }
});

test("provisions persist and share a provider without an API key", () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), {
    ...provider, apiKey: "   ",
  }));
  expect(readProvisionsRoot(platform.root).providers[0]?.apiKey).toBe("");
  expect(presentProvisions(readProvisionsRoot(platform.root)).providers[0]?.apiKeyConfigured).toBe(false);
  distributeProvisions(platform.root, tenant.root);
  expect(readSharedProvisionsRoot(tenant.root).providers[0]?.models).toEqual(["gpt-4o"]);
});

test("provisions CLI accepts an omitted or explicitly empty API key", async () => {
  const platform = fixture();
  for (const keyArgs of [[], ["--api-key", ""], ["--api-key="]]) {
    const result = await runCli([
      "--data-dir", platform.root, "provisions", "add-provider", "--provider", "local",
      "--label", "Local", "--base-url", "http://127.0.0.1:1234/v1", "--models", "local-model",
      ...keyArgs, "--json",
    ]);
    expect(result.code).toBe(0);
    expect(readProvisionsRoot(platform.root).providers[0]).toMatchObject({
      providerId: "local", apiKey: "", sharedModels: ["local-model"],
    });
  }
  const missingValue = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider", "--provider", "local",
    "--label", "Local", "--base-url", "http://127.0.0.1:1234/v1", "--api-key", "--json",
  ]);
  expect(missingValue.code).toBe(2);
  expect(missingValue.stderr).toContain("--api-key requires a value");
});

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

test("provisions add-provider authorizes registered models by default and --no-share opts out", async () => {
  const platform = fixture();
  const added = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "shared-openai", "--label", "Shared OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-shared",
    "--models", "gpt-4o,gpt-4o-mini", "--json",
  ]);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({
    providers: [{ providerId: "shared-openai", sharedModels: ["gpt-4o", "gpt-4o-mini"] }],
  });
  const tenant = fixture();
  expect(distributeProvisions(platform.root, tenant.root).providers[0]?.models).toEqual(["gpt-4o", "gpt-4o-mini"]);
  const held = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "held-openai", "--label", "Held OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-held",
    "--models", "gpt-4o", "--no-share",
  ]);
  expect(held.code).toBe(0);
  expect(held.stderr).toContain("registered without shared models");
  const heldPayload = JSON.parse(held.stdout) as { providers: Array<{ providerId: string; sharedModels: string[] }> };
  expect(heldPayload.providers.find((item) => item.providerId === "held-openai")).toMatchObject({ sharedModels: [] });
  expect(distributeProvisions(platform.root, tenant.root).providers).toEqual([
    expect.objectContaining({ providerId: "shared-openai" }),
  ]);
  const plain = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "plain-openai", "--label", "Plain OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-plain",
    "--models", "gpt-4o",
  ]);
  expect(plain.code).toBe(0);
  expect(plain.stderr).toBe("");
  const empty = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "empty-openai", "--label", "Empty OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-empty",
    "--no-share",
  ]);
  expect(empty.code).toBe(0);
  expect(empty.stderr).toBe("");
  const shared = await runCli([
    "--data-dir", platform.root, "provisions", "share",
    "--provider", "held-openai", "--models", "gpt-4o", "--json",
  ]);
  expect(shared.code).toBe(0);
  const sharedPayload = JSON.parse(shared.stdout) as { providers: Array<{ providerId: string; sharedModels: string[] }> };
  expect(sharedPayload.providers.find((item) => item.providerId === "held-openai")).toMatchObject({ sharedModels: ["gpt-4o"] });
  const narrowed = await runCli([
    "--data-dir", platform.root, "provisions", "share",
    "--provider", "shared-openai", "--models", "gpt-4o", "--json",
  ]);
  expect(narrowed.code).toBe(0);
  const rotated = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "shared-openai", "--label", "Shared OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-rotated",
    "--models", "gpt-4o,gpt-4o-mini",
  ]);
  expect(rotated.code).toBe(0);
  expect(rotated.stderr).toBe("");
  const rotatedPayload = JSON.parse(rotated.stdout) as { providers: Array<{ providerId: string; sharedModels: string[] }> };
  expect(rotatedPayload.providers.find((item) => item.providerId === "shared-openai")).toMatchObject({ sharedModels: ["gpt-4o"] });
  const rotatedAway = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "shared-openai", "--label", "Shared OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-rotated",
    "--models", "gpt-4o-mini",
  ]);
  expect(rotatedAway.code).toBe(0);
  expect(rotatedAway.stderr).toContain("share no longer covers gpt-4o");
  const rotatedAwayPayload = JSON.parse(rotatedAway.stdout) as { providers: Array<{ providerId: string; sharedModels: string[] }> };
  expect(rotatedAwayPayload.providers.find((item) => item.providerId === "shared-openai")).toMatchObject({ sharedModels: [] });
  const reauthorized = await runCli([
    "--data-dir", platform.root, "provisions", "share",
    "--provider", "shared-openai", "--models", "gpt-4o-mini", "--json",
  ]);
  expect(reauthorized.code).toBe(0);

  const badShare = await runCli([
    "--data-dir", platform.root, "provisions", "share",
    "--provider", "shared-openai", "--models", "gpt-4o-mini,ghost-model",
  ]);
  expect(badShare.code).toBe(2);
  expect(badShare.stderr).toContain("not registered");
  const withdrawn = await runCli([
    "--data-dir", platform.root, "provisions", "share",
    "--provider", "held-openai",
  ]);
  expect(withdrawn.code).toBe(0);
  expect(withdrawn.stderr).toContain("share withdrawn");
  const withdrawnPayload = JSON.parse(withdrawn.stdout) as { providers: Array<{ providerId: string; sharedModels: string[] }> };
  expect(withdrawnPayload.providers.find((item) => item.providerId === "held-openai")).toMatchObject({ sharedModels: [] });
  const distributed = distributeProvisions(platform.root, tenant.root).providers.map((provider) => provider.providerId);
  expect(distributed).toContain("shared-openai");
  expect(distributed).toContain("plain-openai");
  expect(distributed).not.toContain("held-openai");
  expect(distributed).not.toContain("empty-openai");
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
  const first = statefulRecorder();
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
      request_profile: "standard",
    },
  }, {
    method: "runtime.config.upsert_model",
    params: {
      model_id: "shared-openai.gpt-4o",
      provider_id: "shared-openai",
      upstream_model: "gpt-4o",
      label: "Shared OpenAI gpt-4o",
      capabilities: ["text_generation", "streaming", "tool_use", "image_input", "pdf_input"],
      api_format: "openai",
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

  first.calls.length = 0;
  const replay = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: first.runtimeConfig,
    proxy,
  });
  expect(replay.applied).toEqual([]);
  expect(first.calls).toEqual([
    { method: "runtime.config.get", params: {} },
    { method: "runtime.config.upsert_provider", params: {
      provider_id: "shared-openai", label: "Shared OpenAI", base_url: "http://127.0.0.1:9/p/shared-openai",
      api_key: "proxy-token", api_format: "openai", request_profile: "standard",
    } },
  ]);
  expect(registry.listConnections().length).toBe(1);
  registry.close();
});

test("concurrent tenant provision applies retain channel ownership for the next restart", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withChannelProvision(
    withProviderProvision(readProvisionsRoot(platform.root), provider), channel,
  ));
  distributeProvisions(platform.root, tenant.root);
  const firstRegistry = Registry.open(tenant.registryDb);
  const secondRegistry = Registry.open(tenant.registryDb);
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const config = (pause: boolean): ProvisionRuntimeConfig => async (method) => {
    if (method === "runtime.config.get") {
      if (pause) { firstEntered.resolve(); await releaseFirst.promise; }
      else secondEntered.resolve();
    }
    return { config: { providers: {}, catalog: {} } };
  };
  try {
    const first = applyTenantProvisions({ root: tenant.root, registry: firstRegistry,
      credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig: config(true), proxy });
    await firstEntered.promise;
    const second = applyTenantProvisions({ root: tenant.root, registry: secondRegistry,
      credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig: config(false), proxy });
    const reachedBeforeRelease = await Promise.race([
      secondEntered.promise.then(() => true), Bun.sleep(100).then(() => false),
    ]);
    if (reachedBeforeRelease) await second;
    releaseFirst.resolve();
    const reports = await Promise.all([first, second]);
    expect(reports.flatMap(report => report.errors)).toEqual([]);
    const connections = firstRegistry.listConnections();
    expect(connections).toHaveLength(1);
    expect(readProvisionsStateRoot(tenant.root)?.channels["shared-bot"]?.connectionId).toBe(connections[0]!.connectionId);
  } finally {
    releaseFirst.resolve();
    firstRegistry.close();
    secondRegistry.close();
  }
});

test("unchanged provisions refresh a restarted proxy without resetting model capabilities", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const catalog: Record<string, Record<string, unknown>> = {};
  let connection: Record<string, unknown> = {};
  const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "runtime.config.upsert_provider") connection = { ...params };
    if (method === "runtime.config.upsert_model") catalog[String(params.model_id)] = { ...params };
    return { config: { providers: {}, catalog } };
  };
  try {
    await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig, proxy });
    catalog["shared-openai.gpt-4o"]!.capabilities = ["text_generation", "vision", "tool_call"];
    calls.length = 0;
    const report = await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig,
      proxy: { url: "http://127.0.0.1:43210/", token: "new-parent-token" } });
    expect(report.errors).toEqual([]);
    expect(connection).toMatchObject({ base_url: "http://127.0.0.1:43210/p/shared-openai", api_key: "new-parent-token" });
    expect(calls.filter(call => call.method === "runtime.config.upsert_model")).toEqual([]);
    expect(catalog["shared-openai.gpt-4o"]!.capabilities).toEqual(["text_generation", "vision", "tool_call"]);
  } finally { registry.close(); }
});

test("unchanged provision refresh failures retain management state and report errors", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  try {
    await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig: recorder().runtimeConfig, proxy });
    const managed = readProvisionsStateRoot(tenant.root)!.providers;
    const missing = await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig: recorder().runtimeConfig, proxy: null });
    expect(missing.errors).toEqual(["provider shared-openai: platform LLM proxy endpoint missing"]);
    expect(readProvisionsStateRoot(tenant.root)!.providers).toEqual(managed);
    const failed = await applyTenantProvisions({ root: tenant.root, registry, credentials, proxy,
      runtimeConfig: async (method) => {
        if (method === "runtime.config.upsert_provider") throw new Error("refresh failed");
        return { config: { providers: { "shared-openai": { base_url: `${proxy.url}/p/shared-openai` } }, catalog: {} } };
      } });
    expect(failed.errors).toEqual(["provider shared-openai: refresh failed"]);
    expect(readProvisionsStateRoot(tenant.root)!.providers).toEqual(managed);
  } finally { registry.close(); }
});

test("partial provisioning retries failed models and leaves colliding private models untouched", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), {
    ...provider, models: ["good", "collision", "failing"], sharedModels: ["good", "collision", "failing"],
  }));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const foreignModel = { provider: "tenant-private", model: "private", capabilities: ["vision"] };
  const catalog: Record<string, Record<string, unknown>> = { "shared-openai.collision": foreignModel };
  const providers: Record<string, Record<string, unknown>> = {};
  const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
    if (method === "runtime.config.upsert_provider") providers[String(params.provider_id)] = { ...params };
    if (method === "runtime.config.upsert_model" && params.model_id === "shared-openai.failing") throw new Error("catalog unavailable");
    if (method === "runtime.config.upsert_model") catalog[String(params.model_id)] = { ...params, provider: params.provider_id };
    return { config: { providers, catalog } };
  };
  try {
    const first = await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig, proxy });
    expect(first.errors).toEqual(["model shared-openai.failing: catalog unavailable"]);
    const shared = readProvisionsStateRoot(tenant.root)!.providers["shared-openai"]!;
    expect(shared.models).toEqual(["good", "collision"]);
    expect(shared.modelIds?.collision).not.toBe("shared-openai.collision");
    expect(catalog[shared.modelIds!.collision!]).toMatchObject({ provider: "shared-openai", upstream_model: "collision" });
    catalog["shared-openai.good"]!.capabilities = ["text_generation", "vision", "tool_call"];
    const second = await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig,
      proxy: { url: "http://127.0.0.1:43210", token: "new-parent-token" } });
    expect(second.errors).toEqual(first.errors);
    expect(providers["shared-openai"]).toMatchObject({ base_url: "http://127.0.0.1:43210/p/shared-openai", api_key: "new-parent-token" });
    expect(catalog["shared-openai.good"]).toMatchObject({ provider: "shared-openai", capabilities: ["text_generation", "vision", "tool_call"] });
    expect(catalog["shared-openai.collision"]).toEqual(foreignModel);
    expect(readProvisionsStateRoot(tenant.root)!.providers["shared-openai"]?.models).toEqual(["good", "collision"]);
  } finally { registry.close(); }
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
  const calls = statefulRecorder();
  await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig: calls.runtimeConfig, proxy });
  const created = registry.listConnections()[0]!;

  let updated = withChannelProvision(readProvisionsRoot(platform.root), { ...channel, clientSecret: "rotated" });
  updated = withoutProviderProvision(updated, "shared-openai");
  writeProvisionsRoot(platform.root, updated);
  distributeProvisions(platform.root, tenant.root);
  calls.calls.length = 0;
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: calls.runtimeConfig,
    proxy,
  });
  expect(report.errors).toEqual([]);
  expect(calls.calls).toEqual([
    { method: "runtime.config.get", params: {} },
    { method: "runtime.config.delete_model", params: { model_id: "shared-openai.gpt-4o" } },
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
    runtimeConfig: calls.runtimeConfig,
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

test("a shared provider with an account-owned ID receives a separate runtime binding", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const privateProvider = { label: "Own OpenAI", base_url: "https://account.example/v1" };
  const privateModel = { provider: "shared-openai", model: "own-gpt-4o", capabilities: ["vision"] };
  const providers: Record<string, Record<string, unknown>> = { "shared-openai": privateProvider };
  const catalog: Record<string, Record<string, unknown>> = { "shared-openai.gpt-4o": privateModel };
  const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
    if (method === "runtime.config.get") return { config: { providers, catalog } };
    if (method === "runtime.config.upsert_provider") providers[String(params.provider_id)] = { ...params };
    if (method === "runtime.config.upsert_model") catalog[String(params.model_id)] = {
      provider: params.provider_id, model: params.upstream_model, capabilities: params.capabilities, api_format: params.api_format,
    };
    if (method === "runtime.config.delete_model") delete catalog[String(params.model_id)];
    if (method === "runtime.config.delete_provider") delete providers[String(params.provider_id)];
    return { ok: true };
  };
  const first = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig,
    proxy,
  });
  expect(first.errors).toEqual([]);
  const state = readProvisionsStateRoot(tenant.root)?.providers["shared-openai"];
  expect(state?.runtimeProviderId).toBeDefined();
  expect(state?.runtimeProviderId).not.toBe("shared-openai");
  expect(state?.modelIds?.["gpt-4o"]).toBeDefined();
  expect(state?.modelIds?.["gpt-4o"]).not.toBe("shared-openai.gpt-4o");
  expect(providers["shared-openai"]).toEqual(privateProvider);
  expect(catalog["shared-openai.gpt-4o"]).toEqual(privateModel);
  expect(providers[state!.runtimeProviderId!]).toMatchObject({ base_url: `${proxy.url}/p/shared-openai` });
  expect(catalog[state!.modelIds!["gpt-4o"]!]).toMatchObject({ provider: state!.runtimeProviderId, model: "gpt-4o" });
  const second = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig,
    proxy,
  });
  expect(second.errors).toEqual([]);
  expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]).toEqual(state);
  writeProvisionsRoot(platform.root, withoutProviderProvision(readProvisionsRoot(platform.root), "shared-openai"));
  distributeProvisions(platform.root, tenant.root);
  const removed = await applyTenantProvisions({ root: tenant.root, registry, credentials, runtimeConfig, proxy });
  expect(removed.errors).toEqual([]);
  expect(providers["shared-openai"]).toEqual(privateProvider);
  expect(catalog["shared-openai.gpt-4o"]).toEqual(privateModel);
  expect(providers[state!.runtimeProviderId!]).toBeUndefined();
  expect(catalog[state!.modelIds!["gpt-4o"]!]).toBeUndefined();
  registry.close();
});

test("an old provision state never takes over a provider now owned by the account", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  writeProvisionsStateRoot(tenant.root, { digest: "old", appliedAt: "old", errors: [], channels: {}, providers: {
    "shared-openai": { digest: "old", models: ["gpt-4o"] },
  } });
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const runtime = statefulRecorder();
  const privateProvider = { base_url: "https://private.invalid/v1" };
  const privateModel = { provider: "shared-openai", model: "own-gpt", capabilities: ["vision"] };
  runtime.providers["shared-openai"] = privateProvider;
  runtime.catalog["shared-openai.gpt-4o"] = privateModel;
  try {
    const applied = await applyTenantProvisions({ root: tenant.root, registry, credentials,
      runtimeConfig: runtime.runtimeConfig, proxy });
    expect(applied.errors).toEqual([]);
    expect(runtime.providers["shared-openai"]).toEqual(privateProvider);
    expect(runtime.catalog["shared-openai.gpt-4o"]).toEqual(privateModel);
    expect(runtime.calls.filter(call => call.method === "runtime.config.upsert_provider")
      .every(call => call.params.provider_id !== "shared-openai")).toBe(true);
    const state = readProvisionsStateRoot(tenant.root)?.providers["shared-openai"];
    expect(state?.runtimeProviderId).toBeDefined();
    expect(state?.runtimeProviderId).not.toBe("shared-openai");
  } finally { registry.close(); }
});

test("an old provision state keeps its existing model ID and probed capabilities", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  writeProvisionsStateRoot(tenant.root, { digest: "old", appliedAt: "old", errors: [], channels: {}, providers: {
    "shared-openai": { digest: "old", models: ["gpt-4o"] },
  } });
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const runtime = statefulRecorder();
  runtime.providers["shared-openai"] = { base_url: "http://127.0.0.1:38975/p/shared-openai" };
  runtime.catalog["shared-openai.gpt-4o"] = { provider: "shared-openai", model: "gpt-4o",
    capabilities: ["text_generation", "vision"] };
  try {
    expect((await applyTenantProvisions({ root: tenant.root, registry, credentials,
      runtimeConfig: runtime.runtimeConfig, proxy })).errors).toEqual([]);
    expect(runtime.calls.filter(call => call.method === "runtime.config.upsert_model")).toHaveLength(1);
    expect(runtime.catalog["shared-openai.gpt-4o"]?.api_format).toBe("openai");
    expect(runtime.catalog["shared-openai.gpt-4o"]?.capabilities).toEqual(["text_generation", "vision", "image_input", "pdf_input"]);
    expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]).toMatchObject({
      runtimeProviderId: "shared-openai", modelIds: { "gpt-4o": "shared-openai.gpt-4o" },
    });
  } finally { registry.close(); }
});

test("a stale platform proxy port is rebound without resetting probed capabilities", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const catalog: Record<string, Record<string, unknown>> = {
    "shared-openai.gpt-4o": { provider: "shared-openai", capabilities: ["text_generation", "vision", "tool_call"] },
  };
  const providers: Record<string, Record<string, unknown>> = {
    "shared-openai": { base_url: "http://127.0.0.1:38975/p/shared-openai", api_format: "openai" },
  };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "runtime.config.upsert_provider") providers[String(params.provider_id)] = { ...params };
    if (method === "runtime.config.upsert_model") catalog[String(params.model_id)] = { ...params, provider: params.provider_id };
    return { config: { providers, catalog } };
  };
  try {
    const report = await applyTenantProvisions({
      root: tenant.root, registry, credentials, runtimeConfig,
      proxy: { url: "http://127.0.0.1:43615", token: "live-parent-token" },
    });
    expect(report.errors).toEqual([]);
    expect(providers["shared-openai"]).toMatchObject({
      base_url: "http://127.0.0.1:43615/p/shared-openai", api_key: "live-parent-token",
    });
    expect(catalog["shared-openai.gpt-4o"]!.capabilities).toEqual(["text_generation", "vision", "tool_call", "image_input", "pdf_input"]);
    expect(catalog["shared-openai.gpt-4o"]!.api_format).toBe("openai");
    expect(calls.filter(call => call.method === "runtime.config.upsert_model")).toHaveLength(1);
    expect(readProvisionsStateRoot(tenant.root)?.providers["shared-openai"]?.models).toEqual(["gpt-4o"]);
  } finally { registry.close(); }
});

test("models already registered through the proxy are re-synced, not treated as collisions", async () => {
  const platform = fixture();
  const tenant = fixture();
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), provider));
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  const credentials = CredentialStore.open(tenant.credentialsFile);
  const calls = recorder();
  const selfOwned: ProvisionRuntimeConfig = async (method, params) => {
    if (method === "runtime.config.get") {
      return {
        config: {
          providers: { "shared-openai": { base_url: `${proxy.url}/p/shared-openai` } },
          catalog: { "shared-openai.gpt-4o": { provider: "shared-openai" } },
        },
      };
    }
    return calls.runtimeConfig(method, params);
  };
  const report = await applyTenantProvisions({
    root: tenant.root,
    registry,
    credentials,
    runtimeConfig: selfOwned,
    proxy,
  });
  expect(report.errors).toEqual([]);
  expect(calls.calls.find((call) => call.method === "runtime.config.upsert_model")?.params).toMatchObject({ api_format: "openai" });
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
    if (method === "runtime.config.upsert_model") throw new Error("catalog unavailable");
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

test("default model provisions round-trip, validate shared membership and bump the revision", () => {
  const platform = fixture();
  let payload = withProviderProvision(readProvisionsRoot(platform.root), provider);
  payload = withDefaultModel(payload, { providerId: "shared-openai", model: "gpt-4o" });
  expect(payload.revision).toBe(3);
  expect(payload.defaultModel).toEqual({ providerId: "shared-openai", model: "gpt-4o" });
  expect(presentProvisions(payload).defaultModel).toEqual({ providerId: "shared-openai", model: "gpt-4o" });
  writeProvisionsRoot(platform.root, payload);
  expect(readProvisionsRoot(platform.root).defaultModel).toEqual({ providerId: "shared-openai", model: "gpt-4o" });

  const cleared = withDefaultModel(payload, null);
  expect(cleared.revision).toBe(4);
  expect(cleared.defaultModel).toBeNull();
  expect(() => withDefaultModel(payload, { providerId: "shared-openai", model: "ghost" })).toThrow("not shared");
  expect(() => withDefaultModel(payload, { providerId: "ghost", model: "gpt-4o" })).toThrow("not found");

  // Revoking the share also clears a default that pointed at the revoked model.
  const revoked = withProviderProvision(payload, { ...provider, sharedModels: [] });
  expect(revoked.defaultModel).toBeNull();
  expect(effectiveDefaultModel(revoked)).toBeNull();
});

test("distribute carries only a still-shared default model", () => {
  const platform = fixture();
  const tenant = fixture();
  let payload = withProviderProvision(readProvisionsRoot(platform.root), provider);
  payload = withDefaultModel(payload, { providerId: "shared-openai", model: "gpt-4o" });
  writeProvisionsRoot(platform.root, payload);
  expect(distributeProvisions(platform.root, tenant.root).defaultModel).toEqual({
    providerId: "shared-openai",
    model: "gpt-4o",
  });
  expect(readSharedProvisionsRoot(tenant.root).defaultModel).toEqual({
    providerId: "shared-openai",
    model: "gpt-4o",
  });

  // Narrowing the share drops the configured default from the tenant view.
  writeProvisionsRoot(platform.root, withProviderProvision(readProvisionsRoot(platform.root), {
    ...provider, models: ["gpt-4o", "gpt-4o-mini"], sharedModels: ["gpt-4o-mini"],
  }));
  expect(distributeProvisions(platform.root, tenant.root).defaultModel).toBeNull();
});

test("default model resolution uses only the configured shared default and skips revoked shares", () => {
  const platform = fixture();
  let payload = withProviderProvision(readProvisionsRoot(platform.root), sharedProvider("first", ["a"]));
  payload = withProviderProvision(payload, sharedProvider("second", ["b", "c"]));
  payload = withDefaultModel(payload, { providerId: "first", model: "a" });
  writeProvisionsRoot(platform.root, payload);
  const catalog = {
    "first:a": { provider: "first", model: "a" },
    "second:b": { provider: "second", model: "b" },
    "second:c": { provider: "second", model: "c" },
  };
  expect(resolveDefaultModel(platform.root, catalog)).toMatchObject({ modelId: "first:a", providerId: "first", model: "a" });

  // A revoked share is never replaced by another provider: insertion order is not a selection algorithm.
  const revokedFirst = withProviderProvision(payload, sharedProvider("first", ["a"], []));
  writeProvisionsRoot(platform.root, { ...revokedFirst, defaultModel: { providerId: "first", model: "a" } });
  expect(effectiveDefaultModel(revokedFirst)).toBeNull();
  expect(resolveDefaultModel(platform.root, catalog)).toBeNull();

  // Shared providers without a configured default do not create one implicitly.
  const unconfigured = withProviderProvision(readProvisionsRoot(platform.root), sharedProvider("second", ["b", "c"]));
  writeProvisionsRoot(platform.root, unconfigured);
  expect(effectiveDefaultModel(unconfigured)).toBeNull();
  expect(resolveDefaultModel(platform.root, catalog)).toBeNull();

  // A shared model that the runtime catalog does not carry is unavailable, not guessed.
  const missing = withProviderProvision(readProvisionsRoot(platform.root), sharedProvider("only", ["missing"]));
  writeProvisionsRoot(platform.root, withDefaultModel(missing, { providerId: "only", model: "missing" }));
  expect(resolveDefaultModel(platform.root, catalog)).toBeNull();
});

test("default resolution obeys the managed provider and model mapping instead of colliding private entries", () => {
  const platform = fixture();
  writeProvisionsRoot(platform.root, withDefaultModel(withProviderProvision(readProvisionsRoot(platform.root), provider), {
    providerId: provider.providerId, model: "gpt-4o",
  }));
  writeProvisionsStateRoot(platform.root, {
    digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
    providers: { [provider.providerId]: {
      digest: "fixture", models: ["gpt-4o"], runtimeProviderId: "voxloom-shared-alias", modelIds: { "gpt-4o": "managed-model" },
    } },
  });
  const catalog = {
    "private-model": { provider: provider.providerId, upstream_model: "gpt-4o" },
    "unmanaged-duplicate": { provider: "voxloom-shared-alias", upstream_model: "gpt-4o" },
    "managed-model": { provider: "voxloom-shared-alias", upstream_model: "gpt-4o" },
  };
  expect(resolveDefaultModel(platform.root, catalog)?.modelId).toBe("managed-model");
  const { "managed-model": _removed, ...withoutManaged } = catalog;
  expect(resolveDefaultModel(platform.root, withoutManaged)).toBeNull();
  expect(resolveDefaultModel(platform.root, { ...catalog, "managed-model": { provider: "private", upstream_model: "gpt-4o" } })).toBeNull();
});

test("a distributed default without applied state never selects a colliding private model", () => {
  const platform = fixture(), tenant = fixture();
  writeProvisionsRoot(platform.root, withDefaultModel(withProviderProvision(readProvisionsRoot(platform.root), provider), {
    providerId: provider.providerId, model: "gpt-4o",
  }));
  distributeProvisions(platform.root, tenant.root);
  expect(resolveDefaultModel(tenant.root, { private: { provider: provider.providerId, model: "gpt-4o" } })).toBeNull();
});

test("default resolution refuses unreadable managed state instead of falling back to a private provider", () => {
  const platform = fixture();
  writeProvisionsRoot(platform.root, withDefaultModel(withProviderProvision(readProvisionsRoot(platform.root), provider), {
    providerId: provider.providerId, model: "gpt-4o",
  }));
  writeProvisionsStateRoot(platform.root, { digest: "fixture", appliedAt: "fixture", errors: [], channels: {}, providers: {} });
  writeFileSync(join(platform.root, "provisions-state.json"), "broken");
  expect(resolveDefaultModel(platform.root, { "private-model": { provider: provider.providerId, model: "gpt-4o" } })).toBeNull();
});

test("provisions CLI sets and clears the default shared model", async () => {
  const platform = fixture();
  const added = await runCli([
    "--data-dir", platform.root, "provisions", "add-provider",
    "--provider", "shared-openai", "--label", "Shared OpenAI",
    "--base-url", "https://api.example/v1", "--api-key", "sk-shared",
    "--models", "gpt-4o,gpt-4o-mini", "--json",
  ]);
  expect(added.code).toBe(0);
  const set = await runCli([
    "--data-dir", platform.root, "provisions", "set-default-model",
    "--provider", "shared-openai", "--model", "gpt-4o", "--json",
  ]);
  expect(set.code).toBe(0);
  expect(JSON.parse(set.stdout)).toMatchObject({ defaultModel: { providerId: "shared-openai", model: "gpt-4o" } });
  const invalid = await runCli([
    "--data-dir", platform.root, "provisions", "set-default-model",
    "--provider", "shared-openai", "--model", "ghost",
  ]);
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain("not shared");
  const cleared = await runCli([
    "--data-dir", platform.root, "provisions", "clear-default-model", "--json",
  ]);
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).defaultModel).toBeNull();
});

test("a reasoning declaration reaches the shared view, the digest and the Runtime upsert, and a change or removal is re-applied", async () => {
  const platform = fixture();
  const tenant = fixture();
  const declared = { "gpt-4o": { levels: ["none", "low", "high"], default: "high" } };
  const before = withProviderProvision(readProvisionsRoot(platform.root), provider);
  const withDeclaration = withProviderProvision(before, { ...provider, reasoning: declared });
  // Declarations are non-secret and shared; they change the digest so tenants resync, and the credential never rides along.
  expect(sharedProviderView(withDeclaration.providers[0]!)).toMatchObject({ reasoning: declared });
  expect(provisionsDigest(withDeclaration)).not.toBe(provisionsDigest(before));
  expect(sharedProviderView(before.providers[0]!)).not.toHaveProperty("reasoning");
  // Re-saving the provider without `reasoning` keeps them; `{}` clears; a model that leaves the provider drops its declaration.
  expect(withProviderProvision(withDeclaration, { ...provider }).providers[0]!.reasoning).toEqual(declared);
  expect(withProviderProvision(withDeclaration, { ...provider, reasoning: {} }).providers[0]).not.toHaveProperty("reasoning");
  expect(withProviderProvision(withDeclaration, { ...provider, models: ["other"], sharedModels: ["other"] }).providers[0]).not.toHaveProperty("reasoning");
  expect(() => withProviderProvision(before, { ...provider, reasoning: { absent: { levels: ["low"] } } })).toThrow(/not registered/u);

  writeProvisionsRoot(platform.root, withDeclaration);
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  try {
    const runtime = statefulRecorder();
    const options = { root: tenant.root, registry, credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig: runtime.runtimeConfig, proxy };
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    const upsert = () => runtime.calls.filter(call => call.method === "runtime.config.upsert_model");
    expect(upsert()).toHaveLength(1);
    expect(upsert()[0]!.params.reasoning_profile).toEqual({ param_format: "openai_reasoning_effort", levels: ["none", "low", "high"], default: "high" });
    const modelId = Object.keys(runtime.catalog)[0]!;
    expect(runtime.catalog[modelId]!.reasoning_profile).toMatchObject({ source: "user" });

    // Unchanged declaration: the retained row is not rewritten.
    runtime.calls.length = 0;
    writeProvisionsRoot(platform.root, withProviderProvision(withDeclaration, { ...provider, label: "Renamed" }));
    distributeProvisions(platform.root, tenant.root);
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(upsert()).toHaveLength(0);

    // A changed declaration is sent again, even though the model itself is retained.
    writeProvisionsRoot(platform.root, withProviderProvision(withDeclaration, { ...provider, reasoning: { "gpt-4o": { levels: ["low", "high"] } } }));
    distributeProvisions(platform.root, tenant.root);
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(upsert()).toHaveLength(1);
    expect(upsert()[0]!.params.reasoning_profile).toEqual({ param_format: "openai_reasoning_effort", levels: ["low", "high"] });

    // A removed declaration clears the profile this provisioning put there.
    writeProvisionsRoot(platform.root, withProviderProvision(withDeclaration, { ...provider, reasoning: {} }));
    distributeProvisions(platform.root, tenant.root);
    runtime.calls.length = 0;
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(upsert()).toHaveLength(1);
    expect(upsert()[0]!.params.reasoning_profile).toEqual({});
    expect(runtime.catalog[modelId]).not.toHaveProperty("reasoning_profile");
  } finally { registry.close(); }
});

test("a declared budget profile round-trips through the Runtime's own normalisation without being re-sent on reconcile", async () => {
  const { userReasoningProfile } = await import("../node_modules/@aerie/agent-core/src/rpc-server/model-config-write.ts");
  const platform = fixture();
  const tenant = fixture();
  const anthropic = { ...provider, providerId: "shared-claude", apiFormat: "anthropic" as const, models: ["claude-x", "claude-always"], sharedModels: ["claude-x", "claude-always"] };
  const declared = {
    "claude-x": { paramFormat: "anthropic_thinking" as const, budget: { min: 1024, max: 64000 }, default: 8000, effortLevels: ["minimal", "low", "high", "none"], offAllowed: true },
    "claude-always": { paramFormat: "anthropic_thinking_required" as const, budget: { min: 2048, max: 32000 } },
  };
  // Pairing is enforced where the provision is saved too: a budget format on the wrong face is refused.
  expect(() => withProviderProvision(readProvisionsRoot(platform.root), { ...provider, reasoning: { "gpt-4o": { paramFormat: "anthropic_thinking", budget: { min: 1, max: 2 } } } })).toThrow(/works only on an anthropic provider/u);
  const plan = withProviderProvision(readProvisionsRoot(platform.root), { ...anthropic, reasoning: declared });
  writeProvisionsRoot(platform.root, plan);
  distributeProvisions(platform.root, tenant.root);
  const registry = Registry.open(tenant.registryDb);
  try {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const providers: Record<string, Record<string, unknown>> = {};
    const catalog: Record<string, Record<string, unknown>> = {};
    const runtimeConfig: ProvisionRuntimeConfig = async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "runtime.config.upsert_provider") providers[String(params.provider_id)] = { base_url: params.base_url };
      if (method === "runtime.config.upsert_model") {
        const stored = userReasoningProfile(params);
        catalog[String(params.model_id)] = { provider: params.provider_id, model: params.upstream_model, capabilities: params.capabilities, api_format: params.api_format,
          ...(stored !== null && Object.keys(stored).length > 0 ? { reasoning_profile: stored } : {}) };
      }
      return { config: { providers, catalog } };
    };
    const options = { root: tenant.root, registry, credentials: CredentialStore.open(tenant.credentialsFile), runtimeConfig, proxy };
    const upserts = () => calls.filter(call => call.method === "runtime.config.upsert_model");
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(upserts()).toHaveLength(2);
    const sent = Object.fromEntries(upserts().map(call => [String(call.params.upstream_model), call.params.reasoning_profile]));
    expect(sent["claude-x"]).toEqual({ param_format: "anthropic_thinking", levels: { min: 1024, max: 64000 }, default: 8000, effort_levels: ["minimal", "low", "high", "none"], off_allowed: true });
    expect(sent["claude-always"]).toEqual({ param_format: "anthropic_thinking_required", levels: { min: 2048, max: 32000 } });
    // What the Runtime stored equals what was sent (plus source), so the next reconcile finds nothing to do.
    calls.length = 0;
    expect((await applyTenantProvisions(options)).errors).toEqual([]);
    expect(upserts()).toHaveLength(0);
  } finally { registry.close(); }
});
