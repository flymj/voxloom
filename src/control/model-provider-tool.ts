/**
 * `add_model_provider`: the first tool with an owner-supplied secret (the provider's API key). It adds or updates one provider
 * provision with its models, shares those models with every account and, when the platform has no usable default model, makes the
 * first of them the default. It writes through the same provisions core the CLI `provisions add-provider` and the Console use
 * (`PlatformPort.addModelProvider`), never a second writer. The key reaches it only as `ownerFields.apiKey`.
 */
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import type { PlatformPort } from "./operator-tools.ts";

export const MODEL_PROVIDER_FORMATS = ["openai", "openai-responses", "anthropic"] as const;
export interface ModelProviderArgs { providerId: string; label: string; baseUrl: string; apiFormat: (typeof MODEL_PROVIDER_FORMATS)[number]; models: string[] }

const ALLOWED = ["providerId", "label", "baseUrl", "apiFormat", "models"];
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const clip = (value: string, max: number): string => { const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()); return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join(""); };
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

/** The arguments as the tool takes them: the provisions store's own id formats, an http(s) base URL without credentials. */
export function checkModelProviderArgs(args: Record<string, unknown>): { ok: true; value: ModelProviderArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_model_provider.`);
  const { providerId, label, baseUrl, apiFormat, models } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  if (typeof baseUrl !== "string" || baseUrl.trim() === "" || baseUrl.length > 2000) return bad("baseUrl must be 1-2000 characters.");
  let url: URL;
  try { url = new URL(baseUrl.trim()); } catch { return bad("baseUrl must be an http or https URL."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") return bad("baseUrl must be an http or https URL.");
  if (url.username !== "" || url.password !== "") return bad("baseUrl must not contain credentials; the API key is entered when you approve.");
  if (url.hash !== "") return bad("baseUrl must not contain a fragment.");
  const format = apiFormat === undefined ? "openai" : apiFormat;
  if (!(MODEL_PROVIDER_FORMATS as readonly unknown[]).includes(format)) return bad(`apiFormat must be ${MODEL_PROVIDER_FORMATS.join(", ")}.`);
  if (!Array.isArray(models) || models.length < 1 || models.length > 32) return bad("models must list 1-32 model ids.");
  const ids: string[] = [];
  for (const model of models) {
    if (typeof model !== "string" || model.trim() === "" || model.length > 200) return bad("each model id must be 1-200 characters.");
    if (!ids.includes(model.trim())) ids.push(model.trim());
  }
  return { ok: true, value: { providerId, label: label.trim(), baseUrl: baseUrl.trim(), apiFormat: format as ModelProviderArgs["apiFormat"], models: ids } };
}

/** What the owner is asked to approve, rendered by the host from the checked arguments and the platform's current state (never the key). */
export function modelProviderProposal(value: ModelProviderArgs, platform: PlatformPort | undefined): ControlProposal {
  let existing: { label: string; models: string[] } | null = null;
  let defaultModel: { providerId: string; model: string } | null = null;
  try { existing = platform?.modelProvider?.(value.providerId) ?? null; } catch { existing = null; }
  try { defaultModel = platform?.defaultModel() ?? null; } catch { defaultModel = null; }
  const items: ControlProposal["items"] = [
    { key: "provider", label: "模型提供方", before: existing === null ? "无" : `${clip(existing.label, 60)}（已存在，将被更新）`, after: `${clip(value.label, 60)}（${value.providerId}）` },
    { key: "baseUrl", label: "接口地址", before: existing === null ? "无" : "当前地址", after: clip(value.baseUrl, 200) },
    { key: "models", label: "模型（并共享给所有账号）", before: existing === null ? "无" : existing.models.join("、") || "无", after: value.models.join("、") },
    { key: "apiKey", label: "API 密钥", before: "—", after: "由你在确认时填写（不会显示，也不会保存在这条记录里）" },
  ];
  if (defaultModel === null) items.push({ key: "defaultModel", label: "平台默认模型", before: "未设置", after: `${value.providerId}/${value.models[0]}` });
  return { tool: "add_model_provider", args: { ...value }, summary: `${existing === null ? "添加" : "更新"}模型提供方 ${clip(value.label, 60)}`, items };
}

/** Runs the approved call. `apiKey` is the owner's value; it is passed to the provisions core and to nothing else, and scrubbed from any error text. */
export async function executeAddModelProvider(
  args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>, platform: PlatformPort,
): Promise<ToolOutcome> {
  const checked = checkModelProviderArgs(args);
  if (!checked.ok) return checked.error;
  const apiKey = ownerFields.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "") return toolError("fields_required", "apiKey is required.");
  let result: Awaited<ReturnType<PlatformPort["addModelProvider"]>>;
  try {
    result = await platform.addModelProvider({ ...checked.value, apiKey: apiKey.trim() });
  } catch {
    // The store's own error can echo what it was given; the owner is told only that it could not be applied.
    return toolError("unavailable", "The model provider could not be saved; nothing was changed. Try again, or use `voxloom provisions add-provider`.");
  }
  if (!result.ok) return toolError(result.code, result.message.split(apiKey).join("[redacted]").split(apiKey.trim()).join("[redacted]"));
  // Truthful about when the executor can use it: now (replaced within seconds), after current tasks finish, or when the operator restarts it.
  const refresh = result.executorRefresh ?? (result.restartRequired ? "restart_required" : "immediate");
  const busy = result.executorBusy;
  const executorNote = refresh === "immediate"
    ? "Nothing is running, so the executor is replaced within a few seconds and the new models are usable then. (If a task starts in those seconds the replacement waits for it.)"
    : refresh === "deferred"
      ? `The provider is saved, but the running executor has not picked it up: it is replaced only when no task is running and none is waiting on a question, so no work is ended${busy === undefined ? "" : ` (now: ${busy.liveRuns} running, ${busy.parkedTasks} waiting on a question)`}. The new models become usable after those tasks finish, are answered, or are cancelled; a task waiting for an answer expires after 72 hours.`
      : "The provider is saved, but the executor reads models only when it starts: the operator must restart it before the new models are usable.";
  return ok({
    providerId: checked.value.providerId, models: checked.value.models, shared: true, created: result.created,
    defaultModel: result.defaultModel, defaultModelSet: result.defaultModelSet,
    // `restartRequired` is true only when the operator must restart the executor (one that `voxloom up` does not supervise).
    restartRequired: result.restartRequired,
    // Additive: which of the three cases holds (see executorNote).
    executorRefresh: refresh,
    ...(busy === undefined ? {} : { executorBusy: busy }),
    executorNote,
  });
}
