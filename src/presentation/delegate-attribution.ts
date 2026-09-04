import type { CodingTaskDelegate } from "../coding/task-model.ts";

const FALLBACK_DELEGATE_NAME = "远端执行者";

// A delegate display name is an identity, not content, so it never passes
// PublicPathPolicy. It is admin-authored but still reaches a group verbatim,
// and the @ and control-character scrubbing here is the same one the runtime
// completion renderer already applies to a requester's name.
export function delegateAttributionName(delegate: CodingTaskDelegate): string {
  const normalized = delegate.displayName
    .replace(/[\u0000-\u001f\u007f@]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized === "" ? FALLBACK_DELEGATE_NAME : normalized;
}

// `answered` is required rather than defaulted: the signature claims the
// delegate executed and replied, which is false for a failed or cancelled task,
// so every call site has to state whether an answer actually arrived.
export function delegateSignature(
  delegate: CodingTaskDelegate | null,
  answered: boolean,
): string {
  return delegate === null || !answered
    ? ""
    : `\n\n由 ${delegateAttributionName(delegate)} 执行并回复。`;
}
