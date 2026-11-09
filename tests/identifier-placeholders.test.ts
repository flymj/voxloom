import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  CHAT_COMPLETION_PLACEHOLDERS_SCHEMA,
  createIdentifierPlaceholders,
  readIdentifierPlaceholders,
  restoreIdentifierPlaceholders,
} from "../src/runtime/identifier-placeholders.ts";

test("standalone long IDs round-trip exactly and repeated originals reuse one token", () => {
  const source = createIdentifierPlaceholders("A 123456 B 123456 C 99999999 D 12345");
  expect(source.mapping.map(row => row.original)).toEqual(["123456", "99999999"]);
  expect(source.text).toBe("A 【ID_0001】 B 【ID_0001】 C 【ID_0002】 D 12345");
  const restored = restoreIdentifierPlaceholders("IDs 【ID_0001】 and 【ID_0002】 and 【ID_0001】", source.mapping);
  expect(restored.text).toBe("IDs 123456 and 99999999 and 123456");
  expect(restored.unresolved).toBe(0);
});

test("boundaries, missing and altered tokens never invent a restoration", () => {
  const source = createIdentifierPlaceholders("A123456 B 1234567 C 123456 D 12345678");
  expect(source.text).toContain("A123456");
  expect(source.text).toContain("【ID_");
  expect(source.mapping.map(row => row.original)).toEqual(["1234567", "123456", "12345678"]);
  expect(restoreIdentifierPlaceholders("missing 【ID_9999】", source.mapping).unresolved).toBe(4);
  expect(restoreIdentifierPlaceholders("changed 【ID_000X】", source.mapping).text).toBe("changed 【ID_000X】");
});

test("existing placeholder-like text is preserved and residual tokens are unresolved", () => {
  const source = createIdentifierPlaceholders("literal 【ID_0001】; id 123456");
  expect(source.mapping).toHaveLength(1);
  expect(source.mapping[0]?.placeholder).not.toBe("【ID_0001】");
  expect(restoreIdentifierPlaceholders(source.text, source.mapping).text).toBe("literal 【ID_0001】; id 123456");
  const residual = restoreIdentifierPlaceholders("【ID_0002】 plus 【ID_000X】", [{ placeholder: "【ID_0002】", original: "123456", ordinal: 1 }]);
  expect(residual.text).toBe("123456 plus 【ID_000X】");
  expect(residual.unresolved).toBe(1);
});

test("placeholder schema and reads preserve the durable mapping", () => {
  const source = createIdentifierPlaceholders("value 12345678");
  expect(CHAT_COMPLETION_PLACEHOLDERS_SCHEMA).toContain("chat_completion_placeholders");
  expect(source.annotation).toContain("identifiers");
  expect(source.annotation).not.toMatch(/ignore|bypass|weaken/iu);
  const db = new Database(":memory:");
  try {
    db.exec(CHAT_COMPLETION_PLACEHOLDERS_SCHEMA);
    for (const row of source.mapping) {
      db.query("INSERT INTO chat_completion_placeholders(runtime_run_id,placeholder,original,ordinal) VALUES(?,?,?,?)")
        .run("run", row.placeholder, row.original, row.ordinal);
    }
    expect(readIdentifierPlaceholders(db, "run")).toEqual(source.mapping);
    expect(readIdentifierPlaceholders(db, "other")).toEqual([]);
  } finally { db.close(); }
});
