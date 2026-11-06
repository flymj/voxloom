import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactSignature, artifactUrl, reportSignature, reportSigningKey, reportUrl, verifyArtifactSignature, verifyReportSignature } from "../src/admin/report-link.ts";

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

test("artifact links bind one user revision", () => {
  const key = Buffer.alloc(32, 9);
  const userId = "dcef33ff-b41e-4dac-ab5f-9e7c2fd44d2d";
  const revision = "8373918d-5819-4739-9c62-edd661706701";
  const url = artifactUrl("http://30.21.200.104:47821", key, userId, revision);
  const given = new URL(url).searchParams.get("key")!;
  expect(verifyArtifactSignature(key, userId, revision, given)).toBe(true);
  expect(verifyArtifactSignature(key, userId, "00000000-0000-4000-8000-000000000000", given)).toBe(false);
  expect(verifyArtifactSignature(key, "00000000-0000-4000-8000-000000000000", revision, given)).toBe(false);
  expect(artifactSignature(key, userId, revision)).toHaveLength(32);
});
