/** Completion only: no Runtime host, Run, executor, tools or shared credential cache. */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
// Runtime v2 has no package export yet; keep the compatibility imports in this boundary.
import { RuntimeModelGatewayV2 } from "../../../node_modules/@aerie/agent-core/src/llm-gateway/gateway.ts";
import type { RuntimeModelConfigStore } from "../../../node_modules/@aerie/agent-core/src/llm-gateway/model-config-store.ts";
import { RuntimeModelRouteResolver } from "../../../node_modules/@aerie/agent-core/src/llm-gateway/routes.ts";
import { InMemoryCredentialStore } from "../../../node_modules/@aerie/agent-core/src/llm-gateway/credentials.ts";
import { tenantRegistryFile } from "../../chat/directory.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../../chat/model.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import type { RuntimeHost } from "../../runtime/runtime-host.ts";
import { Registry } from "../../storage/registry.ts";
import { resolvePrivateModelUpstream, type PrivateModelRoute } from "../private-model-route.ts";
import { resolveDispatchModel } from "./agent-run.ts";

export type ChannelGuestCompletionInput = Parameters<RuntimeHost["completePrompt"]>[0];
export interface ChannelGuestCompletionOptions {
  paths: VoxLoomPaths;
  /** Existing completion-only shared Runtime route; receives the resolved shared model id. */
  sharedComplete(input: ChannelGuestCompletionInput): Promise<string>;
}

const deny = (): never => { throw new Error("channel_guest_model_unavailable"); };
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function ownerSnapshot(paths: VoxLoomPaths, ownerAccountId: string): string {
  const file = tenantRegistryFile(paths, ownerAccountId);
  if (file === null) return deny();
  if (ownerAccountId !== PLATFORM_CHAT_OWNER_ID) {
    const registry = Registry.openReadOnly(paths.registryDb);
    if (registry === null) return deny();
    try { if (registry.accounts().getUser(ownerAccountId)?.enabled !== true) return deny(); }
    finally { registry.close(); }
  }
  const info = lstatSync(file);
  return digest([file, info.dev, info.ino]);
}

function privateSnapshot(route: PrivateModelRoute) {
  // The directory and both Runtime files must stay inside this owner's real tenant.
  for (const path of [join(route.tenantRoot, "runtime"), join(route.tenantRoot, "runtime", "runtime-models.json"), join(route.tenantRoot, "runtime", "runtime-credentials.json")]) {
    try { if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) return deny(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !path.endsWith("runtime-credentials.json")) return deny(); }
  }
  const upstream = resolvePrivateModelUpstream(route);
  return { upstream, version: digest([route, upstream]) };
}

function imageContent(input: ChannelGuestCompletionInput): string | Record<string, unknown>[] {
  if ((input.attachments?.length ?? 0) === 0) return input.message;
  if (input.attachments!.length > 15) return deny();
  return [{ type: "text", text: input.message }, ...input.attachments!.map(image => {
    const url = `data:${image.mime};base64,${image.dataBase64}`;
    if (url.length > 14_000_000 || !/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u.test(url)) return deny();
    return { type: "image_url", image_url: { url } };
  })];
}

/** Owner and model are pinned host facts from createChannelGuestAnswer, never guest-selected routes. */
export function createChannelGuestCompletion(options: ChannelGuestCompletionOptions) {
  return async (ownerAccountId: string, input: ChannelGuestCompletionInput): Promise<string> => {
    try {
      if (!input.requestId.trim() || !input.modelId.trim() || !input.systemPrompt.trim() || !input.message.trim()) return deny();
      const ownerVersion = ownerSnapshot(options.paths, ownerAccountId);
      const initial = resolveDispatchModel(options.paths, ownerAccountId, input.modelId);
      const routeVersion = digest(initial);
      const assertCurrent = () => {
        if (ownerSnapshot(options.paths, ownerAccountId) !== ownerVersion) return deny();
        const live = resolveDispatchModel(options.paths, ownerAccountId, input.modelId);
        if (digest(live) !== routeVersion) return deny();
        return live;
      };
      if (initial.privateRoute === null) {
        const result = await options.sharedComplete({ ...input, modelId: initial.modelId });
        assertCurrent();
        return result;
      }

      const route = initial.privateRoute;
      const initialPrivate = privateSnapshot(route);
      const assertPrivateCurrent = () => {
        const live = assertCurrent().privateRoute;
        if (live === null || privateSnapshot(live).version !== initialPrivate.version) return deny();
      };
      const upstreamUrl = new URL(initialPrivate.upstream.url);
      const endpoint = `${upstreamUrl.pathname}${upstreamUrl.search}`;
      const credentials = new InMemoryCredentialStore();
      const reference = initialPrivate.upstream.apiKey === "" ? "" : credentials.put({ provider_id: route.providerId, secret: initialPrivate.upstream.apiKey });
      const snapshot = {
        providers: { [route.providerId]: {
          base_url: upstreamUrl.origin, api_format: route.apiFormat, request_profile: route.requestProfile,
          credential_ref: reference, chat_endpoint: endpoint, responses_endpoint: endpoint, messages_endpoint: endpoint,
        } },
        catalog: { [route.modelId]: { ...route.entry, provider: route.providerId, model: route.model, api_format: route.apiFormat } },
      };
      // The Runtime resolver's read-only dependency is snapshot(); avoid any disk store or host initialization.
      const store = { snapshot: () => { assertPrivateCurrent(); return structuredClone(snapshot); } } as unknown as RuntimeModelConfigStore;
      const runtimeResolver = new RuntimeModelRouteResolver(store, credentials);
      const exactEndpoint = (resolved: ReturnType<typeof runtimeResolver.resolve>) => {
        // resolvePrivateModelUpstream already applied the owner's base/endpoint rules.
        // Preserve that exact URL, including Anthropic bases outside /v1 at the origin.
        resolved.provider.base_url = upstreamUrl.origin;
        return resolved;
      };
      const resolver = {
        resolve: (binding: string) => exactEndpoint(runtimeResolver.resolve(binding)),
        resolve_for_purpose: (binding: string, purpose: string) => exactEndpoint(runtimeResolver.resolve_for_purpose(binding, purpose)),
      };
      const model = resolver.resolve_for_purpose(route.modelId, "markdown_summary");
      const effort = input.thinkingEffort;
      if (effort != null && effort !== "auto") {
        const profile = model.capabilities.reasoning_profile;
        if (profile === null || !["openai_reasoning_effort", "moonshot_reasoning_effort"].includes(profile.param_format)
          || !(Array.isArray(profile.levels) ? profile.levels.includes(effort) : Object.hasOwn(profile.levels, effort))) return deny();
      }
      if ((input.attachments?.length ?? 0) > 0) {
        const supported = typeof route.entry.supports_vision === "boolean" ? route.entry.supports_vision
          : Array.isArray(route.entry.capabilities) && route.entry.capabilities.some(capability => typeof capability === "string" && ["vision", "image_input"].includes(capability.toLowerCase()));
        if (!supported) return deny();
      }
      const gateway = new RuntimeModelGatewayV2({ resolver, cancellation: {
        is_cancelled: () => { if (input.signal?.aborted) return true; assertPrivateCurrent(); return false; },
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      } });
      let result = "";
      let stopped = false;
      try {
        for await (const event of gateway.astream({
          run_id: `channel-guest:${input.requestId}`, request_id: input.requestId, model_binding: route.modelId, purpose: "markdown_summary",
          messages: [{ role: "system", content: input.systemPrompt }, { role: "user", content: imageContent(input) }],
          options: { max_tokens: 4096, ...(effort == null ? { enable_thinking: false } : effort === "auto" ? { thinking: "auto" } : { enable_thinking: true, reasoning_effort: effort }) },
          tool_schemas: [], tool_exposure_digest: "",
        })) {
          if (event.kind === "model.error" || event.kind.startsWith("model.tool.")) return deny();
          if (event.kind === "model.content.delta") {
            if (typeof event.payload.delta !== "string") return deny();
            result += event.payload.delta;
            if (result.length > 64_000) return deny();
          }
          if (event.kind === "model.stop") {
            if (input.requireComplete && !["stop", "end_turn", "completed", "stop_sequence"].includes(String(event.payload.reason))) return deny();
            stopped = true;
          }
        }
        assertPrivateCurrent();
        if (!stopped || !result.trim()) return deny();
        return result;
      } finally {
        if (reference) credentials.delete(reference);
      }
    } catch { return deny(); }
  };
}
