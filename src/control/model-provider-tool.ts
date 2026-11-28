/**
 * `add_model_provider`: the first tool with an owner-supplied secret (the provider's API key). It adds or updates one provider
 * provision with its models, shares those models with every account and, when the platform has no usable default model, makes the
 * first of them the default. It writes through the same provisions core the CLI `provisions add-provider` and the Console use
 * (`PlatformPort.addModelProvider`), never a second writer. The key reaches it only as `ownerFields.apiKey`.
 */
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import type { PlatformPort } from "./operator-tools.ts";
import { checkReasoningDeclaration, declaredFormatMismatch, type DeclaredReasoning } from "../config/reasoning-declaration.ts";
import { checkModelCapabilitiesDeclaration, type DeclaredModelCapabilities } from "../config/capability-declaration.ts";

export const MODEL_PROVIDER_FORMATS = ["openai", "openai-responses", "anthropic"] as const;
export interface ModelProviderArgs { providerId: string; label: string; baseUrl: string; apiFormat: (typeof MODEL_PROVIDER_FORMATS)[number]; models: string[]; reasoning?: DeclaredReasoning; modelCapabilities?: DeclaredModelCapabilities }

const ALLOWED = ["providerId", "label", "baseUrl", "apiFormat", "models", "reasoning", "modelCapabilities"];
const UPDATE_ALLOWED = ["providerId", "label", "baseUrl", "apiFormat", "models", "sharedModels", "reasoning", "modelCapabilities", "revision"];
const TARGET_ALLOWED = ["providerId", "revision"];
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SECRET_ARG_KEY = /^(?:api[_-]?key|secret|token|bearer[_-]?token|password)$/iu;
const clip = (value: string, max: number): string => { const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()); return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join(""); };
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

function validateBaseUrl(baseUrl: unknown): { ok: true; value: string } | { ok: false; error: ToolOutcome } {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "" || baseUrl.length > 2000) return bad("baseUrl must be 1-2000 characters.");
  let url: URL;
  try { url = new URL(baseUrl.trim()); } catch { return bad("baseUrl must be an http or https URL."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") return bad("baseUrl must be an http or https URL.");
  if (url.username !== "" || url.password !== "") return bad("baseUrl must not contain credentials; the API key is entered when you approve.");
  if (url.hash !== "") return bad("baseUrl must not contain a fragment.");
  return { ok: true, value: baseUrl.trim() };
}

function parseModelIdList(value: unknown, field: string, minItems: number): { ok: true; value: string[] } | { ok: false; error: ToolOutcome } {
  if (!Array.isArray(value) || value.length < minItems || value.length > 32) {
    return bad(`${field} must list ${minItems}-32 model ids.`);
  }
  const ids: string[] = [];
  for (const model of value) {
    if (typeof model !== "string" || model.trim() === "" || model.length > 200) return bad("each model id must be 1-200 characters.");
    const trimmed = model.trim();
    if (!ids.includes(trimmed)) ids.push(trimmed);
  }
  return { ok: true, value: ids };
}

/** The first declaration the provider's apiFormat cannot carry: effort levels need openai chat; anthropic_thinking needs anthropic; bailian_thinking needs openai chat. */
function reasoningFormatMismatch(reasoning: DeclaredReasoning, apiFormat: string): string | null {
  for (const [model, profile] of Object.entries(reasoning)) {
    const mismatch = declaredFormatMismatch(model, profile, apiFormat);
    if (mismatch !== null) return mismatch;
  }
  return null;
}

/**
 * `reasoning`: per upstream model name, how much thinking control the model has (levels the Runtime may send as `reasoning_effort`,
 * an optional default and offAllowed). The default effort-level shape is for the `openai` (chat completions) format; `paramFormat` anthropic_thinking / bailian_thinking declare a token budget for anthropic / openai providers.
 */
function parseReasoning(value: unknown, apiFormat: string | undefined, models: readonly string[] | undefined): { ok: true; value: DeclaredReasoning | undefined } | { ok: false; error: ToolOutcome } {
  if (value === undefined) return { ok: true, value: undefined };
  const checked = checkReasoningDeclaration(value);
  if (!checked.ok) return bad(checked.message);
  if (apiFormat !== undefined) { const mismatch = reasoningFormatMismatch(checked.value, apiFormat); if (mismatch !== null) return bad(mismatch); }
  if (models !== undefined) {
    const unknown = Object.keys(checked.value).find(model => !models.includes(model));
    if (unknown !== undefined) return bad(`reasoning names ${clip(unknown, 60)}, which is not one of the provider's models.`);
  }
  return { ok: true, value: checked.value };
}

function parseModelCapabilities(
  value: unknown,
  models: readonly string[] | undefined,
): { ok: true; value: DeclaredModelCapabilities | undefined } | { ok: false; error: ToolOutcome } {
  if (value === undefined) return { ok: true, value: undefined };
  const checked = checkModelCapabilitiesDeclaration(value);
  if (!checked.ok) return bad(checked.message);
  if (models !== undefined) {
    const unknown = Object.keys(checked.value).find(model => !models.includes(model));
    if (unknown !== undefined) return bad(`modelCapabilities names ${clip(unknown, 60)}, which is not one of the provider's models.`);
  }
  return { ok: true, value: checked.value };
}

function describeCapabilities(caps: DeclaredModelCapabilities): string {
  return Object.entries(caps).map(([model, item]) => {
    const parts: string[] = [];
    if (item.imageInput !== undefined) parts.push(`看图=${item.imageInput ? "开" : "关"}`);
    if (item.pdfInput !== undefined) parts.push(`PDF=${item.pdfInput ? "开" : "关"}`);
    return `${clip(model, 60)}: ${parts.join(", ")}`;
  }).join("；");
}

function parseRevision(value: unknown): { ok: true; value: number | undefined } | { ok: false; error: ToolOutcome } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return bad("revision must be a positive integer.");
  return { ok: true, value };
}

function executorRefreshInfo(result: {
  restartRequired: boolean;
  executorRefresh?: "immediate" | "deferred" | "restart_required";
  executorBusy?: { liveRuns: number };
}) {
  const refresh = result.executorRefresh ?? (result.restartRequired ? "restart_required" : "immediate");
  const busy = result.executorBusy;
  const executorNote = refresh === "immediate"
    ? "Nothing is running, so the executor is replaced within a few seconds and the updated model configuration takes effect then. A task started meanwhile waits for the replacement (up to 20 seconds) instead of reaching the old executor; GET /models reports executorCurrent: true, and the event stream models.changed, once it has the models."
    : refresh === "deferred"
      ? `The provider configuration is saved, but the running executor has not picked it up: it is replaced only when no task is running, so no work is ended${busy === undefined ? "" : ` (now: ${busy.liveRuns} running)`}. The changes take effect once those tasks finish or are cancelled. Tasks waiting on a question, an approval or an account do not delay it and continue after the replacement.`
      : "The provider configuration is saved, but the executor reads models only when it starts: the operator must restart it before the changes take effect.";
  return {
    restartRequired: result.restartRequired,
    executorRefresh: refresh,
    ...(busy === undefined ? {} : { executorBusy: busy }),
    executorNote,
  };
}

/** The arguments as the tool takes them: the provisions store's own id formats, an http(s) base URL without credentials. */
export function checkModelProviderArgs(args: Record<string, unknown>): { ok: true; value: ModelProviderArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_model_provider.`);
  const { providerId, label, baseUrl, apiFormat, models } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  const checkedUrl = validateBaseUrl(baseUrl);
  if (!checkedUrl.ok) return checkedUrl;
  const format = apiFormat === undefined ? "openai" : apiFormat;
  if (!(MODEL_PROVIDER_FORMATS as readonly unknown[]).includes(format)) return bad(`apiFormat must be ${MODEL_PROVIDER_FORMATS.join(", ")}.`);
  const checkedModels = parseModelIdList(models, "models", 1);
  if (!checkedModels.ok) return checkedModels;
  const checkedReasoning = parseReasoning(args.reasoning, format as string, checkedModels.value);
  if (!checkedReasoning.ok) return checkedReasoning;
  const checkedCapabilities = parseModelCapabilities(args.modelCapabilities, checkedModels.value);
  if (!checkedCapabilities.ok) return checkedCapabilities;
  return { ok: true, value: { providerId, label: label.trim(), baseUrl: checkedUrl.value, apiFormat: format as ModelProviderArgs["apiFormat"], models: checkedModels.value, ...(checkedReasoning.value === undefined ? {} : { reasoning: checkedReasoning.value }), ...(checkedCapabilities.value === undefined ? {} : { modelCapabilities: checkedCapabilities.value }) } };
}

function describeProfile(profile: DeclaredReasoning[string]): string {
  const format = profile.paramFormat ?? "openai_reasoning_effort";
  const dflt = profile.default === undefined ? "" : `（默认 ${profile.default}）`;
  if (format === "openai_reasoning_effort") return `${(profile.levels ?? []).join("/")}${dflt}`;
  const budget = profile.budget === undefined ? "" : ` ${profile.budget.min}-${profile.budget.max} tokens`;
  return `${format}${budget}${profile.effortLevels === undefined ? "" : ` ${profile.effortLevels.join("/")}`}${dflt}${profile.offAllowed === false ? "（不可关闭）" : ""}`;
}
function describeReasoning(reasoning: DeclaredReasoning): string {
  return Object.entries(reasoning).map(([model, profile]) => `${clip(model, 60)}: ${describeProfile(profile)}`).join("；");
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
  if (value.reasoning !== undefined && Object.keys(value.reasoning).length > 0) items.push({ key: "reasoning", label: "思考等级声明", before: "无", after: describeReasoning(value.reasoning) });
  if (value.modelCapabilities !== undefined && Object.keys(value.modelCapabilities).length > 0) items.push({ key: "modelCapabilities", label: "多模态能力声明", before: "自动", after: describeCapabilities(value.modelCapabilities) });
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
  return ok({
    providerId: checked.value.providerId, models: checked.value.models, shared: true, created: result.created,
    defaultModel: result.defaultModel, defaultModelSet: result.defaultModelSet,
    ...executorRefreshInfo(result),
  });
}

export interface UpdateModelProviderArgs {
  providerId: string;
  label?: string;
  baseUrl?: string;
  apiFormat?: (typeof MODEL_PROVIDER_FORMATS)[number];
  models?: string[];
  sharedModels?: string[];
  /** Replaces the provider's declarations (`{}` clears them); omitted keeps the existing ones. */
  reasoning?: DeclaredReasoning;
  /** Replaces the provider's multimodal capability declarations (`{}` clears them); omitted keeps the existing ones. */
  modelCapabilities?: DeclaredModelCapabilities;
  revision?: number;
}

export function checkUpdateModelProviderArgs(args: Record<string, unknown>): { ok: true; value: UpdateModelProviderArgs } | { ok: false; error: ToolOutcome } {
  const secretKey = Object.keys(args).find(key => SECRET_ARG_KEY.test(key));
  if (secretKey !== undefined) {
    return { ok: false, error: toolError("secret_detected", "Use rotate_model_provider_key to update an API key; secrets are never accepted as arguments.") };
  }
  const unknown = Object.keys(args).find(key => !UPDATE_ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of update_model_provider.`);
  const { providerId, label, baseUrl, apiFormat, models, sharedModels, reasoning, modelCapabilities, revision } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  let cleanLabel: string | undefined;
  if (label !== undefined) {
    if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
    cleanLabel = label.trim();
  }
  let cleanBaseUrl: string | undefined;
  if (baseUrl !== undefined) {
    const checkedUrl = validateBaseUrl(baseUrl);
    if (!checkedUrl.ok) return checkedUrl;
    cleanBaseUrl = checkedUrl.value;
  }
  let cleanFormat: (typeof MODEL_PROVIDER_FORMATS)[number] | undefined;
  if (apiFormat !== undefined) {
    if (!(MODEL_PROVIDER_FORMATS as readonly unknown[]).includes(apiFormat)) return bad(`apiFormat must be ${MODEL_PROVIDER_FORMATS.join(", ")}.`);
    cleanFormat = apiFormat as (typeof MODEL_PROVIDER_FORMATS)[number];
  }
  let cleanModels: string[] | undefined;
  if (models !== undefined) {
    const checkedModels = parseModelIdList(models, "models", 1);
    if (!checkedModels.ok) return checkedModels;
    cleanModels = checkedModels.value;
  }
  let cleanShared: string[] | undefined;
  if (sharedModels !== undefined) {
    const checkedShared = parseModelIdList(sharedModels, "sharedModels", 0);
    if (!checkedShared.ok) return checkedShared;
    cleanShared = checkedShared.value;
  }
  // Which models and format the declaration is checked against is settled in resolveEffectiveProviderPatch (the stored values may apply).
  const checkedReasoning = parseReasoning(reasoning, cleanFormat, cleanModels);
  if (!checkedReasoning.ok) return checkedReasoning;
  const checkedCapabilities = parseModelCapabilities(modelCapabilities, cleanModels);
  if (!checkedCapabilities.ok) return checkedCapabilities;
  const checkedRevision = parseRevision(revision);
  if (!checkedRevision.ok) return checkedRevision;
  if (cleanLabel === undefined && cleanBaseUrl === undefined && cleanFormat === undefined && cleanModels === undefined && cleanShared === undefined && checkedReasoning.value === undefined && checkedCapabilities.value === undefined) {
    return bad("Pass at least one field to update (label, baseUrl, apiFormat, models, sharedModels, reasoning or modelCapabilities).");
  }
  return {
    ok: true,
    value: {
      providerId,
      ...(cleanLabel === undefined ? {} : { label: cleanLabel }),
      ...(cleanBaseUrl === undefined ? {} : { baseUrl: cleanBaseUrl }),
      ...(cleanFormat === undefined ? {} : { apiFormat: cleanFormat }),
      ...(cleanModels === undefined ? {} : { models: cleanModels }),
      ...(cleanShared === undefined ? {} : { sharedModels: cleanShared }),
      ...(checkedReasoning.value === undefined ? {} : { reasoning: checkedReasoning.value }),
      ...(checkedCapabilities.value === undefined ? {} : { modelCapabilities: checkedCapabilities.value }),
      ...(checkedRevision.value === undefined ? {} : { revision: checkedRevision.value }),
    },
  };
}

export function resolveEffectiveProviderPatch(
  value: UpdateModelProviderArgs,
  existing: NonNullable<ReturnType<NonNullable<PlatformPort["modelProviderDetail"]>>> | null,
): {
  ok: true;
  label: string;
  baseUrl: string;
  apiFormat: (typeof MODEL_PROVIDER_FORMATS)[number];
  models: string[];
  sharedModels: string[];
  /** What to store: the call's declarations, `{}` when a move off the openai format drops the stored ones, absent to keep them. */
  reasoning?: DeclaredReasoning;
  modelCapabilities?: DeclaredModelCapabilities;
} | { ok: false; error: ToolOutcome } {
  const resolved = resolveProviderFields(value, existing);
  if (!resolved.ok) return resolved;
  const format = resolved.apiFormat;
  let capabilitiesOut: DeclaredModelCapabilities | undefined;
  if (value.modelCapabilities !== undefined) {
    const unknown = Object.keys(value.modelCapabilities).find(model => !resolved.models.includes(model));
    if (unknown !== undefined) return bad(`modelCapabilities names ${clip(unknown, 60)}, which is not one of the provider's models.`);
    capabilitiesOut = value.modelCapabilities;
  }
  const withCaps = capabilitiesOut === undefined ? resolved : { ...resolved, modelCapabilities: capabilitiesOut };
  if (value.reasoning !== undefined) {
    const declaredFor = Object.keys(value.reasoning);
    const mismatch = reasoningFormatMismatch(value.reasoning, format);
    if (mismatch !== null) return bad(mismatch);
    const unknown = declaredFor.find(model => !resolved.models.includes(model));
    if (unknown !== undefined) return bad(`reasoning names ${clip(unknown, 60)}, which is not one of the provider's models.`);
    return { ...withCaps, reasoning: value.reasoning };
  }
  // Stored declarations stop applying when the provider leaves the format that can carry them.
  if (existing !== null && (existing.apiFormat === "openai" || existing.apiFormat === "anthropic") && format !== existing.apiFormat) return { ...withCaps, reasoning: {} };
  return withCaps;
}

function resolveProviderFields(
  value: UpdateModelProviderArgs,
  existing: NonNullable<ReturnType<NonNullable<PlatformPort["modelProviderDetail"]>>> | null,
): {
  ok: true;
  label: string;
  baseUrl: string;
  apiFormat: (typeof MODEL_PROVIDER_FORMATS)[number];
  models: string[];
  sharedModels: string[];
} | { ok: false; error: ToolOutcome } {
  if (existing === null) {
    if (value.label === undefined || value.baseUrl === undefined || value.models === undefined) {
      return bad(`Provider ${value.providerId} does not exist yet; adding a new keyless provider requires label, baseUrl and models.`);
    }
    const shared = value.sharedModels ?? [...value.models];
    const unknown = shared.find(model => !value.models!.includes(model));
    if (unknown !== undefined) return bad(`Shared model ${clip(unknown, 60)} is not registered on this provider.`);
    return { ok: true, label: value.label, baseUrl: value.baseUrl, apiFormat: value.apiFormat ?? "openai", models: [...value.models], sharedModels: [...shared] };
  }
  if (value.revision !== undefined && value.revision !== existing.revision) {
    return { ok: false, error: toolError("revision_conflict", "模型提供方配置已变化，请重新读取后再试。") };
  }
  const nextModels = value.models ?? [...existing.models];
  let nextShared: string[];
  if (value.sharedModels !== undefined) {
    nextShared = [...value.sharedModels];
  } else if (value.models === undefined) {
    nextShared = [...existing.sharedModels];
  } else if (existing.sharedModels.length === existing.models.length && existing.models.every(model => existing.sharedModels.includes(model))) {
    nextShared = [...nextModels];
  } else {
    nextShared = existing.sharedModels.filter(model => nextModels.includes(model));
  }
  const unknown = nextShared.find(model => !nextModels.includes(model));
  if (unknown !== undefined) return bad(`Shared model ${clip(unknown, 60)} is not registered on this provider.`);
  return {
    ok: true,
    label: value.label ?? existing.label,
    baseUrl: value.baseUrl ?? existing.baseUrl,
    apiFormat: value.apiFormat ?? existing.apiFormat,
    models: nextModels,
    sharedModels: nextShared,
  };
}

export function updateModelProviderProposal(
  value: UpdateModelProviderArgs,
  platform: PlatformPort | undefined,
): { ok: true; proposal: ControlProposal } | { ok: false; error: ToolOutcome } {
  const existing = platform?.modelProviderDetail?.(value.providerId) ?? null;
  const resolved = resolveEffectiveProviderPatch(value, existing);
  if (!resolved.ok) return resolved;
  const items: ControlProposal["items"] = [];
  if (existing === null) {
    items.push(
      { key: "provider", label: "模型提供方（无密钥）", before: "无", after: `${clip(resolved.label, 60)}（${value.providerId}）` },
      { key: "baseUrl", label: "接口地址", before: "无", after: clip(resolved.baseUrl, 200) },
      { key: "apiFormat", label: "接口格式", before: "无", after: resolved.apiFormat },
      { key: "models", label: "模型", before: "无", after: resolved.models.join("、") },
      { key: "sharedModels", label: "共享模型", before: "无", after: resolved.sharedModels.join("、") || "无" },
    );
    if (resolved.reasoning !== undefined && Object.keys(resolved.reasoning).length > 0) items.push({ key: "reasoning", label: "思考等级声明", before: "无", after: describeReasoning(resolved.reasoning) });
    if (resolved.modelCapabilities !== undefined && Object.keys(resolved.modelCapabilities).length > 0) items.push({ key: "modelCapabilities", label: "多模态能力声明", before: "自动", after: describeCapabilities(resolved.modelCapabilities) });
  } else {
    if (resolved.label !== existing.label) items.push({ key: "label", label: "名称", before: clip(existing.label, 60), after: clip(resolved.label, 60) });
    if (resolved.baseUrl !== existing.baseUrl) items.push({ key: "baseUrl", label: "接口地址", before: clip(existing.baseUrl, 200), after: clip(resolved.baseUrl, 200) });
    if (resolved.apiFormat !== existing.apiFormat) items.push({ key: "apiFormat", label: "接口格式", before: existing.apiFormat, after: resolved.apiFormat });
    if (JSON.stringify(resolved.models) !== JSON.stringify(existing.models)) {
      items.push({ key: "models", label: "模型列表", before: existing.models.join("、") || "无", after: resolved.models.join("、") || "无" });
    }
    if (JSON.stringify(resolved.sharedModels) !== JSON.stringify(existing.sharedModels)) {
      items.push({ key: "sharedModels", label: "共享模型", before: existing.sharedModels.join("、") || "无", after: resolved.sharedModels.join("、") || "无" });
    }
    if (resolved.reasoning !== undefined) {
      items.push({ key: "reasoning", label: "思考等级声明", before: "当前声明", after: Object.keys(resolved.reasoning).length === 0 ? "清除" : describeReasoning(resolved.reasoning) });
    }
    if (resolved.modelCapabilities !== undefined) {
      items.push({ key: "modelCapabilities", label: "多模态能力声明", before: "当前声明", after: Object.keys(resolved.modelCapabilities).length === 0 ? "恢复自动" : describeCapabilities(resolved.modelCapabilities) });
    }
    if (items.length === 0) {
      items.push({ key: "provider", label: "模型提供方", before: clip(existing.label, 60), after: `${clip(resolved.label, 60)}（保持现有设置）` });
    }
  }
  const summary = existing === null ? `添加无密钥模型提供方 ${clip(resolved.label, 60)}` : `更新模型提供方 ${clip(resolved.label, 60)} 的设置`;
  return { ok: true, proposal: { tool: "update_model_provider", args: { ...value }, summary, items } };
}

export async function executeUpdateModelProvider(
  args: Record<string, unknown>, confirmed: boolean, platform: PlatformPort,
): Promise<ToolOutcome> {
  const checked = checkUpdateModelProviderArgs(args);
  if (!checked.ok) return checked.error;
  if (!confirmed) {
    const built = updateModelProviderProposal(checked.value, platform);
    if (!built.ok) return built.error;
    return toolError("confirmation_required", "Updating a model provider needs owner confirmation. Approve it to apply the changes.", { proposal: built.proposal });
  }
  if (platform.updateModelProvider === undefined) return toolError("unavailable", "Updating model providers is unavailable on this deployment.");
  const result = await platform.updateModelProvider(checked.value);
  if (!result.ok) return toolError(result.code, result.message);
  return ok({
    provider: result.provider,
    revision: result.revision,
    created: result.created,
    defaultModel: result.defaultModel,
    defaultModelSet: result.defaultModelSet,
    ...executorRefreshInfo(result),
  });
}

export function checkTargetProviderArgs(args: Record<string, unknown>, toolName: string): { ok: true; value: { providerId: string; revision?: number } } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !TARGET_ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of ${toolName}.`);
  const { providerId, revision } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  const checkedRevision = parseRevision(revision);
  if (!checkedRevision.ok) return checkedRevision;
  return { ok: true, value: { providerId, ...(checkedRevision.value === undefined ? {} : { revision: checkedRevision.value }) } };
}

export function rotateProviderKeyProposal(
  args: Record<string, unknown>,
  platform: PlatformPort | undefined,
): ControlProposal | ToolOutcome {
  const checked = checkTargetProviderArgs(args, "rotate_model_provider_key");
  if (!checked.ok) return checked.error;
  const existing = platform?.modelProviderDetail?.(checked.value.providerId) ?? null;
  if (existing === null) return toolError("not_found", `Provider ${checked.value.providerId} not found.`);
  if (checked.value.revision !== undefined && checked.value.revision !== existing.revision) {
    return toolError("revision_conflict", "模型提供方配置已变化，请重新读取后再试。");
  }
  return {
    tool: "rotate_model_provider_key",
    args: { ...checked.value },
    summary: `更换模型提供方 ${clip(existing.label, 60)} 的 API 密钥`,
    items: [
      { key: "provider", label: "模型提供方", before: `${clip(existing.label, 60)}（${existing.providerId}）`, after: `${clip(existing.label, 60)}（${existing.providerId}）` },
      { key: "apiKey", label: "API 密钥", before: existing.apiKeyConfigured ? "已配置" : "未配置", after: "由你在确认时填写新密钥（不会显示或保存明文）" },
    ],
  };
}

export async function executeRotateModelProviderKey(
  args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>, platform: PlatformPort,
): Promise<ToolOutcome> {
  const checked = checkTargetProviderArgs(args, "rotate_model_provider_key");
  if (!checked.ok) return checked.error;
  const apiKey = ownerFields.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "") return toolError("fields_required", "apiKey is required.");
  if (platform.rotateModelProviderKey === undefined) return toolError("unavailable", "Rotating model provider keys is unavailable on this deployment.");
  let result: Awaited<ReturnType<NonNullable<PlatformPort["rotateModelProviderKey"]>>>;
  try {
    result = await platform.rotateModelProviderKey({ ...checked.value, apiKey: apiKey.trim() });
  } catch {
    return toolError("unavailable", "The API key could not be updated; nothing was changed.");
  }
  if (!result.ok) return toolError(result.code, result.message.split(apiKey).join("[redacted]").split(apiKey.trim()).join("[redacted]"));
  return ok({
    providerId: checked.value.providerId,
    label: result.label,
    revision: result.revision,
    apiKeyConfigured: true,
    ...executorRefreshInfo(result),
  });
}

export async function executeRemoveModelProvider(
  args: Record<string, unknown>, confirmed: boolean, platform: PlatformPort,
): Promise<ToolOutcome> {
  const checked = checkTargetProviderArgs(args, "remove_model_provider");
  if (!checked.ok) return checked.error;
  const existing = platform.modelProviderDetail?.(checked.value.providerId) ?? null;
  if (existing === null) return toolError("not_found", `Provider ${checked.value.providerId} not found.`);
  if (checked.value.revision !== undefined && checked.value.revision !== existing.revision) {
    return toolError("revision_conflict", "模型提供方配置已变化，请重新读取后再试。");
  }
  if (!confirmed) {
    const currentDefault = platform.defaultModel();
    const items: ControlProposal["items"] = [
      { key: "provider", label: "模型提供方", before: `${clip(existing.label, 60)}（${existing.providerId}）`, after: "删除" },
      { key: "models", label: "受影响模型", before: existing.models.join("、") || "无", after: "移除" },
    ];
    if (currentDefault !== null && currentDefault.providerId === existing.providerId) {
      items.push({ key: "defaultModel", label: "平台默认模型", before: `${currentDefault.providerId}/${currentDefault.model}`, after: "清空（无可用默认模型）" });
    }
    const value: ControlProposal = {
      tool: "remove_model_provider",
      args: { ...checked.value },
      summary: `删除模型提供方 ${clip(existing.label, 60)}`,
      items,
    };
    return toolError("confirmation_required", "Removing a model provider needs owner confirmation.", { proposal: value });
  }
  if (platform.removeModelProvider === undefined) return toolError("unavailable", "Removing model providers is unavailable on this deployment.");
  const result = await platform.removeModelProvider(checked.value);
  if (!result.ok) return toolError(result.code, result.message);
  return ok({
    providerId: checked.value.providerId,
    label: result.label,
    revision: result.revision,
    removedModels: result.removedModels,
    defaultModelCleared: result.defaultModelCleared,
    ...executorRefreshInfo(result),
  });
}
