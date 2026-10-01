import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

const ref = { name: "research", digest: "a".repeat(64) };
function body(overrides: Record<string, unknown> = {}) {
  return { code: "overwrite_required", message: "SYNTHETIC_PRIVATE_SERVER_TEXT", draftPreserved: true,
    selectionChanged: false, installedUnselected: [ref], currentRevision: 7, secret: "must-not-cross", ...overrides };
}

test("Skill errors retain actionable codes and bounded mutation details without server text", () => {
  const error = responseError(409, body());
  expect(error.code).toBe("overwrite_required");
  expect((error as Error & { details?: unknown }).details).toEqual({ draftPreserved: true, selectionChanged: false,
    installedUnselected: [ref], currentRevision: 7 });
  expect(error.message).not.toContain("SYNTHETIC_PRIVATE_SERVER_TEXT");
  expect(JSON.stringify(error)).not.toContain("must-not-cross");
  expect(error.message).toContain("覆盖");
});

test("Skill error detail validation does not widen authentication or echo malformed data", () => {
  for (const invalid of [
    body({ installedUnselected: [{ name: "../private", digest: "a".repeat(64) }] }),
    body({ installedUnselected: [{ ...ref, digest: "not-a-digest" }] }),
    body({ installedUnselected: Array.from({ length: 65 }, () => ref) }),
    body({ currentRevision: Number.POSITIVE_INFINITY }),
    body({ selectionChanged: true }),
    body({ code: "arbitrary-server-code" }),
  ]) {
    const error = responseError(409, invalid);
    expect(error.code).toBe("request_failed");
    expect((error as Error & { details?: unknown }).details).toBeUndefined();
    expect(error.message).not.toContain("SYNTHETIC_PRIVATE_SERVER_TEXT");
  }
  expect(responseError(401, body()).code).toBe("unauthorized");
  expect(responseError(409, { code: "revision_conflict", message: "private" }).code).toBe("revision_conflict");
});
