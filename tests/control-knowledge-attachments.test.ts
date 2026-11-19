// create_knowledge_base from host-held attachments: the host-only upload_from_host source against a fake KbCreateService port.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { CONTROL_TOOLS, MCP_TOOLS, type McpPrincipal } from "../src/control/catalog.ts";
import { executeKnowledgeJobTool, type KnowledgeJobsPort } from "../src/control/knowledge-jobs.ts";
import type { JobView } from "../src/knowledge/kb-create/progress.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const principal: McpPrincipal = { userId: "acct-1", displayName: "alice" };
const ID = "11111111-2222-3333-4444-555555555555";
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;

function view(patch: Partial<JobView> = {}): JobView {
  return {
    jobId: ID, name: "库", sourceKind: "upload", state: "awaiting_upload", percent: 0, phases: [], kbId: null, kbRef: null, createdKb: false, error: null, report: null,
    agentIds: [], boundAgentIds: [], createdAt: 1, updatedAt: 2, ...patch,
  };
}

function fixture() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const dir = mkdtempSync(join(tmpdir(), "kb-attach-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const log: Array<{ op: string; args: unknown[] }> = [];
  const port: KnowledgeJobsPort = {
    hasCollector: () => true,
    create(accountId, body) {
      log.push({ op: "create", args: [accountId, body] });
      const files = (body as { source: { files: Array<{ relPath: string; size: number }> } }).source.files;
      return view({ files: files.map((file, index) => ({ fileId: `f${index}`, relPath: file.relPath, size: file.size, received: 0 })) });
    },
    get: () => view(), list: () => ({ jobs: [] }), cancel: async (accountId, jobId) => { log.push({ op: "cancel", args: [accountId, jobId] }); return view({ state: "cancelled" }); },
    retry: () => view(), preview: async () => ({ roots: [], totals: { docs: 0, skipped: 0 } }),
    uploadChunk(accountId, jobId, fileId, offset, bytes, digest) { log.push({ op: "chunk", args: [accountId, jobId, fileId, offset, bytes.length, digest, sha(bytes)] }); return { fileId, received: offset + bytes.length }; },
    startJob(accountId, jobId) { log.push({ op: "start", args: [accountId, jobId] }); return view({ state: "queued" }); },
  };
  const write = (name: string, bytes: Uint8Array) => { const path = join(dir, name); writeFileSync(path, bytes); return { relPath: name, size: bytes.length, sha256: sha(bytes), path }; };
  const run = (args: Record<string, unknown>, hostFiles?: boolean) =>
    executeKnowledgeJobTool("create_knowledge_base", args, principal, { port, accounts, ...(hostFiles === undefined ? {} : { hostFiles }) });
  return { log, write, run };
}
const args = (files: unknown[], extra: Record<string, unknown> = {}) => ({ name: "库", source: { kind: "upload_from_host", files }, idempotencyKey: "k1", ...extra });

test("upload_from_host streams 1 MiB chunks with sequential offsets and a per-chunk sha256, then starts the job", async () => {
  const f = fixture();
  const big = new Uint8Array(2 * MiB + 5).map((_, i) => i % 251);
  const empty = f.write("empty.md", new Uint8Array());
  const result = await f.run(args([f.write("big.pdf", big), empty, f.write("small.md", new TextEncoder().encode("# hi"))]), true);
  expect(result.isError).toBeFalsy();
  expect(result.payload).toMatchObject({ jobId: ID, state: "queued" });
  const chunks = f.log.filter(entry => entry.op === "chunk").map(entry => entry.args);
  expect(chunks.map(c => [c[2], c[3], c[4]])).toEqual([["f0", 0, MiB], ["f0", MiB, MiB], ["f0", 2 * MiB, 5], ["f2", 0, 4]]);
  for (const c of chunks) expect(c[5]).toBe(c[6]);
  expect(f.log[0]).toMatchObject({ op: "create", args: ["acct-1", { source: { kind: "upload", files: [{ relPath: "big.pdf", size: big.length }, { relPath: "empty.md", size: 0 }, { relPath: "small.md", size: 4 }] } }] });
  expect(f.log.at(-1)!.op).toBe("start");
});

test("an unsupported extension is refused with the list; no files is refused; nothing is created", async () => {
  const f = fixture();
  const refused = await f.run(args([f.write("a.exe", new Uint8Array([1])), f.write("b.png", new Uint8Array([1])), f.write("ok.md", new Uint8Array([1]))]), true);
  expect(refused.isError).toBe(true);
  expect(refused.payload).toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("a.exe, b.png") });
  const none = await f.run(args([]), true);
  expect(none.payload).toMatchObject({ code: "invalid_arguments", message: "no attachments in this message" });
  expect(f.log).toEqual([]);
});

test("a changed file or a wrong digest cancels the half-made job", async () => {
  const f = fixture();
  const file = f.write("a.md", new TextEncoder().encode("abc"));
  const result = await f.run(args([{ ...file, sha256: "0".repeat(64) }]), true);
  expect(result.payload).toMatchObject({ code: "invalid_arguments" });
  expect(f.log.some(entry => entry.op === "cancel")).toBe(true);
  expect(f.log.some(entry => entry.op === "start")).toBe(false);
});

test("the same request replays the stored snapshot (digest over names and sha256, not the host path)", async () => {
  const f = fixture();
  const file = f.write("a.md", new TextEncoder().encode("abc"));
  await f.run(args([file]), true);
  const before = f.log.length;
  const replay = await f.run(args([{ ...file, path: file.path }]), true);
  expect(replay.isError).toBeFalsy();
  expect(f.log.length).toBe(before);
  const other = await f.run(args([f.write("b.md", new TextEncoder().encode("abc"))]), true);
  expect(other.payload).toMatchObject({ code: "idempotency_conflict" });
});

test("an MCP-style caller cannot use upload_from_host or attachments, and the public schema never mentions upload_from_host", async () => {
  const f = fixture();
  const file = f.write("a.md", new Uint8Array([1]));
  expect((await f.run(args([{ ...file, path: "/etc/passwd" }]))).payload).toMatchObject({ code: "invalid_arguments" });
  expect((await f.run(args([file]), false)).payload).toMatchObject({ code: "invalid_arguments" });
  expect((await f.run({ name: "库", source: { kind: "attachments" }, idempotencyKey: "k" }, true)).payload).toMatchObject({ code: "invalid_arguments" });
  expect(f.log).toEqual([]);
  const spec = CONTROL_TOOLS.find(tool => tool.name === "create_knowledge_base")!;
  expect(JSON.stringify(spec)).not.toContain("upload_from_host");
  expect(JSON.stringify(MCP_TOOLS.find(tool => tool.name === "create_knowledge_base"))).not.toContain("upload_from_host");
  expect(JSON.stringify(spec)).toContain("attachments");
});
