import { expect, test } from "bun:test";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
import { readCatalog } from "../../src/admin/console/client/features/managed-knowledge/catalog-read.ts";

for (const status of [401, 403, 409, 429]) test(`catalog read does not replay ${status}`, async () => {
  let calls = 0;
  const error = new ApiError(status, "denied", "private");
  await expect(readCatalog({request: async () => { calls++; throw error; }}, "/knowledge/visible", () => {})).rejects.toBe(error);
  expect(calls).toBe(1);
});

test("a persistent transient catalog failure is bounded to two GETs", async () => {
  let calls = 0;
  const error = new ApiError(503, "managed_unavailable", "private");
  await expect(readCatalog({request: async () => { calls++; throw error; }}, "/knowledge/manage/kbs", () => {})).rejects.toBe(error);
  expect(calls).toBe(2);
});

test("a changed account cannot retry or publish its previous catalog", async () => {
  let current = true, calls = 0;
  const stale = new DOMException("stale", "AbortError");
  await expect(readCatalog({request: async () => { calls++; current = false; throw new ApiError(503, "managed_unavailable", "private"); }}, "/knowledge/manage/kbs", () => { if (!current) throw stale; })).rejects.toBe(stale);
  expect(calls).toBe(1);
});

test("a transient catalog failure waits before retry and rechecks its account scope", async () => {
  let current = true, calls = 0;
  const stale = new DOMException("stale during backoff", "AbortError");
  const reading = readCatalog({request: async () => { calls++; throw new ApiError(503, "managed_unavailable", "private"); }}, "/knowledge/visible", () => { if (!current) throw stale; });
  // Let the failed request settle. A second request must wait for the backoff.
  await Promise.resolve(); await Promise.resolve();
  expect(calls).toBe(1);
  current = false;
  await expect(reading).rejects.toBe(stale);
  expect(calls).toBe(1);
});
