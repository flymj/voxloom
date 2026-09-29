import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tokenFingerprint } from "../../src/admin/console/client/core/session-storage.ts";

async function module() {
  expect(await Bun.file(new URL("../../src/admin/console/client/core/sha256.ts", import.meta.url)).exists()).toBe(true);
  return import("../../src/admin/console/client/core/sha256.ts");
}
const reference = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("portable byte SHA-256", () => {
  const vectors = [
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["a".repeat(55), "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"],
    ["a".repeat(56), "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a"],
    ["a".repeat(63), "7d3e74a05d7db15bce4ad9ec0658ea98e3f06eeecf16b4c6fff2da457ddc2f34"],
    ["a".repeat(64), "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"],
    ["a".repeat(65), "635361c48bb9eab14198e76ea8ab7f1a41685d6ad62aa9146d301d4f17eb0ae0"],
  ] as const;
  for (const [text, hex] of vectors) test(`known vector of ${text.length} bytes`, async () => {
    const { sha256Bytes } = await module();
    expect(sha256Bytes(new TextEncoder().encode(text))).toBe(hex);
  });
  test("all byte values, non-UTF8 and subarray boundaries are hashed without mutation", async () => {
    const { sha256Bytes } = await module();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(sha256Bytes(bytes)).toBe("40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880");
    const before = bytes.slice();
    for (const size of [0, 1, 55, 56, 63, 64, 65, 254]) {
      const slice = bytes.subarray(1, 1 + size);
      expect(sha256Bytes(slice)).toBe(reference(slice));
    }
    expect(bytes).toEqual(before);
  });
  test("Unicode and multi-block bytes match native test oracle; fingerprint API is unchanged", async () => {
    const { sha256Bytes } = await module();
    for (const text of ["", "abc", "档案\u0000é\u{1f680}", ...vectors.map(([text]) => text)]) {
      const bytes = new TextEncoder().encode(text);
      expect(sha256Bytes(bytes)).toBe(reference(bytes));
      expect(tokenFingerprint(text)).toBe(text ? reference(bytes) : "");
    }
    const bytes = Uint8Array.from({ length: 131073 }, (_, i) => (i * 31) % 256);
    expect(sha256Bytes(bytes)).toBe(reference(bytes));
  });
  test("works without secure-context crypto APIs", async () => {
    const { sha256Bytes } = await module();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
      expect(sha256Bytes(new Uint8Array())).toBe(vectors[0][1]);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
      else Reflect.deleteProperty(globalThis, "crypto");
    }
  });
});
