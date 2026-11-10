import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { SharedKnowledgeProvision } from "../config/provisions.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { resolveKnowLoomScopeSources } from "./endpoint.ts";
import { parseKbRef } from "./kb-ref.ts";
import { KnowLoomBridge, type FetchLike } from "./knowloom-bridge.ts";

/** One synthesised KnowLoom answer for one bound knowledge base (QA lane, spec §5). */
export interface KnowloomKbAnswer {
  /** The Agent binding exactly as given: `kbId`, `p:<knowledgeId>/<kbId>` or `u:<sourceId>/<kbId>`. */
  ref: string;
  text: string;
}

export interface KnowloomKbAnswers {
  answers: KnowloomKbAnswer[];
  /** Bases whose source answered with an error or an empty body. */
  failed: string[];
  /** Bases that no configured source could serve (unknown ref, source missing, outside the source's kb ceiling). */
  unresolved: string[];
}

export type KnowloomKbAnswerPort = (kbIds: readonly string[], question: string) => Promise<KnowloomKbAnswers>;

export interface RecentTurn { direction: "inbound" | "assistant"; text: string }

const CONTEXT_TURN_CHARS = 500;

/**
 * QA lane (S5): a follow-up such as 「那他的备岗是谁」 cannot be retrieved on its own. The host's KnowLoom question
 * carries the last turns of the conversation (labelled, bounded) before the current question, so the answer mode can
 * resolve the reference. Without turns the message is the question.
 */
export function retrievalQuestionWithContext(message: string, turns: readonly RecentTurn[] | undefined): string {
  const current = message.trim();
  const context = (turns ?? [])
    .map((turn) => ({ ...turn, text: turn.text.replace(/\s+/gu, " ").trim().slice(0, CONTEXT_TURN_CHARS) }))
    .filter((turn) => turn.text !== "");
  if (context.length === 0) return current;
  return [
    "对话上下文（仅用于理解当前问题里的指代，不是要回答的问题）：",
    ...context.map((turn) => `${turn.direction === "inbound" ? "用户" : "回答"}：${turn.text}`),
    `当前问题：${current}`,
  ].join("\n");
}

const ANSWER_TIMEOUT_MS = 20_000;
const ANSWER_TOP_K = 6;
const MAX_QUESTION_CHARS = 32_768;

/**
 * Ask every bound knowledge base in KnowLoom's `answer` mode, in parallel, through the source that owns it
 * (`self`, a provisioned `p:` source or a user `u:` source). This is the host's own retrieval for the QA lane:
 * the Run gets synthesised facts instead of tools, so nothing here is a model-facing authority. Failures are
 * per base and never throw.
 */
export async function answerFromBoundKnowloomKbs(
  ctx: { paths: VoxLoomPaths; credentials: CredentialStore; fetchFn?: FetchLike; entitlements?: () => readonly SharedKnowledgeProvision[] },
  kbIds: readonly string[],
  question: string,
  scope: { installationId?: string } = {},
  options: { timeoutMs?: number; topK?: number } = {},
): Promise<KnowloomKbAnswers> {
  const wanted = [...new Set(kbIds.map((id) => id.trim()).filter((id) => id !== ""))];
  const trimmed = question.trim().slice(0, MAX_QUESTION_CHARS);
  if (wanted.length === 0 || trimmed === "") return { answers: [], failed: [], unresolved: wanted };
  const resolveSources = () => resolveKnowLoomScopeSources(ctx.paths, ctx.credentials, {
    ...(scope.installationId === undefined ? {} : { installationId: scope.installationId }),
    ...(ctx.entitlements === undefined ? {} : { entitlements: ctx.entitlements }),
  });
  let resolved: ReturnType<typeof resolveKnowLoomScopeSources>;
  try {
    resolved = resolveSources();
  } catch {
    return { answers: [], failed: [], unresolved: wanted };
  }
  const unresolved: string[] = [];
  const targets: Array<{ ref: string; sourceId: string; kbId: string; url: string; token: string | null; version?: string }> = [];
  for (const ref of wanted) {
    const parsed = parseKbRef(ref);
    if (parsed === null) { unresolved.push(ref); continue; }
    if (parsed.sourceId === "self") {
      if (resolved.self === null || resolved.self.url === "") { unresolved.push(ref); continue; }
      targets.push({ ref, sourceId: "self", kbId: parsed.kbId, url: resolved.self.url, token: resolved.self.token });
      continue;
    }
    const source = resolved.sources.get(parsed.sourceId);
    if (source === undefined || (source.kbIds !== null && !source.kbIds.includes(parsed.kbId))) { unresolved.push(ref); continue; }
    targets.push({ ref, sourceId: parsed.sourceId, kbId: parsed.kbId, url: source.url, token: source.token, ...(source.version === undefined ? {} : { version: source.version }) });
  }
  const failed: string[] = [];
  const answers: KnowloomKbAnswer[] = [];
  const results = await Promise.all(targets.map(async (target) => {
    const assertCurrentProvision = () => {
      if (!target.sourceId.startsWith("p:")) return;
      const current = resolveSources().sources.get(target.sourceId);
      if (current === undefined || current.url !== target.url || current.token !== target.token || current.version !== target.version
        || current.kbIds === null || !current.kbIds.includes(target.kbId)) throw new Error("knowledge entitlement changed");
    };
    const defaultFetch: FetchLike = async (url, init) => isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init);
    const baseFetch = ctx.fetchFn ?? defaultFetch;
    const fencedFetch: FetchLike = async (url, init) => {
      assertCurrentProvision();
      return baseFetch(url, init);
    };
    const fetchFn = target.sourceId.startsWith("p:") ? fencedFetch : ctx.fetchFn;
    const bridge = new KnowLoomBridge({
      endpoint: target.url,
      timeoutMs: options.timeoutMs ?? ANSWER_TIMEOUT_MS,
      ...(target.token === null ? {} : { authorization: target.token }),
      ...(fetchFn === undefined ? {} : { fetchFn }),
    });
    try {
      const text = (await bridge.query({ kb: target.kbId, question: trimmed, mode: "answer", topK: options.topK ?? ANSWER_TOP_K })).trim();
      assertCurrentProvision();
      return text === "" ? { ref: target.ref, text: null } : { ref: target.ref, text };
    } catch {
      return { ref: target.ref, text: null };
    }
  }));
  for (const result of results) {
    if (result.text === null) failed.push(result.ref);
    else answers.push({ ref: result.ref, text: result.text });
  }
  return { answers, failed, unresolved };
}
