import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

for (const [code, status, hint] of [
  ["CHALLENGE_UNAVAILABLE", 409, "绑定码"],
  ["CHALLENGE_NOT_FOUND", 404, "绑定请求"],
  ["BINDING_CONFLICT", 409, "其他"],
  ["BINDING_NOT_FOUND", 404, "已不存在"],
  ["ISSUE_RATE_LIMITED", 429, "30 秒"],
  ["BINDING_OPERATION_FAILED", 500, "重新读取"],
] as const) {
  test(`binding error ${code} keeps an actionable safe message`, () => {
    const error = responseError(status, { code, message: "sensitive server data vlb_private" });
    expect(error.code).toBe(code);
    expect(error.message).toContain(hint);
    expect(error.message).not.toContain("sensitive");
    expect(error.message).not.toContain("vlb_");
  });
}
