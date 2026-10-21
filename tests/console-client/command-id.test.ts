import { expect, spyOn, test } from "bun:test";
import { newCommandId } from "../../src/admin/console/client/core/command-id.ts";
import { personalScheduleCreateSchema } from "../../src/accounts/personal-tools/http-contract.ts";

for (const mode of ["random-values", "no-methods", "no-crypto"] as const) test(`HTTP fallback command IDs meet the schedule create contract: ${mode}`, () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  let reads = 0;
  const source = { getRandomValues(bytes: Uint8Array) { expect(this).toBe(source); return bytes.fill(++reads); } };
  const now = spyOn(Date, "now").mockReturnValue(123456789), random = spyOn(Math, "random").mockReturnValue(0.5);
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: mode === "random-values" ? source : mode === "no-methods" ? {} : undefined });
  try {
    const ids = Array.from({ length: 4 }, () => newCommandId());
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(personalScheduleCreateSchema.safeParse({ agent: {ownerAccountId:"11111111-1111-4111-8111-111111111111",agentId:"Jennifer",revision:1}, message:"test draft", schedule:{kind:"interval",everySeconds:900,timezone:"Asia/Shanghai"}, idempotencyKey:id }).success).toBe(true);
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor); else Reflect.deleteProperty(globalThis, "crypto");
    now.mockRestore(); random.mockRestore();
  }
});
