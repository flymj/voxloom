import { expect, test } from "bun:test";
import { failoverReason, shouldFallbackAfterModelError } from "../src/runtime/safety-fallback.ts";

for (const detail of ["model_refusal refusal", "content_filter blocked", "security safety refusal", "safety blocked"]) {
  test(`${detail} permits one backup`, () => {
    expect(shouldFallbackAfterModelError(detail)).toBe(true);
    expect(failoverReason(detail)).toBe("model_refusal");
  });
}

for (const detail of ["cancelled", "budget exceeded", "deadline", "approval required", "permission_denied", "execution_authority_mismatch", "runtime_contract_invalid", "submission_idempotency_conflict"]) {
  test(`${detail} stays terminal`, () => expect(shouldFallbackAfterModelError(detail)).toBe(false));
}

test("terminal exclusions take precedence over safety keywords", () => {
  expect(shouldFallbackAfterModelError("permission_denied content_filter")).toBe(false);
  expect(shouldFallbackAfterModelError("execution_authority_mismatch security")).toBe(false);
});

test("ordinary provider and incomplete errors keep their existing reasons", () => {
  expect(failoverReason("provider_timeout")).toBe("provider_timeout");
  expect(failoverReason("rate_limit quota")).toBe("provider_rate_limited");
  expect(failoverReason("model_incomplete")).toBe("model_incomplete");
  expect(failoverReason("model_empty_response")).toBe("model_empty_response");
  expect(failoverReason("provider_request_failed")).toBe("provider_request_failed");
});
