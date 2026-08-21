import { expect, test } from "bun:test";

import { assertCompiledProvenance } from "../scripts/compiled-provenance.ts";

const clean = {
  binaryMode: "compiled",
  voxloomSourceRevision: "vox-head",
  voxloomSourceDirty: false,
  runtimeSourceRevision: "runtime-head",
  runtimeSourceDirty: false,
};

test("accepts only the exact clean VoxLoom and Runtime source identities", () => {
  expect(() =>
    assertCompiledProvenance(clean, "vox-head", "runtime-head")
  ).not.toThrow();

  expect(() =>
    assertCompiledProvenance(
      { ...clean, voxloomSourceRevision: "stale-vox" },
      "vox-head",
      "runtime-head",
    )
  ).toThrow("VoxLoom revision");
  expect(() =>
    assertCompiledProvenance(
      { ...clean, voxloomSourceDirty: true },
      "vox-head",
      "runtime-head",
    )
  ).toThrow("dirty");
  expect(() =>
    assertCompiledProvenance(
      { ...clean, runtimeSourceRevision: "stale-runtime" },
      "vox-head",
      "runtime-head",
    )
  ).toThrow("Runtime revision");
  expect(() =>
    assertCompiledProvenance(
      { ...clean, runtimeSourceDirty: true },
      "vox-head",
      "runtime-head",
    )
  ).toThrow("dirty");
});
