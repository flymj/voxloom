import type {
  DynamicKnowledgeKind,
  DynamicKnowledgeCandidate,
  WorkspaceStore,
} from "../workspaces/workspace-store.ts";
import { tokenize } from "./tokenizer.ts";

const AUTO_TURN_THRESHOLD = 5;

export interface DynamicProposalInput {
  sourceRuntimeRunId: string;
  question: string;
  answer: string;
  kind?: DynamicKnowledgeKind;
  sourceMessageIds?: readonly string[];
  createdAt: number;
}

export interface ExtractedDynamicProposalInput {
  sourceRuntimeRunId: string;
  kind: DynamicKnowledgeKind;
  title: string;
  content: string;
  sourceMessageIds: readonly string[];
  createdAt: number;
}

export interface DynamicControlResult {
  handled: boolean;
  message: string;
  candidate: DynamicKnowledgeCandidate | null;
}

function bounded(value: string, label: string, maximum: number): string {
  const normalized = value.normalize("NFKC").trim();
  if (normalized === "" || normalized.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function lastMatching<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): { value: T; index: number } | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]!;
    if (predicate(value)) return { value, index };
  }
  return null;
}

export class DynamicKnowledgeService {
  constructor(private readonly store: WorkspaceStore) {}

  observeCompletedTurn(input: DynamicProposalInput): DynamicKnowledgeCandidate | null {
    const completedTurns = this.store.completedAssistantCount();
    if (
      input.kind === undefined &&
      (completedTurns === 0 || completedTurns % AUTO_TURN_THRESHOLD !== 0)
    ) {
      return null;
    }
    return this.propose(input);
  }

  propose(input: DynamicProposalInput): DynamicKnowledgeCandidate {
    const question = bounded(input.question, "dynamic question", 64_000);
    const answer = bounded(input.answer, "dynamic answer", 64_000);
    const kind = input.kind ?? "solution";
    const labels: Record<DynamicKnowledgeKind, string> = {
      solution: "问题",
      decision: "决定",
      suggestion: "建议",
      issue: "问题线索",
    };
    return this.store.createDynamicCandidate({
      candidateId: crypto.randomUUID(),
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      kind,
      sourceMessageIds: input.sourceMessageIds ?? [],
      title: question.slice(0, 120),
      content: `${labels[kind]}：${question}\n\n处理结果：${answer}`,
      createdAt: input.createdAt,
    });
  }

  proposeExtracted(input: ExtractedDynamicProposalInput): DynamicKnowledgeCandidate {
    return this.store.createDynamicCandidate({
      candidateId: crypto.randomUUID(),
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      kind: input.kind,
      sourceMessageIds: input.sourceMessageIds,
      title: bounded(input.title, "dynamic title", 120),
      content: bounded(input.content, "dynamic content", 64_000),
      createdAt: input.createdAt,
    });
  }

  ingestDistilled(input: {
    sourceRuntimeRunId: string;
    title: string;
    content: string;
    createdAt: number;
  }): DynamicKnowledgeCandidate {
    const title = bounded(input.title, "dynamic title", 120);
    const content = bounded(input.content, "dynamic content", 64_000);
    const candidate = this.store.createDynamicCandidate({
      candidateId: crypto.randomUUID(),
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      title,
      content,
      createdAt: input.createdAt,
    });
    if (candidate.status !== "pending") return candidate;
    return this.store.activateDynamicCandidate({
      candidateId: candidate.candidateId,
      expectedRevision: candidate.revision,
      terms: tokenize(`${candidate.title}\n${candidate.content}`),
      activatedAt: input.createdAt,
    });
  }

  edit(
    candidateId: string,
    expectedRevision: number,
    title: string,
    content: string,
    updatedAt: number,
  ): DynamicKnowledgeCandidate {
    return this.store.updateDynamicCandidate({
      candidateId,
      expectedRevision,
      title: bounded(title, "dynamic title", 120),
      content: bounded(content, "dynamic content", 64_000),
      updatedAt,
    });
  }

  confirm(
    candidateId: string,
    expectedRevision: number,
    activatedAt: number,
  ): DynamicKnowledgeCandidate {
    const candidate = this.store.getDynamicCandidate(candidateId);
    if (candidate === null) throw new Error("dynamic candidate not found");
    return this.store.activateDynamicCandidate({
      candidateId,
      expectedRevision,
      terms: tokenize(`${candidate.title}\n${candidate.content}`),
      activatedAt,
    });
  }

  reject(
    candidateId: string,
    expectedRevision: number,
    updatedAt: number,
  ): DynamicKnowledgeCandidate {
    return this.store.rejectDynamicCandidate({
      candidateId,
      expectedRevision,
      updatedAt,
    });
  }

  handleControl(text: string, now: number): DynamicControlResult {
    const command = text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
    if (/^(请)?沉淀(一下|刚才)?$/u.test(command)) {
      const messages = this.store.listConversationMessages();
      const assistantMatch = lastMatching(
        messages,
        (message) => message.direction === "assistant" && message.messageType === "text",
      );
      const inboundMatch = lastMatching(
        messages.slice(0, assistantMatch?.index ?? 0),
        (message) => message.direction === "inbound",
      );
      const assistant = assistantMatch?.value;
      const inbound = inboundMatch?.value;
      if (inbound === undefined || assistant?.runtimeRunId == null) {
        return {
          handled: true,
          message: "我还没有找到一段完整的问答可以整理。等问题处理完后再告诉我“沉淀一下”就好。",
          candidate: null,
        };
      }
      const candidate = this.propose({
        sourceRuntimeRunId: assistant.runtimeRunId,
        question: inbound.text,
        answer: assistant.text,
        createdAt: now,
      });
      return {
        handled: true,
        message: `我把刚才的处理整理成了“${candidate.title}”。如果内容合适，请回复「确认沉淀」；暂时不需要的话，回复「先不要沉淀」即可。`,
        candidate,
      };
    }
    if (/^(确认沉淀|可以沉淀|就这样沉淀)$/u.test(command)) {
      const candidate = lastMatching(
        this.store.listDynamicCandidates(),
        (item) => item.status === "pending",
      )?.value;
      if (candidate === undefined) {
        return { handled: true, message: "目前没有待确认的知识条目。", candidate: null };
      }
      const active = this.confirm(candidate.candidateId, candidate.revision, now);
      return {
        handled: true,
        message: `好的，已经把“${active.title}”加入这个会话的知识中，后续问题会立即用到。`,
        candidate: active,
      };
    }
    if (/^(先不要沉淀|不要沉淀|取消沉淀)$/u.test(command)) {
      const candidate = lastMatching(
        this.store.listDynamicCandidates(),
        (item) => item.status === "pending",
      )?.value;
      if (candidate === undefined) {
        return { handled: true, message: "目前没有待处理的知识条目。", candidate: null };
      }
      const rejected = this.reject(candidate.candidateId, candidate.revision, now);
      return {
        handled: true,
        message: "好的，这条先不沉淀，原来的对话不会受影响。",
        candidate: rejected,
      };
    }
    return { handled: false, message: "", candidate: null };
  }
}
