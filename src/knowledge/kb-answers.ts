import type { VoxLoomPaths } from "../config/paths.ts";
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
  ctx: { paths: VoxLoomPaths; credentials: CredentialStore; fetchFn?: FetchLike },
  kbIds: readonly string[],
  question: string,
  options: { timeoutMs?: number; topK?: number } = {},
): Promise<KnowloomKbAnswers> {
  const wanted = [...new Set(kbIds.map((id) => id.trim()).filter((id) => id !== ""))];
  const trimmed = question.trim().slice(0, MAX_QUESTION_CHARS);
  if (wanted.length === 0 || trimmed === "") return { answers: [], failed: [], unresolved: wanted };
  let resolved: ReturnType<typeof resolveKnowLoomScopeSources>;
  try {
    resolved = resolveKnowLoomScopeSources(ctx.paths, ctx.credentials);
  } catch {
    return { answers: [], failed: [], unresolved: wanted };
  }
  const unresolved: string[] = [];
  const targets: Array<{ ref: string; kbId: string; url: string; token: string | null }> = [];
  for (const ref of wanted) {
    const parsed = parseKbRef(ref);
    if (parsed === null) { unresolved.push(ref); continue; }
    if (parsed.sourceId === "self") {
      if (resolved.self === null || resolved.self.url === "") { unresolved.push(ref); continue; }
      targets.push({ ref, kbId: parsed.kbId, url: resolved.self.url, token: resolved.self.token });
      continue;
    }
    const source = resolved.sources.get(parsed.sourceId);
    if (source === undefined || (source.kbIds !== null && !source.kbIds.includes(parsed.kbId))) { unresolved.push(ref); continue; }
    targets.push({ ref, kbId: parsed.kbId, url: source.url, token: source.token });
  }
  const failed: string[] = [];
  const answers: KnowloomKbAnswer[] = [];
  const results = await Promise.all(targets.map(async (target) => {
    const bridge = new KnowLoomBridge({
      endpoint: target.url,
      timeoutMs: options.timeoutMs ?? ANSWER_TIMEOUT_MS,
      ...(target.token === null ? {} : { authorization: target.token }),
      ...(ctx.fetchFn === undefined ? {} : { fetchFn: ctx.fetchFn }),
    });
    try {
      const text = (await bridge.query({ kb: target.kbId, question: trimmed, mode: "answer", topK: options.topK ?? ANSWER_TOP_K })).trim();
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
