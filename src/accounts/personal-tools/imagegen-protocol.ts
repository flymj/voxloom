/**
 * imagegen: host capability allowing a running personal Agent to generate images through
 * operator-configured providers (OpenAI, Bailian/DashScope, Gemini/Imagen, or local qwen-image-chat)
 * without exposing upstream API keys or endpoints to the executor.
 *
 * Generated images are validated and automatically published into the run's ArtifactStore so
 * desktop clients (Flybots) display them inline immediately.
 */
import { z } from "zod";
import { IMAGEGEN_ADAPTERS, IMAGEGEN_QUALITIES } from "../../config/imagegen-provisions.ts";

export const IMAGEGEN_PROVIDER_ID = "voxloom.imagegen";
export const IMAGEGEN_NAMESPACE = "imagegen";

export const IMAGEGEN_OPERATIONS = ["generate", "list_providers"] as const;
export type ImagegenOperation = (typeof IMAGEGEN_OPERATIONS)[number];

export const IMAGEGEN_ERROR_CODES = [
  "imagegen_invalid_input",
  "imagegen_unavailable",
  "imagegen_unconfigured",
  "imagegen_failed",
  "imagegen_cancelled",
  "imagegen_timed_out",
] as const;
export type ImagegenErrorCode = (typeof IMAGEGEN_ERROR_CODES)[number];

export class ImagegenCapabilityError extends Error {
  constructor(readonly code: ImagegenErrorCode) {
    super(code);
    this.name = "ImagegenCapabilityError";
  }
}

export const IMAGEGEN_INSTRUCTION =
  "需要为用户生成图片、插画、海报、配图或概念图时，直接调用 imagegen.generate（可省略 provider 和 model 以使用平台默认生图配置；也可先调用 imagegen.list_providers 查看已配置的生图提供方和模型）。生成成功后图片会自动保存为本次运行的产物并在对话中直接展示，你也可以在回复正文里用 `![描述](artifact:<name>)` 将生成的图片嵌入到合适位置。如果返回 `status: \"unconfigured\"`（code 为 `imagegen_unconfigured`），请如实告诉用户尚未配置生图模型，并提示他们在「模型 → 图像生成」（或下方快捷配置按钮）中配置 OpenAI、百炼（Bailian）或 Gemini 生图提供方即可使用；不要伪造图片或虚假链接。";

const providerId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const modelId = z.string().trim().min(1).max(200);
const sizePattern = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^(?:auto|1k|2k|4k|1:1|16:9|9:16|4:3|3:4|\d{3,4}[x*]\d{3,4})$/iu);

export const imagegenArgsSchemas = {
  generate: z
    .object({
      prompt: z.string().trim().min(1).max(32_000),
      provider: providerId.optional(),
      model: modelId.optional(),
      size: sizePattern.optional(),
      quality: z.enum(IMAGEGEN_QUALITIES).optional(),
      n: z.number().int().min(1).max(4).optional(),
      name: z.string().trim().min(1).max(160).optional(),
    })
    .strict(),
  list_providers: z.object({}).strict(),
} as const;

export const imagegenParameters: Record<ImagegenOperation, Record<string, unknown>> = {
  generate: {
    type: "object",
    additionalProperties: false,
    required: ["prompt"],
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 32000, description: "Detailed image generation prompt." },
      provider: { type: "string", minLength: 1, maxLength: 128, description: "Optional providerId from imagegen.list_providers. Omit to use default." },
      model: { type: "string", minLength: 1, maxLength: 200, description: "Optional model id. Omit to use default." },
      size: { type: "string", minLength: 1, maxLength: 32, description: "Optional size or aspect ratio (e.g. 1024x1024, 16:9, 2K, auto)." },
      quality: { type: "string", enum: [...IMAGEGEN_QUALITIES], description: "Optional quality level." },
      n: { type: "integer", minimum: 1, maximum: 4, description: "Number of images to generate (1-4, default 1)." },
      name: { type: "string", minLength: 1, maxLength: 160, description: "Optional base filename for the generated image artifact." },
    },
  },
  list_providers: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
};

export const imagegenDescriptions: Record<ImagegenOperation, string> = {
  generate:
    "根据文字提示词生成一张或多张图片，并自动发布为本次运行的产物（会在对话中直接显示，也可用 ![说明](artifact:<name>) 嵌入正文）。省略 provider/model 即使用默认配置。若尚未配置生图提供方，会返回 status=unconfigured 及配置引导。",
  list_providers:
    "查看当前平台已配置的生图提供方、支持模型与默认配置（不含密钥或接口地址）。",
};

const generatedImageItemSchema = z
  .object({
    revision_id: z.string().uuid(),
    artifact_id: z.string().uuid(),
    name: z.string().min(1).max(200),
    media_type: z.string().min(3).max(120),
    size_bytes: z.number().int().min(1),
    markdown: z.string().min(1).max(500),
  })
  .strict();

export const imagegenGenerateResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      provider_id: z.string().min(1).max(128),
      adapter: z.enum(IMAGEGEN_ADAPTERS),
      model: z.string().min(1).max(200),
      job_id: z.string().min(1).max(200),
      images: z.array(generatedImageItemSchema).min(1).max(4),
    })
    .strict(),
  z
    .object({
      status: z.literal("unconfigured"),
      configured: z.literal(false),
      code: z.literal("imagegen_unconfigured"),
      message: z.string().min(1).max(1_000),
      supported_adapters: z.array(z.enum(IMAGEGEN_ADAPTERS)).min(1).max(8),
    })
    .strict(),
  z
    .object({
      status: z.literal("error"),
      code: z.string().min(1).max(128),
      message: z.string().min(1).max(1_000),
    })
    .strict(),
]);

export const imagegenListProvidersResultSchema = z
  .object({
    configured: z.boolean(),
    default_imagegen: z
      .object({
        provider_id: z.string().min(1).max(128),
        model: z.string().min(1).max(200),
      })
      .strict()
      .nullable(),
    providers: z
      .array(
        z
          .object({
            provider_id: z.string().min(1).max(128),
            label: z.string().min(1).max(200),
            adapter: z.enum(IMAGEGEN_ADAPTERS),
            default_model: z.string().min(1).max(200),
            models: z.array(z.string().min(1).max(200)).max(64),
            defaults: z
              .object({
                size: z.string().min(1).max(32),
                quality: z.enum(IMAGEGEN_QUALITIES),
              })
              .strict(),
          })
          .strict(),
      )
      .max(32),
    supported_adapters: z.array(z.enum(IMAGEGEN_ADAPTERS)).min(1).max(8),
  })
  .strict();

export const imagegenResultSchema = z.union([
  imagegenGenerateResultSchema,
  imagegenListProvidersResultSchema,
]);

export interface ImagegenExecutionPort {
  invoke(
    operation: ImagegenOperation,
    args: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null },
  ): Promise<Record<string, unknown>>;
}
