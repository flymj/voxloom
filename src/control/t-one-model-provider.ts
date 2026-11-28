import { BUILTIN_CONNECT_PROVIDERS } from "@aerie/agent-core/connect";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import type { PlatformPort } from "./operator-tools.ts";

export const CONNECT_T_ONE = "connect_t_one";
const provider = BUILTIN_CONNECT_PROVIDERS.find(item => item.id === "t-one");

export function tOneProposal(args: Record<string, unknown>, platform?: PlatformPort): ControlProposal | ToolOutcome {
  if (Object.keys(args).length !== 0) return toolError("invalid_arguments", "T-One setup does not take arguments.");
  if (provider === undefined || platform === undefined) return toolError("unavailable", "The T-One preset is unavailable.");
  if (platform.defaultModel() !== null || platform.modelProvider?.(provider.id) != null) {
    return toolError("model_already_configured", "A default model or T-One provider is already configured.");
  }
  return {
    tool: CONNECT_T_ONE, args: {}, summary: "Connect T-One",
    items: [
      { key: "provider", label: "Provider", before: "—", after: provider.label },
      { key: "models", label: "Default model", before: "—", after: "First chat model returned by T-One for this key" },
    ],
  };
}

export async function connectTOne(args: Record<string, unknown>, fields: Readonly<Record<string, string>>, platform: PlatformPort): Promise<ToolOutcome> {
  if (provider === undefined) return toolError("unavailable", "The T-One preset is unavailable.");
  const proposal = tOneProposal(args, platform);
  if (!("tool" in proposal)) return proposal;
  const apiKey = fields.apiKey?.trim();
  if (!apiKey) return toolError("fields_required", "Enter a T-One API key.");
  let models: string[];
  try {
    const response = await fetch(`${provider.baseUrl}/models`, {
      headers: { Accept: "application/json", "Accept-Encoding": "gzip, deflate", "User-Agent": "Flyclaw-Runtime/0.1", Authorization: `Bearer ${apiKey}` },
      redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      return response.status === 401 || response.status === 403
        ? toolError("t_one_key_rejected", "T-One declined this API key.")
        : toolError("t_one_discovery_failed", "Could not read the T-One model list.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 512 * 1024) { await reader.cancel(); throw new Error("oversize"); }
      body += decoder.decode(value, { stream: true });
    }
    const payload = JSON.parse(body + decoder.decode());
    const rows: unknown = payload?.data ?? payload?.models;
    const entries = Array.isArray(rows) ? rows : rows !== null && typeof rows === "object" ? Object.values(rows) : [];
    const ids = new Set<string>();
    for (const row of entries) {
      const id = typeof row === "string" ? row : row?.id ?? row?.model ?? row?.name;
      if (typeof id !== "string" || !id || id.length > 200 || id.trim() !== id || /[\u0000-\u001f\u007f]/u.test(id) || id.includes(apiKey)) continue;
      if (/(?:^|[-_/.:])(?:embeddings?|rerank(?:er)?|tts|whisper)(?:$|[-_/.:])/iu.test(id)) continue;
      ids.add(id);
      if (ids.size === 32) break;
    }
    models = [...ids];
  } catch {
    return toolError("t_one_discovery_failed", "Could not read the T-One model list.");
  }
  if (models.length === 0) return toolError("t_one_no_models", "T-One returned no chat models for this key.");
  try {
    const saved = await platform.addModelProvider({ providerId: provider.id, label: provider.label, baseUrl: provider.baseUrl, apiFormat: "openai", models, apiKey }, { initialOnly: true });
    return saved.ok ? ok({ defaultModel: saved.defaultModel }) : toolError(saved.code, "T-One could not be saved.");
  } catch {
    return toolError("unavailable", "T-One could not be saved.");
  }
}
