import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import contractSchema from "../contracts/aerie-coding-result-v1.schema.json";
import { canonicalDigest } from "../src/coding/canonical-digest.ts";

const fixtureRoot = join(
  import.meta.dir,
  "fixtures",
  "aerie",
  "coding-result-v1",
);

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtureRoot, `${name}.json`), "utf8"));
}

async function loadContract() {
  const module = await import("../src/aerie/coding-result-contract.ts").catch(
    () => null,
  );
  expect(module).not.toBeNull();
  if (module === null) throw new Error("Aerie coding result contract is unavailable");
  return module;
}

describe("Aerie coding result v1 contract", () => {
  test("accepts every canonical terminal fixture and exposes its schema digest", async () => {
    const contract = await loadContract();

    for (const name of ["completed", "with-gaps", "failed", "waiting-user"]) {
      const value = fixture(name);
      const runId = (value as { runId: string }).runId;
      expect<unknown>(contract.parseAerieCodingResult(value, {
        expectedRunId: runId,
      })).toEqual(value);
    }
    expect(contract.AERIE_CODING_RESULT_V1_DIGEST).toBe(
      canonicalDigest(contractSchema),
    );
  });

  test("rejects invalid terminal combinations, identity mismatches, and private paths", async () => {
    const { parseAerieCodingResult } = await loadContract();
    const completed = fixture("completed") as Record<string, unknown>;
    const withGaps = fixture("with-gaps") as Record<string, unknown>;

    expect(() => parseAerieCodingResult({ ...completed, status: "" }))
      .toThrow();
    expect(() => parseAerieCodingResult({ ...completed, summary: "" }))
      .toThrow("summary");
    expect(() => parseAerieCodingResult({ ...completed, details: "" }))
      .toThrow("details");
    expect(() => parseAerieCodingResult({ ...withGaps, gaps: [] }))
      .toThrow("gap");
    expect(() => parseAerieCodingResult(completed, { expectedRunId: "run-other" }))
      .toThrow("run ID");
    expect(() => parseAerieCodingResult({ ...completed, extra: true }))
      .toThrow();
    expect(() => parseAerieCodingResult({
      ...completed,
      details: "Implementation is in /Users/operator/private/project/src/main.ts",
    })).toThrow("local path");
  });
});
