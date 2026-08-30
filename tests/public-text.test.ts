import { expect, test } from "bun:test";

import { sanitizePublicText } from "../src/security/public-text.ts";

test("redacts private roots, full paths, and split-stream recompositions", () => {
  expect(sanitizePublicText("位置 /home/")).toBe("位置 [内部路径]");
  expect(sanitizePublicText("位置 /home/flymj/workspace/project/file.ts:12"))
    .toBe("位置 [内部路径]");
  expect(sanitizePublicText("/" + "Users/flymj/project")).toBe("[内部路径]");
  expect(sanitizePublicText("https://example.com/home/page")).toBe(
    "https://example.com/home/page",
  );
});
