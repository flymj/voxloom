import { expect, test } from "bun:test";

import {
  embeddedBinaryPaths,
  neutralizeBinaryPaths,
} from "../scripts/binary-paths.ts";

test("neutralizes every private build path without changing binary length", () => {
  const privateRoot = "/private/build/voxloom";
  const runtimeRoot = "/private/build/runtime";
  const original = Buffer.from(
    `prefix:${privateRoot}/node_modules/sdk:${runtimeRoot}/agent-core:${privateRoot}:suffix`,
    "utf8",
  );

  const result = neutralizeBinaryPaths(original, [privateRoot, runtimeRoot, privateRoot]);

  expect(result.binary.byteLength).toBe(original.byteLength);
  expect(result.replacements).toBe(3);
  expect(embeddedBinaryPaths(result.binary, [privateRoot, runtimeRoot])).toEqual([]);
  expect(result.binary.includes(Buffer.from("VOXLOOM_BUILD_PATH", "utf8"))).toBe(true);
});

test("ignores empty paths and leaves unrelated bytes unchanged", () => {
  const original = Buffer.from("safe payload", "utf8");
  const result = neutralizeBinaryPaths(original, ["", "   "]);

  expect(result.replacements).toBe(0);
  expect(result.binary).toEqual(original);
});
