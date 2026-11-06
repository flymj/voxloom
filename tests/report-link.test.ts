import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportSignature, reportSigningKey, reportUrl, verifyReportSignature } from "../src/admin/report-link.ts";

test("a report key is stable per install and never world-readable", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-report-key-"));
  try {
    const first = reportSigningKey(root);
    const second = reportSigningKey(root);
    expect(first.equals(second)).toBe(true);
    expect(first.length).toBe(32);
    expect(statSync(join(root, "report-key")).mode & 0o777).toBe(0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("report links authorize exactly one task", () => {
  const key = Buffer.alloc(32, 7);
  const taskId = "0abcb6c0-baaa-4496-8611-6bbd49466321";
  const url = reportUrl("http://30.21.200.104:47821/", key, taskId);
  expect(url.startsWith(`http://30.21.200.104:47821/reports/${taskId}?key=`)).toBe(true);
  const given = new URL(url).searchParams.get("key")!;
  expect(verifyReportSignature(key, taskId, given)).toBe(true);
  expect(verifyReportSignature(key, "another-task", given)).toBe(false);
  expect(verifyReportSignature(key, taskId, "0".repeat(32))).toBe(false);
  expect(verifyReportSignature(key, taskId, given.slice(1))).toBe(false);
  expect(reportSignature(key, taskId)).toHaveLength(32);
});
