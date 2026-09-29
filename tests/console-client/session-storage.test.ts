import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tokenFingerprint } from "../../src/admin/console/client/core/session-storage.ts";

describe("portable token fingerprint SHA-256 UTF-8 boundaries", () => {
  for (const bytes of [55, 56, 63, 64, 65]) {
    test(`${bytes} ASCII bytes match node:crypto`, () => {
      const token = "a".repeat(bytes);
      expect(new TextEncoder().encode(token)).toHaveLength(bytes);
      expect(tokenFingerprint(token)).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    });

    test(`${bytes} UTF-8 bytes with multibyte characters match node:crypto`, () => {
      // Two-, three- and four-byte code points; at 65 bytes the final code
      // point crosses the 64-byte SHA block boundary (not a JS string index).
      const token = "é界" + "a".repeat(bytes - 9) + "\u{10400}";
      expect(token.length).toBeLessThan(bytes);
      expect(new TextEncoder().encode(token)).toHaveLength(bytes);
      expect(tokenFingerprint(token)).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    });
  }
});
