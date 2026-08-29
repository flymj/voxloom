import { expect, test } from "bun:test";

import {
  embeddedBinaryPaths,
  isMachOBinary,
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

test("recognizes Mach-O outputs without mistaking Linux ELF binaries", () => {
  expect(isMachOBinary(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true);
  expect(isMachOBinary(Buffer.from([0xca, 0xfe, 0xba, 0xbe]))).toBe(true);
  expect(isMachOBinary(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))).toBe(false);
  expect(isMachOBinary(Buffer.from([0x00, 0x01]))).toBe(false);
});
