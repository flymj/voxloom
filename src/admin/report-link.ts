import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, openSync, readFileSync, writeSync, closeSync, existsSync } from "node:fs";
import { join } from "node:path";

/** A per-install signing key so a report link grants exactly one task's answer. */
export function reportSigningKey(root: string): Buffer {
  const path = join(root, "report-key");
  if (!existsSync(path)) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try { writeSync(fd, `${randomBytes(32).toString("hex")}\n`); } finally { closeSync(fd); }
    } catch (error) {
      // A concurrent creator won; read its key below.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  chmodSync(path, 0o600);
  const key = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new Error("report signing key is invalid");
  return Buffer.from(key, "hex");
}

export function reportSignature(key: Buffer, taskId: string): string {
  return createHmac("sha256", key).update(taskId).digest("hex").slice(0, 32);
}

export function verifyReportSignature(key: Buffer, taskId: string, given: string): boolean {
  if (!/^[0-9a-f]{32}$/u.test(given)) return false;
  const expected = Buffer.from(reportSignature(key, taskId), "hex");
  const actual = Buffer.from(given, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function reportUrl(origin: string, key: Buffer, taskId: string): string {
  const base = origin.replace(/\/+$/u, "");
  return `${base}/reports/${encodeURIComponent(taskId)}?key=${reportSignature(key, taskId)}`;
}

/** Artifact links bind one user revision; the page renders the stored report directly. */
export function artifactSignature(key: Buffer, userId: string, revisionId: string): string {
  return createHmac("sha256", key).update(`${userId}/${revisionId}`).digest("hex").slice(0, 32);
}

export function verifyArtifactSignature(key: Buffer, userId: string, revisionId: string, given: string): boolean {
  if (!/^[0-9a-f]{32}$/u.test(given)) return false;
  const expected = Buffer.from(artifactSignature(key, userId, revisionId), "hex");
  const actual = Buffer.from(given, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function artifactUrl(origin: string, key: Buffer, userId: string, revisionId: string): string {
  const base = origin.replace(/\/+$/u, "");
  return `${base}/artifacts/${encodeURIComponent(userId)}/${encodeURIComponent(revisionId)}?key=${artifactSignature(key, userId, revisionId)}`;
}
