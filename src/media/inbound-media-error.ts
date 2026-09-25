export type InboundMediaStage = "download_url" | "download_bytes" | "validation" | "adapter" | "unknown";
export type InboundMediaFailureReason =
  | "http_error" | "network" | "timeout" | "too_large" | "unsupported_format"
  | "empty" | "invalid_response" | "unavailable" | "unknown";

const STAGES = new Set<InboundMediaStage>(["download_url", "download_bytes", "validation", "adapter", "unknown"]);
const REASONS = new Set<InboundMediaFailureReason>([
  "http_error", "network", "timeout", "too_large", "unsupported_format",
  "empty", "invalid_response", "unavailable", "unknown",
]);
const PROVIDER_CODES = new Set(["unknownError"]);
const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/** Carries only safe, bounded metadata across channel boundaries. Never attach raw errors or response bodies. */
export class InboundMediaError extends Error {
  readonly stage: InboundMediaStage;
  readonly reason: InboundMediaFailureReason;
  readonly status: number | null;
  readonly providerCode: string | null;
  readonly requestId: string | null;

  constructor(input: {
    stage: InboundMediaStage;
    reason: InboundMediaFailureReason;
    status?: number | null;
    providerCode?: string | null;
    requestId?: string | null;
  }) {
    super("Inbound media read failed");
    this.name = "InboundMediaError";
    this.stage = STAGES.has(input.stage) ? input.stage : "unknown";
    this.reason = REASONS.has(input.reason) ? input.reason : "unknown";
    this.status = Number.isInteger(input.status) && input.status! >= 100 && input.status! <= 599
      ? input.status! : null;
    this.providerCode = typeof input.providerCode === "string" && PROVIDER_CODES.has(input.providerCode)
      ? input.providerCode : null;
    this.requestId = typeof input.requestId === "string" && REQUEST_ID.test(input.requestId)
      ? input.requestId : null;
  }
}

type MediaFailureCategory = "temporary" | "permission" | "too_large" | "unsupported_format" | "unavailable" | "unknown";

export interface InboundMediaDiagnostic {
  kind: "inbound_media_failure";
  version: 1;
  stage: InboundMediaStage;
  reason: InboundMediaFailureReason;
  status: number | null;
  providerCode: string | null;
  requestId: string | null;
  category: MediaFailureCategory;
}

/** Raw exception text can contain signed URLs, tokens, or callback credentials. */
export function inboundMediaDiagnostic(error: unknown, stage: InboundMediaStage = "unknown"): InboundMediaDiagnostic {
  let safe: InboundMediaError;
  if (error instanceof InboundMediaError) {
    // Revalidate at the persistence boundary even if an upstream caller changed fields.
    safe = new InboundMediaError(error);
  } else {
    let reason: InboundMediaFailureReason = "unknown";
    if (stage === "validation" && error instanceof Error) {
      // These are fixed local snapshot-validation messages, never provider text.
      if (error.message === "Inbound images exceed the attachment count limit" ||
          error.message === "Inbound images exceed the total byte limit") reason = "too_large";
      else if (error.message === "Unsupported inbound image type") reason = "unsupported_format";
      else reason = "invalid_response";
    }
    safe = new InboundMediaError({ stage, reason });
  }
  const status = safe.status;
  const category: MediaFailureCategory = safe.reason === "too_large" || status === 413
    ? "too_large"
    : safe.reason === "unsupported_format" || status === 415
    ? "unsupported_format"
    : status === 401 || status === 403
    ? "permission"
    : safe.reason === "network" || safe.reason === "timeout" || status === 408 || status === 429 || (status !== null && status >= 500)
    ? "temporary"
    : safe.reason === "unavailable"
    ? "unavailable"
    : "unknown";
  return {
    kind: "inbound_media_failure", version: 1,
    stage: safe.stage, reason: safe.reason, status,
    providerCode: safe.providerCode, requestId: safe.requestId, category,
  };
}

export function inboundMediaFailureHint(
  diagnostic: InboundMediaDiagnostic,
  subject: "image" | "file" = "image",
): string {
  const prefix = `${subject === "file" ? "文件" : "图片"}暂时无法读取：`;
  const step = diagnostic.stage === "download_url" ? `获取${subject}下载地址时` : `下载${subject}时`;
  switch (diagnostic.category) {
    case "permission":
      return `${prefix}${step}被拒绝访问，请管理员检查机器人权限和配置，或补充文字描述。`;
    case "too_large":
      return subject === "file"
        ? `${prefix}文件或文件总量过大，请压缩文件或减少个数后重发。`
        : `${prefix}图片或图片总量过大，请压缩图片或减少张数后重发。`;
    case "unsupported_format":
      return subject === "file"
        ? `${prefix}文件内容异常无法保存，请确认文件完整后重发，或补充文字描述。`
        : `${prefix}图片格式不受支持，请改用 PNG、JPEG、WebP 或 GIF 后重发。`;
    case "temporary":
      if (diagnostic.reason === "timeout" || diagnostic.status === 408) {
        return `${prefix}${step}请求超时，请稍后重发，或补充文字描述。`;
      }
      if (diagnostic.status !== null && diagnostic.status >= 500) {
        return `${prefix}${step}服务端暂时出错（HTTP ${diagnostic.status}），请稍后重发，或补充文字描述。`;
      }
      if (diagnostic.status === 429) {
        return `${prefix}${subject}服务请求受限，请稍后重发，或补充文字描述。`;
      }
      return `${prefix}${step}网络请求失败，请稍后重发，或补充文字描述。`;
    case "unavailable":
      return subject === "file"
        ? `${prefix}当前会话无法保存接收到的文件，请检查通道与编码工作区配置，或补充文字描述。`
        : `${prefix}此通道暂不支持读取图片，请管理员检查通道配置，或补充文字描述。`;
    case "unknown":
      return `${prefix}未能确认失败原因，请稍后重发，或补充文字描述。`;
  }
}
