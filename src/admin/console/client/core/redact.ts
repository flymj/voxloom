/**
 * The signing-secret alternative is case-anchored and length-bounded on purpose:
 * a loose `sec` + alnum match also hid ordinary text an operator needs —
 * "retry in 5 seconds", "second attempt failed", "see section 3", "insecure
 * channel" — while real channel secrets are `SEC` followed by a long hex run.
 */
const CREDENTIAL_SHAPE = /https?:|access.?token|secret|fingerprint|notify-robot:|\bSEC[0-9a-f]{8,}/iu;

/** Shared redaction for server-provided transport diagnostics. Channel and
 * provider error strings can embed webhook URLs, access tokens or signing
 * secrets, so anything matching a credential shape is replaced by a fixed
 * pointer instead of being rendered or logged. */
export function safeDiagnostic(value: unknown, maxLength?: number): string {
  const text = String(value ?? "");
  return CREDENTIAL_SHAPE.test(text) ? "详情已隐藏；请核对凭据与安全设置。" : text.slice(0, maxLength);
}
