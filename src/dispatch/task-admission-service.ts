import { z } from "zod";

import type {
  CodingTaskReference,
  CodingTaskResult,
} from "../coding/task-attempt-model.ts";
import type { CodingTaskBrief } from "../coding/task-model.ts";
import {
  DEFAULT_PUBLIC_PATH_POLICY,
  type PublicPathPolicy,
} from "../presentation/public-path-policy.ts";

const boundedText = (maximum: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((value) => Array.from(value).length <= maximum)
    .refine((value) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value));

const briefSchema = z
  .object({
    schemaVersion: z.literal("voxloom.coding-task-brief.v1"),
    intention: boundedText(500),
    steps: z.array(boundedText(240)).min(2).max(5),
    deliverables: z.array(boundedText(200)).max(5),
    source: z.literal("model"),
  })
  .strict();

const preparationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), brief: briefSchema }).strict(),
  z
    .object({
      status: z.literal("clarification_required"),
      question: boundedText(500),
    })
    .strict(),
]);

export type CodingTaskPreparation =
  | { status: "ready"; brief: CodingTaskBrief }
  | { status: "clarification_required"; question: string };

export interface CodingTaskPreparationInput {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  modelId: string;
  workspaceDisplayName: string;
  message: string;
  conversationContext?: ReadonlyArray<{
    direction: "inbound" | "assistant";
    actorDisplayName: string;
    text: string;
  }>;
}

export interface CodingTaskPreparationPort {
  prepareCodingTask(
    input: CodingTaskPreparationInput,
  ): Promise<CodingTaskPreparation>;
}

export function projectCodingTaskReference(input: {
  taskId: string;
  result: CodingTaskResult;
  pathPolicy: PublicPathPolicy;
}): CodingTaskReference {
  const sanitize = (value: string, maximum = 2_000) =>
    Array.from(input.pathPolicy.sanitize(value)).slice(0, maximum).join("");
  return {
    taskId: input.taskId,
    resultId: input.result.resultId,
    resultDigest: input.result.resultDigest,
    summary: sanitize(input.result.summary),
    facts: input.result.facts.slice(0, 32).map((value) => sanitize(value)),
    evidence: input.result.evidence.slice(0, 64).map((item) => ({
      kind: item.kind,
      label: sanitize(item.label, 500),
      locator: sanitize(item.locator, 1_000),
      digest: item.digest,
    })),
    artifacts: input.result.artifacts.slice(0, 32).map((item) => ({
      kind: item.kind,
      label: sanitize(item.label, 500),
      reference: sanitize(item.reference, 1_000),
      digest: item.digest,
    })),
    gaps: input.result.gaps.slice(0, 32).map((value) => sanitize(value)),
  };
}

export class TaskAdmissionService {
  readonly #timeoutMs: number;
  readonly #contextualTimeoutMs: number;
  readonly #settlementMarginMs: number;
  readonly #pathPolicy: PublicPathPolicy;

  constructor(
    private readonly preparation: CodingTaskPreparationPort,
    options: {
      timeoutMs?: number;
      contextualTimeoutMs?: number;
      settlementMarginMs?: number;
      pathPolicy?: PublicPathPolicy;
    } = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#contextualTimeoutMs =
      options.contextualTimeoutMs ?? this.#timeoutMs;
    this.#settlementMarginMs = options.settlementMarginMs ?? 5_000;
    this.#pathPolicy = options.pathPolicy ?? DEFAULT_PUBLIC_PATH_POLICY;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) {
      throw new Error("task preparation timeout must be a positive integer");
    }
    if (
      !Number.isSafeInteger(this.#contextualTimeoutMs) ||
      this.#contextualTimeoutMs < this.#timeoutMs
    ) {
      throw new Error(
        "contextual task preparation timeout must not be shorter than the normal timeout",
      );
    }
    if (
      !Number.isSafeInteger(this.#settlementMarginMs) ||
      this.#settlementMarginMs < 0
    ) {
      throw new Error("task preparation settlement margin must be nonnegative");
    }
  }

  async prepare(
    input: CodingTaskPreparationInput,
  ): Promise<CodingTaskPreparation> {
    const fallback = fallbackPreparation(input);
    const pending = Promise.resolve().then(
      async () => await this.preparation.prepareCodingTask(input),
    );
    pending.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        const timeoutMs = fallback.status === "clarification_required"
          ? this.#contextualTimeoutMs
          : this.#timeoutMs;
        timer = setTimeout(
          () => reject(new Error("coding task preparation timed out")),
          timeoutMs + this.#settlementMarginMs,
        );
      });
      const candidate = await Promise.race([pending, timeout]);
      const parsed = preparationSchema.safeParse(candidate);
      if (!parsed.success) return this.#sanitize(fallback);
      return this.#sanitize(parsed.data);
    } catch {
      return this.#sanitize(fallback);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #sanitize(preparation: CodingTaskPreparation): CodingTaskPreparation {
    return this.#pathPolicy.sanitizeValue(preparation);
  }
}

export function renderCodingTaskAcknowledgement(
  brief: CodingTaskBrief,
  _conversationKind: "group" | "direct",
): string {
  const steps = brief.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  return `收到，已交给后台 Coding Agent 处理。\n\n我的理解：${brief.intention}\n\n任务拆分：\n${steps}\n\n完成后我会回复你最初的这条消息。`;
}

export function renderCodingTaskForegroundPreamble(
  brief: CodingTaskBrief,
): string {
  const steps = brief.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const deliverables = brief.deliverables.length === 0
    ? ""
    : `\n\n预期交付：${brief.deliverables.join("、")}`;
  return `收到，我会在当前会话完成这个任务。\n\n我的理解：${brief.intention}\n\n初步拆解：\n${steps}${deliverables}`;
}

export function renderCodingTaskDeferredAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "收到，已交给后台 Coding Agent 处理。",
    "当前执行容量已满，任务已转入后台队列。",
  );
}

export function renderCodingTaskRecoveryAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "收到，已交给后台 Coding Agent 处理。",
    "前台执行已中断，任务已转入后台恢复。",
  );
}

function fallbackPreparation(input: CodingTaskPreparationInput): CodingTaskPreparation {
  const message = input.message;
  if (
    (input.conversationContext?.length ?? 0) > 0 &&
    dependsOnConversationContext(message)
  ) {
    return {
      status: "clarification_required",
      question: "我暂时无法可靠解析当前请求所引用的上下文，请把要执行的具体改动再发一条。",
    };
  }
  const intention = Array.from(safeText(message) || "完成请求的代码改动")
    .slice(0, 500)
    .join("");
  return {
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention,
      steps: [
        "检查当前代码状态",
        "实现请求的改动",
        "运行相关验证",
        "汇总交付结果",
      ],
      deliverables: recognizedDeliverables(message),
      source: "fallback",
    },
  };
}

function dependsOnConversationContext(message: string): boolean {
  const normalized = safeText(message).normalize("NFKC").toLocaleLowerCase();
  if (Array.from(normalized).length > 120) return false;
  const explicitReference =
    /^(?:按(?:刚才|上面|之前)|照做|就(?:这么|这样)(?:做|改)|继续(?:做|改|完成)|把(?:它|这个|那个)(?:改|做)|apply\s+(?:those|these)\s+changes|make\s+(?:those|these)\s+edits|go\s+ahead)/iu;
  const shortAssent =
    /^(?:好(?:的)?|可以|同意|行)[，,。.！!\s]*(?:(?:开始|继续|改|做)(?:吧)?)?$/iu;
  return explicitReference.test(normalized) ||
    (Array.from(normalized).length <= 20 && shortAssent.test(normalized));
}

function safeText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function recognizedDeliverables(message: string): string[] {
  const normalized = safeText(message);
  const matches = [
    { label: "Commit", index: normalized.search(/\bcommit\b|提交代码/iu) },
    {
      label: "Pull Request",
      index: normalized.search(/\bPR\b|pull[ -]?request|合并请求/iu),
    },
  ].filter((item) => item.index >= 0);
  return matches.sort((left, right) => left.index - right.index).map((item) => item.label);
}
