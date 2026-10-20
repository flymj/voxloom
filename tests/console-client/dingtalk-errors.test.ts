import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

for (const [code, status, hint] of [
  ["BINDING_CONFLICT", 409, "其他"],
  ["BINDING_NOT_FOUND", 404, "已不存在"],
  ["BINDING_OPERATION_FAILED", 500, "重新读取"],
  ["last_identity", 409, "最后一个钉钉身份"],
] as const) {
  test(`binding error ${code} keeps an actionable safe message`, () => {
    const error = responseError(status, { code, message: "sensitive server data" });
    expect(error.code).toBe(code);
    expect(error.message).toContain(hint);
    expect(error.message).not.toContain("sensitive");
  });
}
