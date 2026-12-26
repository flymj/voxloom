/**
 * Host-side execution service for the `imagegen` capability.
 *
 * Reads operator-configured imagegen providers directly from `provisions.json` in the parent
 * process (so API keys and upstream URLs never reach the executor or renderer), invokes the
 * shared `@aerie/agent-core` adapters (OpenAI, Bailian/DashScope, Gemini/Imagen, qwen-image-chat),
 * validates output bytes, and publishes each generated image straight into the run's ArtifactStore.
 */
import { createHash } from "node:crypto";
import { imagegen } from "@aerie/agent-core";
import { imagegenApiKey, readProvisionsRoot } from "../../config/provisions.ts";
import type { ImagegenProviderProvision } from "../../config/imagegen-provisions.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import {
  ImagegenCapabilityError,
  imagegenArgsSchemas,
  imagegenGenerateResultSchema,
  imagegenListProvidersResultSchema,
  type ImagegenExecutionPort,
  type ImagegenOperation,
} from "./imagegen-protocol.ts";

export interface ImagegenTask {
  userId: string;
  requestId: string;
  isLive: () => boolean;
  onUnconfigured?: () => void;
}

const SUPPORTED_CLOUD_ADAPTERS = ["openai", "bailian", "gemini"] as const;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const MAX_GENERATION_MS = 180_000;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function extForMediaType(mediaType: string): string {
  if (mediaType === "image/jpeg") return ".jpg";
  if (mediaType === "image/webp") return ".webp";
  if (mediaType === "image/gif") return ".gif";
  return ".png";
}

function sanitizeBaseName(raw: string | undefined, fallback: string): string {
  const source = (raw ?? "").trim();
  const stripped = source.replace(/\.[a-z0-9]{1,8}$/iu, "");
  const cleaned = stripped.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80);
  return cleaned || fallback;
}

function safeMarkdownAlt(prompt: string): string {
  const cleaned = prompt.replace(/[\r\n\[\]()]+/gu, " ").replace(/\s+/gu, " ").trim();
  return (cleaned.slice(0, 80) || "Generated image");
}

function scrubSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("[redacted]");
}

function toRuntimeProvider(provision: ImagegenProviderProvision): imagegen.ImagegenProvider {
  return {
    adapter: provision.adapter,
    base_url: provision.baseUrl.replace(/\/+$/u, ""),
    default_model: provision.defaultModel,
    models: [...provision.models],
    defaults: {
      size: provision.defaults.size,
      quality: provision.defaults.quality,
      ...(provision.defaults.watermark === undefined ? {} : { watermark: provision.defaults.watermark }),
    },
    timeout_seconds: Math.floor(MAX_GENERATION_MS / 1000),
  };
}

function buildAdapter(provision: ImagegenProviderProvision, apiKey: string): imagegen.ImagegenAdapter {
  const provider = toRuntimeProvider(provision);
  const secret = apiKey || null;
  switch (provision.adapter) {
    case "openai":
      return new imagegen.OpenAiImageAdapter(provider, secret);
    case "bailian":
      return new imagegen.BailianImageAdapter(provider, secret);
    case "gemini":
      return new imagegen.GeminiImageAdapter(provider, secret);
    case "qwen-image-chat":
      return new imagegen.QwenImageChatAdapter(provider, secret);
  }
}

async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new ImagegenCapabilityError("imagegen_cancelled");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ImagegenCapabilityError("imagegen_cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class HostImagegenService {
  readonly #provisionsRoot: string;
  readonly #artifacts: ArtifactStore;
  readonly #now: () => number;
  readonly #pollIntervalMs: number;

  constructor(options: {
    provisionsRoot: string;
    artifacts: ArtifactStore;
    now?: () => number;
    pollIntervalMs?: number;
  }) {
    this.#provisionsRoot = options.provisionsRoot;
    this.#artifacts = options.artifacts;
    this.#now = options.now ?? Date.now;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  port(task: ImagegenTask): ImagegenExecutionPort {
    return {
      invoke: async (operation, args, context) => {
        if (context.signal.aborted) throw new ImagegenCapabilityError("imagegen_cancelled");
        if (!task.isLive()) throw new ImagegenCapabilityError("imagegen_unavailable");
        return await this.#invoke(task, operation, args, context);
      },
    };
  }

  async #invoke(
    task: ImagegenTask,
    operation: ImagegenOperation,
    rawArgs: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null },
  ): Promise<Record<string, unknown>> {
    if (operation === "list_providers") {
      const parsed = imagegenArgsSchemas.list_providers.safeParse(rawArgs);
      if (!parsed.success) throw new ImagegenCapabilityError("imagegen_invalid_input");
      const provisions = readProvisionsRoot(this.#provisionsRoot);
      const list = provisions.imagegenProviders;
      const dflt = provisions.defaultImagegen
        ?? (list.length > 0 ? { providerId: list[0]!.providerId, model: list[0]!.defaultModel } : null);
      return imagegenListProvidersResultSchema.parse({
        configured: list.length > 0,
        default_imagegen: dflt === null ? null : { provider_id: dflt.providerId, model: dflt.model },
        providers: list.map((p) => ({
          provider_id: p.providerId,
          label: p.label,
          adapter: p.adapter,
          default_model: p.defaultModel,
          models: [...p.models],
          defaults: { size: p.defaults.size, quality: p.defaults.quality },
        })),
        supported_adapters: [...SUPPORTED_CLOUD_ADAPTERS],
      }) as Record<string, unknown>;
    }

    const parsed = imagegenArgsSchemas.generate.safeParse(rawArgs);
    if (!parsed.success) throw new ImagegenCapabilityError("imagegen_invalid_input");
    const args = parsed.data;

    const provisions = readProvisionsRoot(this.#provisionsRoot);
    const all = provisions.imagegenProviders;
    if (all.length === 0) {
      task.onUnconfigured?.();
      return imagegenGenerateResultSchema.parse({
        status: "unconfigured",
        configured: false,
        code: "imagegen_unconfigured",
        message:
          "尚未配置生图模型。请在 Flybots「模型 → 图像生成」（或下方配置按钮）中添加 OpenAI、百炼（Bailian）或 Gemini 生图提供方，配置完成后即可直接生成图片。",
        supported_adapters: [...SUPPORTED_CLOUD_ADAPTERS],
      }) as Record<string, unknown>;
    }

    let provider: ImagegenProviderProvision | undefined;
    if (args.provider !== undefined) {
      provider = all.find((item) => item.providerId === args.provider);
      if (!provider) {
        return imagegenGenerateResultSchema.parse({
          status: "error",
          code: "imagegen_provider_not_found",
          message: `未找到生图提供方 "${args.provider}"。当前可用：${all.map((p) => p.providerId).join("、")}。`,
        }) as Record<string, unknown>;
      }
    } else if (provisions.defaultImagegen !== null) {
      provider = all.find((item) => item.providerId === provisions.defaultImagegen!.providerId) ?? all[0];
    } else {
      provider = all[0];
    }

    if (!provider) {
      task.onUnconfigured?.();
      return imagegenGenerateResultSchema.parse({
        status: "unconfigured",
        configured: false,
        code: "imagegen_unconfigured",
        message: "尚未配置生图模型。请先在「模型 → 图像生成」中配置生图提供方。",
        supported_adapters: [...SUPPORTED_CLOUD_ADAPTERS],
      }) as Record<string, unknown>;
    }

    const apiKey = imagegenApiKey(provisions, provider);
    if (apiKey === "" && provider.keyProviderId !== undefined) {
      return imagegenGenerateResultSchema.parse({
        status: "error",
        code: "imagegen_provider_failed",
        message: `生图服务商「${provider.label}」用的是模型服务商 ${provider.keyProviderId} 的密钥，但那个服务商已经删除、换了地址或没有密钥。请在 设置 → 模型 里为它填写密钥。`,
      }) as Record<string, unknown>;
    }
    const model = args.model
      ?? (provisions.defaultImagegen?.providerId === provider.providerId
        ? provisions.defaultImagegen.model
        : provider.defaultModel);
    const request: imagegen.ImagegenRequest = {
      prompt: args.prompt,
      model,
      size: args.size ?? provider.defaults.size,
      quality: args.quality ?? provider.defaults.quality,
      ...(args.n === undefined ? {} : { n: args.n }),
    };

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    context.signal.addEventListener("abort", onParentAbort, { once: true });
    const now = this.#now();
    const hardDeadline = context.deadlineAt === null
      ? now + MAX_GENERATION_MS
      : Math.min(context.deadlineAt, now + MAX_GENERATION_MS);
    const remaining = Math.max(1_000, hardDeadline - now);
    const timer = setTimeout(() => controller.abort(), remaining);

    try {
      const adapter = buildAdapter(provider, apiKey);
      let jobId: string;
      let downloaded: imagegen.DownloadedImage[];

      if (adapter.generate && (!adapter.supportsSync || adapter.supportsSync(request))) {
        const res = await adapter.generate(request, controller.signal);
        jobId = res.job_id;
        downloaded = res.images;
      } else {
        jobId = await adapter.submit(request, controller.signal);
        let imagesRef: imagegen.ProviderImage[] = [];
        for (;;) {
          if (context.signal.aborted) throw new ImagegenCapabilityError("imagegen_cancelled");
          if (this.#now() >= hardDeadline) throw new ImagegenCapabilityError("imagegen_timed_out");
          const polled = await adapter.poll(jobId, controller.signal);
          if (polled.status === "done") {
            imagesRef = polled.images;
            break;
          }
          if (polled.status === "error") {
            return imagegenGenerateResultSchema.parse({
              status: "error",
              code: "imagegen_provider_failed",
              message: "生图任务失败，请稍后重试。",
            }) as Record<string, unknown>;
          }
          await sleepWithSignal(this.#pollIntervalMs, controller.signal);
        }
        downloaded = [];
        for (const item of imagesRef.slice(0, 4)) {
          downloaded.push(await adapter.download(item, controller.signal));
        }
      }

      if (downloaded.length === 0) {
        return imagegenGenerateResultSchema.parse({
          status: "error",
          code: "imagegen_empty_output",
          message: "生图服务未返回图片内容，请稍后重试或换一个提示词。",
        }) as Record<string, unknown>;
      }

      const published: Array<{
        revision_id: string;
        artifact_id: string;
        name: string;
        media_type: string;
        size_bytes: number;
        markdown: string;
      }> = [];

      const base = sanitizeBaseName(args.name, `generated-${jobId.replace(/[^A-Za-z0-9_-]+/gu, "").slice(0, 12) || "image"}`);
      const alt = safeMarkdownAlt(args.prompt);

      for (const [index, img] of downloaded.slice(0, 4).entries()) {
        if (img.bytes.byteLength === 0 || img.bytes.byteLength > imagegen.MAX_IMAGE_BYTES) {
          throw new ImagegenCapabilityError("imagegen_failed");
        }
        const mediaType = imagegen.imageMediaType(img.bytes);
        if (!mediaType) {
          return imagegenGenerateResultSchema.parse({
            status: "error",
            code: "imagegen_invalid_image",
            message: "生图服务返回的内容不是有效的 PNG/JPEG/WebP 图片。",
          }) as Record<string, unknown>;
        }
        const suffix = downloaded.length > 1 ? `-${index + 1}` : "";
        const fileName = `${base}${suffix}${extForMediaType(mediaType)}`;
        const record = this.#artifacts.publish({
          userId: task.userId,
          producerRequestId: task.requestId,
          kind: "file",
          name: fileName,
          description: args.prompt.slice(0, 300),
          mediaType,
          content: { bytes: img.bytes, sha256: sha256Hex(img.bytes) },
          source: {
            kind: "imagegen",
            adapter: provider.adapter,
            providerId: provider.providerId,
            model,
            jobId,
          },
          now: this.#now(),
        });
        published.push({
          revision_id: record.revisionId,
          artifact_id: record.artifactId,
          name: record.name,
          media_type: record.mediaType,
          size_bytes: record.sizeBytes,
          markdown: `![${alt}](artifact:${record.name})`,
        });
      }

      return imagegenGenerateResultSchema.parse({
        status: "ok",
        provider_id: provider.providerId,
        adapter: provider.adapter,
        model,
        job_id: jobId,
        images: published,
      }) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ImagegenCapabilityError) throw error;
      if (context.signal.aborted) throw new ImagegenCapabilityError("imagegen_cancelled");
      if (this.#now() >= hardDeadline) throw new ImagegenCapabilityError("imagegen_timed_out");
      if (error instanceof imagegen.ImagegenError) {
        return imagegenGenerateResultSchema.parse({
          status: "error",
          code: error.code.slice(0, 128),
          message: scrubSecret(error.message, provider.apiKey).slice(0, 900),
        }) as Record<string, unknown>;
      }
      const message = error instanceof Error ? scrubSecret(error.message, provider.apiKey) : "生图失败，请稍后重试。";
      return imagegenGenerateResultSchema.parse({
        status: "error",
        code: "imagegen_failed",
        message: message.slice(0, 900),
      }) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onParentAbort);
    }
  }
}
