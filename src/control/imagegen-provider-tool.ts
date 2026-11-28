/**
 * Operator control tools for image generation providers (`openai`, `bailian`, `gemini`, `qwen-image-chat`):
 *   - `add_imagegen_provider`: owner-supplied secret `apiKey` (entered only in the secure approval window)
 *   - `update_imagegen_provider`: non-secret fields (confirm-tier; refuses secret-like arg names)
 *   - `rotate_imagegen_provider_key`: owner-supplied secret `apiKey`
 *   - `remove_imagegen_provider`: confirm-tier removal
 *   - `set_default_imagegen`: confirm-tier default selection
 */
import {
  IMAGEGEN_ADAPTERS,
  IMAGEGEN_QUALITIES,
  type ImagegenAdapterKind,
  type ImagegenQuality,
} from "../config/imagegen-provisions.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import type { PlatformPort } from "./operator-tools.ts";

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SIZE_RE = /^(?:auto|1k|2k|4k|1:1|16:9|9:16|4:3|3:4|\d{3,4}[x*]\d{3,4})$/iu;
const SECRET_ARG_KEY = /^(?:api[_-]?key|secret|token|bearer[_-]?token|password)$/iu;

const ADD_ALLOWED = ["providerId", "label", "adapter", "baseUrl", "models", "defaultModel", "size", "quality", "watermark", "setDefault"];
const UPDATE_ALLOWED = ["providerId", "label", "adapter", "baseUrl", "models", "defaultModel", "size", "quality", "watermark", "setDefault", "revision"];
const TARGET_ALLOWED = ["providerId", "revision"];
const DEFAULT_ALLOWED = ["providerId", "model"];

const ADAPTER_LABELS: Record<ImagegenAdapterKind, string> = {
  openai: "OpenAI",
  bailian: "阿里云百炼（Bailian）",
  gemini: "Google Gemini / Imagen",
  "qwen-image-chat": "Qwen Image Chat",
};

const clip = (value: string, max: number): string => {
  const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

function validateBaseUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: ToolOutcome } {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 2000) return bad("baseUrl must be 1-2000 characters.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return bad("baseUrl must be an http or https URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return bad("baseUrl must be an http or https URL.");
  if (url.username !== "" || url.password !== "") return bad("baseUrl must not contain credentials; the API key is entered when you approve.");
  if (url.hash !== "") return bad("baseUrl must not contain a fragment.");
  return { ok: true, value: raw.trim() };
}

function parseModels(raw: unknown): { ok: true; value: string[] } | { ok: false; error: ToolOutcome } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 64) {
    return bad("models must list 1-64 image model ids.");
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "" || item.length > 200) {
      return bad("each model id must be 1-200 characters.");
    }
    const trimmed = item.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return { ok: true, value: out };
}

function parseSize(raw: unknown): { ok: true; value: string | undefined } | { ok: false; error: ToolOutcome } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !SIZE_RE.test(raw.trim())) {
    return bad("size must be a valid dimension or aspect ratio (e.g. 1024x1024, 16:9, 2K, auto).");
  }
  return { ok: true, value: raw.trim() };
}

function parseQuality(raw: unknown): { ok: true; value: ImagegenQuality | undefined } | { ok: false; error: ToolOutcome } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!(IMAGEGEN_QUALITIES as readonly unknown[]).includes(raw)) {
    return bad(`quality must be one of ${IMAGEGEN_QUALITIES.join(", ")}.`);
  }
  return { ok: true, value: raw as ImagegenQuality };
}

function parseRevision(raw: unknown): { ok: true; value: number | undefined } | { ok: false; error: ToolOutcome } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) return bad("revision must be a positive integer.");
  return { ok: true, value: raw };
}

export interface AddImagegenProviderArgs {
  providerId: string;
  label: string;
  adapter: ImagegenAdapterKind;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  size?: string;
  quality?: ImagegenQuality;
  watermark?: boolean;
  setDefault?: boolean;
}

export function checkAddImagegenProviderArgs(
  args: Record<string, unknown>,
): { ok: true; value: AddImagegenProviderArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find((key) => !ADD_ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_imagegen_provider.`);
  const { providerId, label, adapter, baseUrl, models, defaultModel, size, quality, watermark, setDefault } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  }
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  if (!(IMAGEGEN_ADAPTERS as readonly unknown[]).includes(adapter)) {
    return bad(`adapter must be one of ${IMAGEGEN_ADAPTERS.join(", ")}.`);
  }
  const checkedUrl = validateBaseUrl(baseUrl);
  if (!checkedUrl.ok) return checkedUrl;
  const checkedModels = parseModels(models);
  if (!checkedModels.ok) return checkedModels;
  let chosenDefault = checkedModels.value[0]!;
  if (defaultModel !== undefined) {
    if (typeof defaultModel !== "string" || !checkedModels.value.includes(defaultModel.trim())) {
      return bad("defaultModel must be one of models.");
    }
    chosenDefault = defaultModel.trim();
  }
  const checkedSize = parseSize(size);
  if (!checkedSize.ok) return checkedSize;
  const checkedQuality = parseQuality(quality);
  if (!checkedQuality.ok) return checkedQuality;
  if (watermark !== undefined && typeof watermark !== "boolean") return bad("watermark must be a boolean.");
  if (setDefault !== undefined && typeof setDefault !== "boolean") return bad("setDefault must be a boolean.");
  return {
    ok: true,
    value: {
      providerId,
      label: label.trim(),
      adapter: adapter as ImagegenAdapterKind,
      baseUrl: checkedUrl.value,
      models: checkedModels.value,
      defaultModel: chosenDefault,
      ...(checkedSize.value === undefined ? {} : { size: checkedSize.value }),
      ...(checkedQuality.value === undefined ? {} : { quality: checkedQuality.value }),
      ...(watermark === undefined ? {} : { watermark }),
      ...(setDefault === undefined ? {} : { setDefault }),
    },
  };
}

export function addImagegenProviderProposal(
  value: AddImagegenProviderArgs,
  platform: PlatformPort | undefined,
): ControlProposal {
  const existing = platform?.imagegenProviderDetail?.(value.providerId) ?? null;
  const currentDefault = platform?.defaultImagegen?.() ?? null;
  const items: ControlProposal["items"] = [
    {
      key: "provider",
      label: "生图提供方",
      before: existing === null ? "无" : `${clip(existing.label, 60)}（已存在，将被更新）`,
      after: `${clip(value.label, 60)}（${ADAPTER_LABELS[value.adapter]} · ${value.providerId}）`,
    },
    { key: "baseUrl", label: "接口地址", before: existing === null ? "无" : clip(existing.baseUrl, 200), after: clip(value.baseUrl, 200) },
    { key: "models", label: "生图模型", before: existing === null ? "无" : existing.models.join("、"), after: value.models.join("、") },
    { key: "defaultModel", label: "默认模型", before: existing === null ? "无" : existing.defaultModel, after: value.defaultModel },
    { key: "apiKey", label: "API 密钥", before: "—", after: "由你在确认时填写（仅存于宿主，不暴露给页面或执行沙箱）" },
  ];
  if (value.setDefault === true || currentDefault === null) {
    items.push({
      key: "defaultImagegen",
      label: "平台默认生图",
      before: currentDefault === null ? "未设置" : `${currentDefault.providerId}/${currentDefault.model}`,
      after: `${value.providerId}/${value.defaultModel}`,
    });
  }
  return {
    tool: "add_imagegen_provider",
    args: { ...value },
    summary: `${existing === null ? "添加" : "更新"}生图提供方 ${clip(value.label, 60)}`,
    items,
  };
}

export async function executeAddImagegenProvider(
  args: Record<string, unknown>,
  ownerFields: Readonly<Record<string, string>>,
  platform: PlatformPort,
): Promise<ToolOutcome> {
  if (!platform.addImagegenProvider) return toolError("unavailable", "Image generation management is unavailable.");
  const checked = checkAddImagegenProviderArgs(args);
  if (!checked.ok) return checked.error;
  const apiKey = ownerFields.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "") return toolError("fields_required", "apiKey is required.");
  let result: Awaited<ReturnType<NonNullable<PlatformPort["addImagegenProvider"]>>>;
  try {
    result = await platform.addImagegenProvider({
      providerId: checked.value.providerId,
      label: checked.value.label,
      adapter: checked.value.adapter,
      baseUrl: checked.value.baseUrl,
      apiKey: apiKey.trim(),
      models: checked.value.models,
      defaultModel: checked.value.defaultModel,
      defaults: {
        ...(checked.value.size === undefined ? {} : { size: checked.value.size }),
        ...(checked.value.quality === undefined ? {} : { quality: checked.value.quality }),
        ...(checked.value.watermark === undefined ? {} : { watermark: checked.value.watermark }),
      },
      ...(checked.value.setDefault === undefined ? {} : { setDefault: checked.value.setDefault }),
    });
  } catch {
    return toolError("unavailable", "The image generation provider could not be saved; nothing was changed.");
  }
  if (!result.ok) {
    return toolError(result.code, result.message.split(apiKey).join("[redacted]").split(apiKey.trim()).join("[redacted]"));
  }
  return ok({
    providerId: checked.value.providerId,
    adapter: checked.value.adapter,
    models: checked.value.models,
    defaultModel: checked.value.defaultModel,
    created: result.created,
    revision: result.revision,
    defaultImagegen: result.defaultImagegen,
    defaultImagegenSet: result.defaultImagegenSet,
  });
}

export interface UpdateImagegenProviderArgs {
  providerId: string;
  label?: string;
  adapter?: ImagegenAdapterKind;
  baseUrl?: string;
  models?: string[];
  defaultModel?: string;
  size?: string;
  quality?: ImagegenQuality;
  watermark?: boolean;
  setDefault?: boolean;
  revision?: number;
}

export function checkUpdateImagegenProviderArgs(
  args: Record<string, unknown>,
): { ok: true; value: UpdateImagegenProviderArgs } | { ok: false; error: ToolOutcome } {
  const secretKey = Object.keys(args).find((key) => SECRET_ARG_KEY.test(key));
  if (secretKey !== undefined) {
    return {
      ok: false,
      error: toolError("secret_detected", "Use rotate_imagegen_provider_key to update an API key; secrets are never accepted as arguments."),
    };
  }
  const unknown = Object.keys(args).find((key) => !UPDATE_ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of update_imagegen_provider.`);
  const { providerId, label, adapter, baseUrl, models, defaultModel, size, quality, watermark, setDefault, revision } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  }
  let cleanLabel: string | undefined;
  if (label !== undefined) {
    if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
    cleanLabel = label.trim();
  }
  let cleanAdapter: ImagegenAdapterKind | undefined;
  if (adapter !== undefined) {
    if (!(IMAGEGEN_ADAPTERS as readonly unknown[]).includes(adapter)) return bad(`adapter must be one of ${IMAGEGEN_ADAPTERS.join(", ")}.`);
    cleanAdapter = adapter as ImagegenAdapterKind;
  }
  let cleanUrl: string | undefined;
  if (baseUrl !== undefined) {
    const checkedUrl = validateBaseUrl(baseUrl);
    if (!checkedUrl.ok) return checkedUrl;
    cleanUrl = checkedUrl.value;
  }
  let cleanModels: string[] | undefined;
  if (models !== undefined) {
    const checkedModels = parseModels(models);
    if (!checkedModels.ok) return checkedModels;
    cleanModels = checkedModels.value;
  }
  let cleanDefaultModel: string | undefined;
  if (defaultModel !== undefined) {
    if (typeof defaultModel !== "string" || defaultModel.trim() === "" || defaultModel.length > 200) {
      return bad("defaultModel must be 1-200 characters.");
    }
    cleanDefaultModel = defaultModel.trim();
  }
  const checkedSize = parseSize(size);
  if (!checkedSize.ok) return checkedSize;
  const checkedQuality = parseQuality(quality);
  if (!checkedQuality.ok) return checkedQuality;
  if (watermark !== undefined && typeof watermark !== "boolean") return bad("watermark must be a boolean.");
  if (setDefault !== undefined && typeof setDefault !== "boolean") return bad("setDefault must be a boolean.");
  const checkedRevision = parseRevision(revision);
  if (!checkedRevision.ok) return checkedRevision;

  if (
    cleanLabel === undefined &&
    cleanAdapter === undefined &&
    cleanUrl === undefined &&
    cleanModels === undefined &&
    cleanDefaultModel === undefined &&
    checkedSize.value === undefined &&
    checkedQuality.value === undefined &&
    watermark === undefined &&
    setDefault === undefined
  ) {
    return bad("Pass at least one field to update.");
  }
  return {
    ok: true,
    value: {
      providerId,
      ...(cleanLabel === undefined ? {} : { label: cleanLabel }),
      ...(cleanAdapter === undefined ? {} : { adapter: cleanAdapter }),
      ...(cleanUrl === undefined ? {} : { baseUrl: cleanUrl }),
      ...(cleanModels === undefined ? {} : { models: cleanModels }),
      ...(cleanDefaultModel === undefined ? {} : { defaultModel: cleanDefaultModel }),
      ...(checkedSize.value === undefined ? {} : { size: checkedSize.value }),
      ...(checkedQuality.value === undefined ? {} : { quality: checkedQuality.value }),
      ...(watermark === undefined ? {} : { watermark }),
      ...(setDefault === undefined ? {} : { setDefault }),
      ...(checkedRevision.value === undefined ? {} : { revision: checkedRevision.value }),
    },
  };
}

export async function executeUpdateImagegenProvider(
  args: Record<string, unknown>,
  confirmed: boolean,
  platform: PlatformPort,
): Promise<ToolOutcome> {
  if (!platform.updateImagegenProvider) return toolError("unavailable", "Image generation management is unavailable.");
  const checked = checkUpdateImagegenProviderArgs(args);
  if (!checked.ok) return checked.error;
  const v = checked.value;
  const existing = platform.imagegenProviderDetail?.(v.providerId) ?? null;
  if (existing === null) {
    if (v.label === undefined || v.adapter === undefined || v.baseUrl === undefined || v.models === undefined) {
      return toolError("not_found", `Imagegen provider ${v.providerId} not found.`);
    }
  } else if (v.revision !== undefined && v.revision !== existing.revision) {
    return toolError("revision_conflict", "生图提供方配置已变化，请重新读取后再试。");
  }
  const nextModels = v.models ?? existing!.models;
  const nextDefaultModel = v.defaultModel ?? (existing && nextModels.includes(existing.defaultModel) ? existing.defaultModel : nextModels[0]!);
  if (!nextModels.includes(nextDefaultModel)) {
    return toolError("invalid_arguments", "defaultModel must be one of the provider's models.");
  }
  if (!confirmed) {
    const items: ControlProposal["items"] = [];
    const nextLabel = v.label ?? existing!.label;
    const nextAdapter = v.adapter ?? existing!.adapter;
    const nextUrl = v.baseUrl ?? existing!.baseUrl;
    if (existing === null || nextLabel !== existing.label) {
      items.push({ key: "label", label: "名称", before: existing?.label ?? "无", after: clip(nextLabel, 80) });
    }
    if (existing === null || nextAdapter !== existing.adapter) {
      items.push({ key: "adapter", label: "类型", before: existing ? ADAPTER_LABELS[existing.adapter] : "无", after: ADAPTER_LABELS[nextAdapter] });
    }
    if (existing === null || nextUrl !== existing.baseUrl) {
      items.push({ key: "baseUrl", label: "接口地址", before: existing ? clip(existing.baseUrl, 200) : "无", after: clip(nextUrl, 200) });
    }
    if (existing === null || JSON.stringify(nextModels) !== JSON.stringify(existing.models)) {
      items.push({ key: "models", label: "生图模型", before: existing ? existing.models.join("、") : "无", after: nextModels.join("、") });
    }
    if (existing === null || nextDefaultModel !== existing.defaultModel) {
      items.push({ key: "defaultModel", label: "默认模型", before: existing?.defaultModel ?? "无", after: nextDefaultModel });
    }
    if (v.size !== undefined && v.size !== existing?.defaults.size) {
      items.push({ key: "size", label: "默认尺寸", before: existing?.defaults.size ?? "1024x1024", after: v.size });
    }
    if (v.quality !== undefined && v.quality !== existing?.defaults.quality) {
      items.push({ key: "quality", label: "默认画质", before: existing?.defaults.quality ?? "standard", after: v.quality });
    }
    if (v.setDefault === true) {
      items.push({ key: "defaultImagegen", label: "设为平台默认生图", before: "当前默认", after: `${v.providerId}/${nextDefaultModel}` });
    }
    if (items.length === 0) {
      items.push({ key: "provider", label: "生图提供方", before: clip(nextLabel, 60), after: "保持当前配置" });
    }
    const proposal: ControlProposal = {
      tool: "update_imagegen_provider",
      args: { ...v },
      summary: `${existing === null ? "添加无密钥" : "更新"}生图提供方 ${clip(nextLabel, 60)}`,
      items,
    };
    return toolError(
      "confirmation_required",
      "This platform change needs the operator's confirmation in the channel. Ask the person to approve it; do not repeat the call.",
      { proposal },
    );
  }
  const result = await platform.updateImagegenProvider({
    providerId: v.providerId,
    ...(v.label === undefined ? {} : { label: v.label }),
    ...(v.adapter === undefined ? {} : { adapter: v.adapter }),
    ...(v.baseUrl === undefined ? {} : { baseUrl: v.baseUrl }),
    ...(v.models === undefined ? {} : { models: v.models }),
    ...(v.defaultModel === undefined ? {} : { defaultModel: v.defaultModel }),
    ...(v.size === undefined && v.quality === undefined && v.watermark === undefined
      ? {}
      : {
          defaults: {
            ...(v.size === undefined ? {} : { size: v.size }),
            ...(v.quality === undefined ? {} : { quality: v.quality }),
            ...(v.watermark === undefined ? {} : { watermark: v.watermark }),
          },
        }),
    ...(v.setDefault === undefined ? {} : { setDefault: v.setDefault }),
    ...(v.revision === undefined ? {} : { revision: v.revision }),
  });
  if (!result.ok) return toolError(result.code, result.message);
  return ok({
    created: result.created,
    revision: result.revision,
    provider: result.provider,
    defaultImagegen: result.defaultImagegen,
  });
}

function checkTargetArgs(args: Record<string, unknown>, toolName: string): { ok: true; value: { providerId: string; revision?: number } } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find((key) => !TARGET_ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of ${toolName}.`);
  const { providerId, revision } = args;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    return bad("providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.");
  }
  const checkedRevision = parseRevision(revision);
  if (!checkedRevision.ok) return checkedRevision;
  return { ok: true, value: { providerId, ...(checkedRevision.value === undefined ? {} : { revision: checkedRevision.value }) } };
}

export function rotateImagegenProviderKeyProposal(
  args: Record<string, unknown>,
  platform: PlatformPort | undefined,
): ToolOutcome | ControlProposal {
  const checked = checkTargetArgs(args, "rotate_imagegen_provider_key");
  if (!checked.ok) return checked.error;
  const existing = platform?.imagegenProviderDetail?.(checked.value.providerId) ?? null;
  if (existing === null) return toolError("not_found", `Imagegen provider ${checked.value.providerId} not found.`);
  if (checked.value.revision !== undefined && checked.value.revision !== existing.revision) {
    return toolError("revision_conflict", "生图提供方配置已变化，请重新读取后再试。");
  }
  return {
    tool: "rotate_imagegen_provider_key",
    args: { ...checked.value },
    summary: `更新生图提供方 ${clip(existing.label, 60)} 的 API 密钥`,
    items: [
      { key: "provider", label: "生图提供方", before: `${clip(existing.label, 60)}（${existing.providerId}）`, after: `${clip(existing.label, 60)}（${existing.providerId}）` },
      { key: "apiKey", label: "API 密钥", before: existing.apiKeyConfigured ? "已配置（将被替换）" : "未配置", after: "由你在确认时填写（仅存于宿主）" },
    ],
  };
}

export async function executeRotateImagegenProviderKey(
  args: Record<string, unknown>,
  ownerFields: Readonly<Record<string, string>>,
  platform: PlatformPort,
): Promise<ToolOutcome> {
  if (!platform.rotateImagegenProviderKey) return toolError("unavailable", "Image generation management is unavailable.");
  const checked = checkTargetArgs(args, "rotate_imagegen_provider_key");
  if (!checked.ok) return checked.error;
  const apiKey = ownerFields.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "") return toolError("fields_required", "apiKey is required.");
  let result: Awaited<ReturnType<NonNullable<PlatformPort["rotateImagegenProviderKey"]>>>;
  try {
    result = await platform.rotateImagegenProviderKey({
      providerId: checked.value.providerId,
      apiKey: apiKey.trim(),
      ...(checked.value.revision === undefined ? {} : { revision: checked.value.revision }),
    });
  } catch {
    return toolError("unavailable", "The imagegen API key could not be updated; nothing was changed.");
  }
  if (!result.ok) {
    return toolError(result.code, result.message.split(apiKey).join("[redacted]").split(apiKey.trim()).join("[redacted]"));
  }
  return ok({ providerId: checked.value.providerId, label: result.label, revision: result.revision });
}

export async function executeRemoveImagegenProvider(
  args: Record<string, unknown>,
  confirmed: boolean,
  platform: PlatformPort,
): Promise<ToolOutcome> {
  if (!platform.removeImagegenProvider) return toolError("unavailable", "Image generation management is unavailable.");
  const checked = checkTargetArgs(args, "remove_imagegen_provider");
  if (!checked.ok) return checked.error;
  const existing = platform.imagegenProviderDetail?.(checked.value.providerId) ?? null;
  if (existing === null) return toolError("not_found", `Imagegen provider ${checked.value.providerId} not found.`);
  if (checked.value.revision !== undefined && checked.value.revision !== existing.revision) {
    return toolError("revision_conflict", "生图提供方配置已变化，请重新读取后再试。");
  }
  if (!confirmed) {
    const proposal: ControlProposal = {
      tool: "remove_imagegen_provider",
      args: { ...checked.value },
      summary: `移除生图提供方 ${clip(existing.label, 60)}`,
      items: [
        { key: "provider", label: "生图提供方", before: `${clip(existing.label, 60)}（${existing.providerId}）`, after: "移除（地址与密钥均不保留）" },
        { key: "models", label: "关联模型", before: existing.models.join("、"), after: "移除" },
      ],
    };
    return toolError(
      "confirmation_required",
      "This platform change needs the operator's confirmation in the channel. Ask the person to approve it; do not repeat the call.",
      { proposal },
    );
  }
  const result = await platform.removeImagegenProvider({
    providerId: checked.value.providerId,
    ...(checked.value.revision === undefined ? {} : { revision: checked.value.revision }),
  });
  if (!result.ok) return toolError(result.code, result.message);
  return ok({
    providerId: checked.value.providerId,
    label: result.label,
    revision: result.revision,
    defaultImagegen: result.defaultImagegen,
  });
}

export async function executeSetDefaultImagegen(
  args: Record<string, unknown>,
  confirmed: boolean,
  platform: PlatformPort,
): Promise<ToolOutcome> {
  if (!platform.setDefaultImagegen) return toolError("unavailable", "Image generation management is unavailable.");
  const unknown = Object.keys(args).find((key) => !DEFAULT_ALLOWED.includes(key));
  if (unknown !== undefined) return toolError("invalid_arguments", `${clip(unknown, 40)} is not an argument of set_default_imagegen.`);
  const providerId = typeof args.providerId === "string" && args.providerId.trim() !== "" ? args.providerId.trim() : undefined;
  const model = typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : undefined;
  if (providerId === undefined && model !== undefined) {
    return toolError("invalid_arguments", "providerId is required when model is specified.");
  }
  let resolvedModel = model;
  if (providerId !== undefined) {
    if (!PROVIDER_ID.test(providerId)) return toolError("invalid_arguments", "Invalid providerId.");
    const existing = platform.imagegenProviderDetail?.(providerId) ?? null;
    if (existing === null) return toolError("not_found", `Imagegen provider ${providerId} not found.`);
    resolvedModel = model ?? existing.defaultModel;
    if (!existing.models.includes(resolvedModel)) {
      return toolError("invalid_arguments", `Model ${clip(resolvedModel, 80)} is not registered on ${providerId}.`);
    }
  }
  const selection = providerId === undefined ? null : { providerId, model: resolvedModel! };
  if (!confirmed) {
    const current = platform.defaultImagegen?.() ?? null;
    const after = selection === null ? "未设置" : `${selection.providerId}/${selection.model}`;
    const proposal: ControlProposal = {
      tool: "set_default_imagegen",
      args: selection === null ? {} : { providerId: selection.providerId, model: selection.model },
      summary: selection === null ? "清除默认生图配置" : `将默认生图设为 ${after}`,
      items: [
        {
          key: "defaultImagegen",
          label: "平台默认生图",
          before: current === null ? "未设置" : `${current.providerId}/${current.model}`,
          after,
        },
      ],
    };
    return toolError(
      "confirmation_required",
      "This platform change needs the operator's confirmation in the channel. Ask the person to approve it; do not repeat the call.",
      { proposal },
    );
  }
  const result = await platform.setDefaultImagegen(selection);
  if (!result.ok) return toolError(result.code, result.message);
  return ok({ defaultImagegen: platform.defaultImagegen?.() ?? null });
}
