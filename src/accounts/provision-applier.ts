import { randomUUID } from "node:crypto";

import {
  entryDigest,
  provisionsDigest,
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  writeProvisionsStateRoot,
  type ProvisionsState,
  type SharedProviderProvision,
} from "../config/provisions.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";

export interface ProvisionProxyEndpoint {
  url: string;
  token: string;
}

export type ProvisionRuntimeConfig = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export interface ProvisionApplyReport {
  digest: string;
  applied: string[];
  errors: string[];
}

type Connection = ReturnType<Registry["listConnections"]>[number];

function emptyState(digest: string): ProvisionsState {
  return { digest, appliedAt: "", errors: [], providers: {}, channels: {} };
}

export async function applyTenantProvisions(options: {
  root: string;
  registry: Registry;
  credentials: CredentialStore;
  runtimeConfig: ProvisionRuntimeConfig;
  proxy?: ProvisionProxyEndpoint | null;
}): Promise<ProvisionApplyReport> {
  let payload;
  try {
    payload = readSharedProvisionsRoot(options.root);
  } catch (error) {
    return { digest: "", applied: [], errors: [message(error)] };
  }
  const proxy = options.proxy === undefined ? proxyFromEnvironment() : options.proxy;
  const digest = provisionsDigest(payload);
  const state = readProvisionsStateRoot(options.root) ?? emptyState("");
  const applied: string[] = [];
  const errors: string[] = [];
  const providers: ProvisionsState["providers"] = {};
  const channels: ProvisionsState["channels"] = {};

  for (const provision of payload.providers) {
    const entry = entryDigest(provision);
    const known = state.providers[provision.providerId];
    if (known?.digest === entry) {
      providers[provision.providerId] = known;
      continue;
    }
    if (proxy === null) {
      if (known !== undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: platform LLM proxy endpoint missing`);
      continue;
    }
    try {
      await options.runtimeConfig("runtime.config.upsert_provider", {
        provider_id: provision.providerId,
        label: provision.label,
        base_url: `${proxy.url.replace(/\/+$/u, "")}/p/${provision.providerId}`,
        api_key: proxy.token,
        api_format: provision.apiFormat,
      });
      await syncProvisionModels(options, provision, known?.models ?? []);
      providers[provision.providerId] = { digest: entry, models: [...provision.models] };
      applied.push(`provider:${provision.providerId}`);
    } catch (error) {
      if (known !== undefined) providers[provision.providerId] = known;
      errors.push(`provider ${provision.providerId}: ${message(error)}`);
    }
  }
  for (const providerId of Object.keys(state.providers)) {
    if (payload.providers.some((item) => item.providerId === providerId)) continue;
    try {
      for (const modelId of state.providers[providerId]?.models ?? []) {
        await options.runtimeConfig("runtime.config.delete_model", {
          model_id: sharedModelId(providerId, modelId),
        });
      }
      await options.runtimeConfig("runtime.config.delete_provider", {
        provider_id: providerId,
      });
      applied.push(`provider:${providerId} removed`);
    } catch (error) {
      providers[providerId] = state.providers[providerId]!;
      errors.push(`provider ${providerId} removal: ${message(error)}`);
    }
  }

  const connections = options.registry.listConnections();
  for (const provision of payload.channels) {
    const entry = entryDigest(provision);
    const known = state.channels[provision.key];
    const current = connections.find((connection) =>
      connection.connectionId === known?.connectionId ||
      (connection.provider === "dingtalk" && connection.clientId === provision.clientId)
    ) ?? null;
    if (current !== null && known?.digest === entry) {
      channels[provision.key] = { digest: entry, connectionId: current.connectionId };
      continue;
    }
    try {
      const connection = current === null
        ? createProvisionedConnection(options, provision)
        : updateProvisionedConnection(options, current, provision);
      channels[provision.key] = { digest: entry, connectionId: connection.connectionId };
      applied.push(`channel:${provision.key}`);
    } catch (error) {
      errors.push(`channel ${provision.key}: ${message(error)}`);
      if (current !== null && known !== undefined) {
        channels[provision.key] = known;
      }
    }
  }
  for (const [key, known] of Object.entries(state.channels)) {
    if (payload.channels.some((item) => item.key === key)) continue;
    const connection = connections.find((item) => item.connectionId === known.connectionId);
    if (connection === undefined) {
      applied.push(`channel:${key} removed`);
      continue;
    }
    if (!connection.enabled) {
      applied.push(`channel:${key} removed`);
      continue;
    }
    try {
      options.registry.setConnectionEnabled(connection.connectionId, false, connection.revision);
      applied.push(`channel:${key} disabled`);
    } catch (error) {
      channels[key] = known;
      errors.push(`channel ${key} removal: ${message(error)}`);
    }
  }

  writeProvisionsStateRoot(options.root, {
    digest,
    appliedAt: new Date().toISOString(),
    errors,
    providers,
    channels,
  });
  return { digest, applied, errors };
}

function sharedModelId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

async function syncProvisionModels(
  options: { runtimeConfig: ProvisionRuntimeConfig },
  provision: SharedProviderProvision,
  previous: readonly string[],
): Promise<void> {
  for (const modelId of previous) {
    if (provision.models.includes(modelId)) continue;
    await options.runtimeConfig("runtime.config.delete_model", {
      model_id: sharedModelId(provision.providerId, modelId),
    });
  }
  for (const modelId of provision.models) {
    await options.runtimeConfig("runtime.config.upsert_model", {
      model_id: sharedModelId(provision.providerId, modelId),
      provider_id: provision.providerId,
      upstream_model: modelId,
      label: `${provision.label} ${modelId}`,
      capabilities: ["text_generation"],
    });
  }
}

function proxyFromEnvironment(): ProvisionProxyEndpoint | null {
  const url = process.env.VOXLOOM_LLM_PROXY_URL?.trim() ?? "";
  const token = process.env.VOXLOOM_LLM_PROXY_TOKEN?.trim() ?? "";
  if (url === "" || token === "") return null;
  return { url, token };
}

function createProvisionedConnection(
  options: { registry: Registry; credentials: CredentialStore },
  provision: { key: string; displayName: string; clientId: string; robotCode: string; clientSecret: string },
): Connection {
  const connectionId = randomUUID();
  const secretRef = `dingtalk/${connectionId}`;
  const secretGeneration = options.credentials.putDingTalkSecret(
    secretRef,
    provision.clientSecret,
  );
  return options.registry.createConnection({
    connectionId,
    provider: "dingtalk",
    displayName: provision.displayName,
    clientId: provision.clientId,
    robotCode: provision.robotCode,
    secretRef,
    secretGeneration,
  });
}

function updateProvisionedConnection(
  options: { registry: Registry; credentials: CredentialStore },
  current: Connection,
  provision: { key: string; displayName: string; clientId: string; robotCode: string; clientSecret: string },
): Connection {
  const secretGeneration = options.credentials.putDingTalkSecret(
    current.secretRef,
    provision.clientSecret,
  );
  return options.registry.configureConnection(current.connectionId, {
    defaultAgentId: current.defaultAgentId,
    displayName: provision.displayName,
    clientId: provision.clientId,
    robotCode: provision.robotCode,
    secretGeneration,
    streamingCardTemplateId: current.streamingCardTemplateId,
    codingCardTemplateId: current.codingCardTemplateId,
    streamingCardContentKey: current.streamingCardContentKey,
    reactionEmoji: current.reactionEmoji,
  }, current.revision);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
