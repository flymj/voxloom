export type FailoverReason = "model_refusal" | "provider_timeout" | "provider_rate_limited" | "model_incomplete" | "model_empty_response" | "provider_request_failed";

const TERMINAL = /cancel|budget|deadline|approval|permission|authority|runtime_contract_invalid|protocol_incompatible|invalid_request|intent_request_invalid|submission_idempotency_conflict|execution_authority_mismatch/iu;
const SAFETY = /content_filter|refusal|safety|blocked|security/iu;

export function shouldFallbackAfterModelError(detail: string): boolean {
  return !TERMINAL.test(detail);
}

export function failoverReason(detail: string): FailoverReason {
  if (SAFETY.test(detail)) return "model_refusal";
  if (/timeout|timed_out/iu.test(detail)) return "provider_timeout";
  if (/rate[_-]?limit|quota|throttl/iu.test(detail)) return "provider_rate_limited";
  if (/model_incomplete/iu.test(detail)) return "model_incomplete";
  if (/model_empty_response/iu.test(detail)) return "model_empty_response";
  return "provider_request_failed";
}
