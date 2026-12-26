import { z } from "zod";

export const IMAGEGEN_ADAPTERS = ["openai", "bailian", "gemini", "qwen-image-chat"] as const;
export type ImagegenAdapterKind = (typeof IMAGEGEN_ADAPTERS)[number];

export const IMAGEGEN_QUALITIES = ["auto", "fast", "standard", "high"] as const;
export type ImagegenQuality = (typeof IMAGEGEN_QUALITIES)[number];

const providerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);

const modelIdSchema = z.string().trim().min(1).max(200);
const sizeSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^(?:auto|1k|2k|4k|1:1|16:9|9:16|4:3|3:4|\d{3,4}[x*]\d{3,4})$/iu);

export const imagegenDefaultsSchema = z
  .object({
    size: sizeSchema.default("1024x1024"),
    quality: z.enum(IMAGEGEN_QUALITIES).default("standard"),
    watermark: z.boolean().optional(),
  })
  .strict();

export const imagegenProviderProvisionSchema = z
  .object({
    providerId: providerIdSchema,
    label: z.string().trim().min(1).max(200),
    adapter: z.enum(IMAGEGEN_ADAPTERS),
    baseUrl: z.string().trim().min(1).max(2_000),
    apiKey: z.string().trim().max(4_096).default(""),
    /** Uses the key of this model provider, as it is at the time, instead of one of its own. Only towards the same origin. */
    keyProviderId: providerIdSchema.optional(),
    models: z.array(modelIdSchema).min(1).max(64),
    defaultModel: modelIdSchema,
    defaults: imagegenDefaultsSchema.default({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      const parsed = new URL(value.baseUrl);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseUrl"], message: "baseUrl must be an http(s) URL without credentials or fragment" });
      }
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseUrl"], message: "baseUrl must be a valid http(s) URL" });
    }
    if (!value.models.includes(value.defaultModel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["defaultModel"], message: "defaultModel must be one of models" });
    }
  });

export type ImagegenProviderProvision = z.output<typeof imagegenProviderProvisionSchema>;

export interface ImagegenProviderProvisionInput {
  providerId: string;
  label: string;
  adapter: ImagegenAdapterKind;
  baseUrl: string;
  apiKey: string;
  /** Use this model provider's key; `apiKey` is then dropped. */
  keyProviderId?: string | undefined;
  models: readonly string[];
  defaultModel?: string | undefined;
  defaults?: {
    size?: string | undefined;
    quality?: ImagegenQuality | undefined;
    watermark?: boolean | undefined;
  } | undefined;
}

export interface ImagegenProviderProvisionDTO {
  providerId: string;
  label: string;
  adapter: ImagegenAdapterKind;
  baseUrl?: string;
  apiKeyConfigured: boolean;
  keyProviderId?: string;
  models: string[];
  defaultModel: string;
  defaults: {
    size: string;
    quality: ImagegenQuality;
    watermark?: boolean;
  };
}

export interface DefaultImagegenProvision {
  providerId: string;
  model: string;
}

export interface ImagegenProvisionsDTO {
  revision: number;
  defaultImagegen: DefaultImagegenProvision | null;
  providers: ImagegenProviderProvisionDTO[];
}

export function normalizeImagegenProviderInput(
  input: ImagegenProviderProvisionInput,
  existing?: ImagegenProviderProvision,
): ImagegenProviderProvision {
  const models = [...new Set(input.models.map((m) => m.trim()).filter(Boolean))];
  const defaultModel = input.defaultModel?.trim() || (existing && models.includes(existing.defaultModel) ? existing.defaultModel : models[0] ?? "");
  const defaults = {
    size: input.defaults?.size ?? existing?.defaults.size ?? "1024x1024",
    quality: input.defaults?.quality ?? existing?.defaults.quality ?? "standard",
    ...(input.defaults?.watermark !== undefined
      ? { watermark: input.defaults.watermark }
      : existing?.defaults.watermark !== undefined
        ? { watermark: existing.defaults.watermark }
        : {}),
  };
  return imagegenProviderProvisionSchema.parse({
    providerId: input.providerId.trim(),
    label: input.label.trim(),
    adapter: input.adapter,
    baseUrl: input.baseUrl.trim(),
    apiKey: input.keyProviderId === undefined ? input.apiKey.trim() : "",
    ...(input.keyProviderId === undefined ? {} : { keyProviderId: input.keyProviderId }),
    models,
    defaultModel,
    defaults,
  });
}

/** The key a provider's requests carry: its own, or the one of the model provider it names. "" when that one is gone or has moved to another origin. */
export function imagegenApiKey(
  payload: { providers: ReadonlyArray<{ providerId: string; baseUrl: string; apiKey: string }> },
  provider: Pick<ImagegenProviderProvision, "apiKey" | "baseUrl" | "keyProviderId">,
): string {
  if (provider.keyProviderId === undefined) return provider.apiKey;
  const source = payload.providers.find((item) => item.providerId === provider.keyProviderId);
  return source !== undefined && URL.canParse(source.baseUrl) && new URL(source.baseUrl).origin === new URL(provider.baseUrl).origin ? source.apiKey : "";
}

export function presentImagegenProvider(
  provider: ImagegenProviderProvision,
  apiKeyConfigured: boolean,
  options: { includeBaseUrl?: boolean } = {},
): ImagegenProviderProvisionDTO {
  return {
    providerId: provider.providerId,
    label: provider.label,
    adapter: provider.adapter,
    ...(options.includeBaseUrl === false ? {} : { baseUrl: provider.baseUrl }),
    apiKeyConfigured,
    ...(provider.keyProviderId === undefined ? {} : { keyProviderId: provider.keyProviderId }),
    models: [...provider.models],
    defaultModel: provider.defaultModel,
    defaults: {
      size: provider.defaults.size,
      quality: provider.defaults.quality,
      ...(provider.defaults.watermark === undefined ? {} : { watermark: provider.defaults.watermark }),
    },
  };
}
