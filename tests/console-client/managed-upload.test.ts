import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createConsoleApi, type ApiOptions } from "../../src/admin/console/client/core/api.ts";
import { createScope } from "../../src/admin/console/client/core/scope.ts";
import type { UploadView, VerifiedUploadView } from "../../src/admin/console/client/features/managed-knowledge/upload.ts";

const stageId = "11111111-1111-4111-8111-111111111111";
const commandId = "22222222-2222-4222-8222-222222222222";
const uploadId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
const base = `/knowledge/manage/uploads/${stageId}`;
const chunkSize = 65536, maxSize = 16 * 1024 * 1024;
const secret = "private-token-host-path-original-content";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const binary = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + 255) % 256);
async function module() {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/managed-knowledge/upload.ts", import.meta.url)).exists()).toBe(true);
  return import("../../src/admin/console/client/features/managed-knowledge/upload.ts");
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function failure(promise: Promise<unknown>, code: string, requiresInspection?: boolean) {
  const error = await promise.then(() => null, (error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ name: "ManagedUploadError", code });
  if (requiresInspection !== undefined) expect(error).toMatchObject({ requiresInspection });
  expect(String(error) + JSON.stringify(error)).not.toContain(secret);
  expect(error).not.toHaveProperty("cause");
}
function harness(bytes: Uint8Array = binary(chunkSize + 3)) {
  const calls: { path: string; options: ApiOptions }[] = [];
  const progress: number[] = [];
  const scope = createScope();
  const guard = scope.capture().assertCurrent;
  const file = { name: "原稿-é.bin", size: bytes.length, async arrayBuffer() { return bytes.slice().buffer; } };
  const initial: UploadView = { upload_id: uploadId, command_id: commandId, filename: file.name, size_bytes: bytes.length, sha256: digest(bytes), offset: 0 };
  let remote: UploadView | null = null;
  let reads = 0;
  const handle = async (path: string, options: ApiOptions = {}): Promise<unknown> => {
    if (options.method === "GET") {
      expect(path).toBe(base); expect(options.body).toBeUndefined();
      return { stage_id: stageId, kb_id: "kb_" + "a".repeat(32), state: "open", uploads: remote ? [{ ...remote }] : [], entries: [], omissions_digest: null, import_recovery: null, import_receipt: null };
    }
    if (options.method === "POST") {
      expect(path).toBe(`${base}/begin`);
      expect(options.body).toEqual({ command_id: commandId, filename: file.name, size_bytes: bytes.length, sha256: digest(bytes) });
      remote ??= { ...initial };
    } else {
      expect(options.method).toBe("PUT"); expect(path).toBe(`${base}/chunks/${uploadId}`);
      const body = options.body as { offset: number; content_base64: string; sha256: string };
      expect(Object.keys(body).sort()).toEqual(["content_base64", "offset", "sha256"]);
      expect(body.offset).toBe(remote!.offset);
      const chunk = Buffer.from(body.content_base64, "base64");
      expect(chunk.length).toBeGreaterThan(0); expect(chunk.length).toBeLessThanOrEqual(chunkSize);
      expect<Uint8Array>(new Uint8Array(chunk)).toEqual(bytes.subarray(body.offset, body.offset + chunk.length));
      expect(body.sha256).toBe(digest(chunk));
      remote = { ...remote!, offset: body.offset + chunk.length };
    }
    return { ...remote! };
  };
  let transport = handle;
  const request = (path: string, options: ApiOptions = {}) => { calls.push({ path, options }); return transport(path, options); };
  const input = { request, guard, stageId, commandId, file: { ...file, async arrayBuffer() { reads++; return file.arrayBuffer(); } }, onProgress: (p: { offset: number }) => { progress.push(p.offset); } };
  return { bytes, initial, calls, progress, input, handle, scope, get reads() { return reads; }, get remote() { return remote; }, set remote(value) { remote = value; }, transport(fn: typeof transport) { transport = fn; } };
}

describe("managed upload original bytes and wire contract", () => {
  for (const size of [0, 1, 2, 3, 255, chunkSize - 1, chunkSize, chunkSize + 1, 2 * chunkSize + 3, maxSize]) test(`uploads ${size} bytes using bounded exact DTOs`, async () => {
    const { uploadManagedFile, MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES } = await module();
    expect(MAX_UPLOAD_BYTES).toBe(maxSize); expect(UPLOAD_CHUNK_BYTES).toBe(chunkSize);
    const h = harness(binary(size));
    const result = await uploadManagedFile(h.input);
    expect(result).toEqual({ ...h.initial, offset: size }); expect(Object.isFrozen(result)).toBe(true);
    expect(h.reads).toBe(1);
    expect(h.calls.length).toBe(1 + Math.ceil(size / chunkSize));
    expect(h.progress).toEqual([0, ...Array.from({ length: Math.ceil(size / chunkSize) }, (_, i) => Math.min((i + 1) * chunkSize, size))]);
    expect(h.bytes).toEqual(binary(size));
  });
  test("Unicode text content remains original UTF-8 bytes", async () => {
    const { uploadManagedFile } = await module();
    const h = harness(new TextEncoder().encode("档案 é\u0000\u{1f680}"));
    await uploadManagedFile(h.input);
    expect(h.remote!.sha256).toBe(digest(h.bytes));
  });
  test("plain HTTP request core works with crypto and browser globals absent", async () => {
    const { uploadManagedFile } = await module();
    const h = harness();
    const paths: string[] = [];
    const api = createConsoleApi({
      capture: () => ({ assertCurrent: h.input.guard, principal: { kind: "account", userId: otherId } }),
      onRejected: () => { throw new Error("unexpected rejection"); },
      fetch: async (path, init) => {
        paths.push(path);
        expect(new URL(path, "http://localhost:4321").origin).toBe("http://localhost:4321");
        expect(init.credentials).toBe("same-origin");
        expect(new Headers(init.headers).get("x-voxloom-account-id")).toBe(otherId);
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        return Response.json(await h.handle(path.replace("/api/admin/v1", ""), { method: init.method as NonNullable<ApiOptions["method"]>, body: JSON.parse(String(init.body)) }));
      },
    });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
      expect(Reflect.get(globalThis, "document")).toBeUndefined();
      expect((await uploadManagedFile({ ...h.input, request: api.request })).offset).toBe(h.bytes.length);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor); else Reflect.deleteProperty(globalThis, "crypto");
    }
    expect(paths).toEqual([`${"/api/admin/v1"}${base}/begin`, ...Array(2).fill(`/api/admin/v1${base}/chunks/${uploadId}`)]);
  });
});

describe("input validation before writes", () => {
  for (const name of ["", " ", ".", "..", "../a", "a/b", "a\\b", "a\u0000b", "a\nb", "a\rb", "a\u007fb", "a\u0085b", "a".repeat(256), "档".repeat(86)]) test(`rejects unsafe name ${JSON.stringify(name)}`, async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, file: { ...h.input.file, name } }), "invalid_input", false);
    expect(h.reads).toBe(0); expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
  });
  for (const size of [-1, 0.5, NaN, Infinity, maxSize + 1]) test(`rejects invalid declared size ${size}`, async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, file: { ...h.input.file, size } }), "invalid_input", false);
    expect(h.reads).toBe(0); expect(h.calls).toEqual([]);
  });
  for (const field of ["stageId", "commandId"] as const) for (const value of ["", "../escape", "https://evil.invalid", `${stageId}?x=1`, stageId.toUpperCase().replace("1", "A")]) test(`rejects noncanonical ${field}: ${value}`, async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, [field]: value }), "invalid_input");
    await failure(inspectManagedUpload({ ...h.input, [field]: value }), "invalid_input");
    expect(h.reads).toBe(0); expect(h.calls).toEqual([]);
  });
  test("actual length must match declaration including zero", async () => {
    const { uploadManagedFile } = await module();
    for (const size of [0, 1, 3]) {
      const h = harness(binary(2));
      await failure(uploadManagedFile({ ...h.input, file: { ...h.input.file, size } }), "invalid_input", false);
      expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
    }
  });
  test("file read exception is sanitized", async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, file: { ...h.input.file, arrayBuffer: async () => { throw new Error(secret); } } }), "file_read_failed", false);
    expect(h.calls).toEqual([]);
  });
});

describe("unknown outcomes require explicit inspection, never retry", () => {
  for (const phase of ["POST", "PUT"]) test(`lost ${phase} acknowledgement followed by inspect and resume`, async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    let lose = true;
    h.transport(async (path, options = {}) => {
      const result = await h.handle(path, options);
      if (options.method === phase && lose) { lose = false; throw new Error(secret); }
      return result;
    });
    await failure(uploadManagedFile(h.input), "request_failed", true);
    expect(h.calls.length).toBe(phase === "POST" ? 1 : 2);
    expect(h.progress).toEqual(phase === "POST" ? [] : [0]);
    const resume = await inspectManagedUpload(h.input);
    expect(resume as UploadView | null).toEqual(h.remote); expect(Object.isFrozen(resume)).toBe(true);
    h.calls.length = 0;
    const result = await uploadManagedFile({ ...h.input, resume: resume! });
    expect(result.offset).toBe(h.bytes.length);
    expect(h.calls.every(c => c.options.method === "PUT")).toBe(true);
    expect((h.calls[0]!.options.body as { offset: number }).offset).toBe(phase === "POST" ? 0 : chunkSize);
  });
  test("same persistent UUID is idempotent; nonzero begin is not implicitly resumed", async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    await uploadManagedFile(h.input); h.calls.length = 0; h.progress.length = 0;
    await failure(uploadManagedFile(h.input), "resume_required", true);
    expect(h.calls).toHaveLength(1); expect(h.progress).toEqual([]);
    const resume = await inspectManagedUpload(h.input); h.calls.length = 0;
    expect((await uploadManagedFile({ ...h.input, resume: resume! })).upload_id).toBe(uploadId);
    expect(h.calls).toEqual([]); expect(h.progress).toEqual([h.bytes.length]);
  });
  test("missing command is null, never an arbitrary other upload", async () => {
    const { inspectManagedUpload } = await module(); const h = harness();
    h.remote = { ...h.initial, command_id: otherId };
    expect(await inspectManagedUpload(h.input)).toBeNull();
    expect(h.calls.map(c => c.options.method)).toEqual(["GET"]);
  });
  test("a remote non-boundary offset resumes only the remaining original bytes", async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    h.remote = { ...h.initial, offset: 17 };
    const resume = await inspectManagedUpload(h.input);
    expect((await uploadManagedFile({ ...h.input, resume: resume! })).offset).toBe(h.bytes.length);
    expect(h.progress).toEqual([17, h.bytes.length]);
  });
  test("unverified, cloned, foreign-stage and consumed resume receipts cannot authorize PUT", async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    h.remote = { ...h.initial };
    await failure(uploadManagedFile({ ...h.input, resume: h.initial as VerifiedUploadView }), "invalid_resume");
    const resume = (await inspectManagedUpload(h.input))!; h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, resume: { ...resume } }), "invalid_resume");
    await failure(uploadManagedFile({ ...h.input, stageId: otherId, resume }), "invalid_resume");
    expect(h.calls).toEqual([]);
    await uploadManagedFile({ ...h.input, resume }); h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, resume }), "invalid_resume");
    expect(h.calls).toEqual([]);
  });
  for (const patch of [{ sha256: "0".repeat(64) }, { size_bytes: 1 }, { filename: "other.bin" }, { command_id: otherId }]) test(`resume must match original command and file ${Object.keys(patch)}`, async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    h.remote = { ...h.initial, ...patch };
    const resume = await inspectManagedUpload({ ...h.input, commandId: patch.command_id ?? commandId }); h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, resume: resume! }), "invalid_resume");
    expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
  });
});

describe("strict remote acknowledgements", () => {
  const badFields = [
    { upload_id: otherId }, { command_id: otherId }, { filename: "wrong.bin" }, { size_bytes: 2 },
    { sha256: "0".repeat(64) }, { offset: 0 }, { offset: chunkSize - 1 }, { offset: chunkSize + 1 },
    { offset: -1 }, { offset: 1.5 }, { offset: "65536" }, { offset: maxSize + 1 }, { token: secret },
  ];
  for (const patch of badFields) test(`PUT rejects conflicting ${JSON.stringify(patch)}`, async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    h.transport(async (path, options = {}) => {
      const response = await h.handle(path, options);
      return options.method === "PUT" ? { ...response as object, ...patch } : response;
    });
    await failure(uploadManagedFile(h.input), "invalid_response", true);
    expect(h.calls).toHaveLength(2); expect(h.progress).toEqual([0]);
  });
  for (const payload of [null, [], {}, { ...harness().initial, upload_id: "../foreign" }, { ...harness().initial, sha256: "f".repeat(64) }]) test(`invalid begin DTO cannot drive chunks ${JSON.stringify(payload)}`, async () => {
    const { uploadManagedFile } = await module(); const h = harness(); h.transport(async () => payload);
    await failure(uploadManagedFile(h.input), "invalid_response", true);
    expect(h.calls).toHaveLength(1); expect(h.progress).toEqual([]);
  });
  const badStages = [
    { stage_id: otherId }, { kb_id: "foreign" }, { state: "unknown" }, { uploads: null }, { entries: null },
    { omissions_digest: secret }, { token: secret }, { uploads: [{ ...harness().initial, offset: -1 }] },
    { uploads: [{ ...harness().initial, offset: chunkSize + 4 }] }, { uploads: [{ ...harness().initial, offset: 0.5 }] },
    { uploads: [harness().initial, harness().initial] },
    { uploads: [harness().initial, { ...harness().initial, command_id: otherId }] },
  ];
  for (const patch of badStages) test(`inspection validates stage envelope ${JSON.stringify(patch)}`, async () => {
    const { inspectManagedUpload } = await module(); const h = harness();
    h.transport(async (path, options = {}) => ({ ...await h.handle(path, options) as object, ...patch }));
    await failure(inspectManagedUpload(h.input), "invalid_response", false);
    expect(h.calls).toHaveLength(1);
  });
  for (const state of ["sealed", "importing", "imported", "failed", "aborted"]) test(`cannot resume closed stage ${state}`, async () => {
    const { inspectManagedUpload } = await module(); const h = harness();
    h.transport(async (path, options = {}) => ({ ...await h.handle(path, options) as object, state }));
    await failure(inspectManagedUpload(h.input), "stage_not_open", false);
  });
});

describe("extended StageView import metadata", () => {
  const recovery = { command_id: commandId, expected_revision: 7 };
  const document = { entry_id: otherId, upload_id: otherId, archive_path: null, filename: "imported.bin", document_id: otherId, version_id: otherId, source_id: otherId };
  const importReceipt = { stage_id: stageId, kb_id: "kb_" + "a".repeat(32), command_id: commandId, commit_command_id: otherId, revision: 8, eligibility_generation: 2, documents: [document], omissions_digest: null };
  function metadata(h: ReturnType<typeof harness>, patch: Record<string, unknown>) {
    h.transport(async (path, options = {}) => {
      const result = await h.handle(path, options);
      return options.method === "GET" ? { ...result as object, ...patch } : result;
    });
  }
  test("accepts fixed null fields on an open stage and resumes only its upload", async () => {
    const { inspectManagedUpload, uploadManagedFile } = await module(); const h = harness();
    h.remote = { ...h.initial, offset: chunkSize };
    const resume = (await inspectManagedUpload(h.input))!;
    expect(resume as UploadView).toEqual(h.remote!);
    expect((await uploadManagedFile({ ...h.input, resume })).offset).toBe(h.bytes.length);
    expect(h.calls.map(c => c.options.method)).toEqual(["GET", "PUT"]);
  });
  test("known import metadata never supplies or replaces an upload identity", async () => {
    const { inspectManagedUpload, uploadManagedFile } = await module(); const h = harness();
    metadata(h, { import_recovery: recovery, import_receipt: importReceipt });
    expect(await inspectManagedUpload(h.input)).toBeNull();
    h.remote = { ...h.initial, command_id: otherId };
    expect(await inspectManagedUpload(h.input)).toBeNull();
    h.remote = { ...h.initial, offset: chunkSize };
    const resume = (await inspectManagedUpload(h.input))!;
    expect(resume as UploadView).toEqual(h.remote!);
    expect(resume).not.toHaveProperty("import_recovery"); expect(resume).not.toHaveProperty("import_receipt");
    h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, resume: importReceipt as unknown as VerifiedUploadView }), "invalid_resume", false);
    expect((await uploadManagedFile({ ...h.input, resume })).upload_id).toBe(uploadId);
    expect(h.calls.map(c => c.path)).toEqual([`${base}/chunks/${uploadId}`]);
  });
  test("extended-stage resume receipts retain the captured account scope", async () => {
    const { inspectManagedUpload, uploadManagedFile } = await module(); const h = harness(); h.remote = { ...h.initial };
    metadata(h, { import_recovery: recovery, import_receipt: importReceipt });
    const resume = (await inspectManagedUpload(h.input))!;
    h.scope.invalidate(); h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, guard: () => {}, resume }), "stale_scope", false);
    expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
  });
  for (const state of ["sealed", "importing", "imported", "failed", "aborted"]) test(`populated import fields cannot reopen ${state}`, async () => {
    const { inspectManagedUpload } = await module(); const h = harness(); h.remote = { ...h.initial };
    metadata(h, { state, import_recovery: recovery, import_receipt: importReceipt });
    await failure(inspectManagedUpload(h.input), "stage_not_open", false);
    expect(h.calls.map(c => c.options.method)).toEqual(["GET"]); expect(h.progress).toEqual([]);
  });
  for (const field of ["import_recovery", "import_receipt"]) test(`full StageView requires ${field}`, async () => {
    const { inspectManagedUpload } = await module(); const h = harness();
    h.transport(async (path, options = {}) => {
      const stage = await h.handle(path, options) as Record<string, unknown>; delete stage[field]; return stage;
    });
    await failure(inspectManagedUpload(h.input), "invalid_response", false);
  });
  const invalid = [
    { import_recovery: [] }, { import_recovery: {} }, { import_recovery: { ...recovery, command_id: secret } },
    { import_recovery: { ...recovery, expected_revision: -1 } }, { import_recovery: { ...recovery, expected_revision: 0.5 } },
    { import_recovery: { ...recovery, upload_id: uploadId } },
    { import_receipt: [] }, { import_receipt: {} }, { import_receipt: { ...importReceipt, stage_id: otherId } },
    { import_receipt: { ...importReceipt, kb_id: "kb_" + "b".repeat(32) } },
    { import_receipt: { ...importReceipt, command_id: secret } }, { import_receipt: { ...importReceipt, commit_command_id: secret } },
    { import_receipt: { ...importReceipt, revision: -1 } }, { import_receipt: { ...importReceipt, eligibility_generation: "2" } },
    { import_receipt: { ...importReceipt, omissions_digest: secret } }, { import_receipt: { ...importReceipt, token: secret } },
    { import_receipt: { ...importReceipt, documents: null } }, { import_receipt: { ...importReceipt, documents: [{ ...document, upload_id: secret }] } },
    { import_receipt: { ...importReceipt, documents: [{ ...document, archive_path: 1 }] } },
    { import_receipt: { ...importReceipt, documents: [{ ...document, token: secret }] } },
    { arbitrary_extension: secret },
  ];
  for (const [index, patch] of invalid.entries()) test(`rejects malformed or unknown import metadata ${index}`, async () => {
    const { inspectManagedUpload } = await module(); const h = harness(); h.remote = { ...h.initial };
    metadata(h, patch);
    await failure(inspectManagedUpload(h.input), "invalid_response", false);
    expect(h.calls.map(c => c.options.method)).toEqual(["GET"]);
  });
});

describe("lifetime fences at every asynchronous boundary", () => {
  for (const reject of [false, true]) test(`stale file read ${reject ? "rejects" : "resolves"} without write/progress`, async () => {
    const { uploadManagedFile } = await module(); const h = harness(); const read = deferred<ArrayBuffer>();
    const pending = uploadManagedFile({ ...h.input, file: { ...h.input.file, arrayBuffer: () => read.promise } });
    h.scope.invalidate(); if (reject) read.reject(new Error(secret)); else read.resolve(h.bytes.slice().buffer);
    await failure(pending, "stale_scope", false); expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
  });
  for (const method of ["POST", "PUT", "GET"]) for (const reject of [false, true]) test(`stale ${method} ${reject ? "failure" : "response"} cannot advance`, async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness();
    h.transport(async (path, options = {}) => {
      const result = await h.handle(path, options);
      if (options.method === method) { h.scope.invalidate(); if (reject) throw new Error(secret); }
      return result;
    });
    await failure(method === "GET" ? inspectManagedUpload(h.input) : uploadManagedFile(h.input), "stale_scope", method !== "GET");
    expect(h.calls.length).toBe(method === "PUT" ? 2 : 1);
    expect(h.progress).toEqual(method === "PUT" ? [0] : []);
  });
  for (const at of [0, chunkSize]) test(`stale progress callback at ${at} prevents later writes`, async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, onProgress: async p => {
      h.progress.push(p.offset); if (p.offset === at) h.scope.invalidate();
    } }), "stale_scope", true);
    expect(h.progress).toEqual(at === 0 ? [0] : [0, chunkSize]); expect(h.calls.length).toBe(at === 0 ? 1 : 2);
  });
  test("pending progress is awaited and checked after rejection", async () => {
    const { uploadManagedFile } = await module(); const h = harness(); const entered = deferred<void>(), callback = deferred<void>();
    const pending = uploadManagedFile({ ...h.input, onProgress: () => { entered.resolve(); return callback.promise; } });
    await entered.promise; expect(h.calls).toHaveLength(1);
    h.scope.invalidate(); callback.reject(new Error(secret));
    await failure(pending, "stale_scope", true); expect(h.calls).toHaveLength(1);
  });
  test("current throwing callback is sanitized with no further writes", async () => {
    const { uploadManagedFile } = await module(); const h = harness();
    await failure(uploadManagedFile({ ...h.input, onProgress: () => { throw new Error(secret); } }), "progress_failed", true);
    expect(h.calls).toHaveLength(1);
  });
  test("cancel signal is passed to requests and checked before reading and after HTTP", async () => {
    const { uploadManagedFile } = await module(); const h = harness(); const abort = new AbortController();
    h.transport(async (path, options = {}) => { expect(options.signal).toBe(abort.signal); const result = await h.handle(path, options); abort.abort(); return result; });
    await failure(uploadManagedFile({ ...h.input, signal: abort.signal }), "stale_scope", true);
    expect(h.calls).toHaveLength(1); expect(h.progress).toEqual([]);
    h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, signal: abort.signal }), "stale_scope", false);
    expect(h.calls).toEqual([]); expect(h.reads).toBe(1);
  });
  test("old-account inspection cannot authorize a new-account resume", async () => {
    const { uploadManagedFile, inspectManagedUpload } = await module(); const h = harness(); h.remote = { ...h.initial };
    const resume = (await inspectManagedUpload(h.input))!; h.scope.invalidate(); h.calls.length = 0;
    await failure(uploadManagedFile({ ...h.input, guard: () => {}, resume }), "stale_scope", false);
    expect(h.calls).toEqual([]); expect(h.progress).toEqual([]);
  });
  test("HTTP 200 body parsing is fenced before upload acknowledgement", async () => {
    const { uploadManagedFile } = await module(); const h = harness(); const started = deferred<void>(), body = deferred<unknown>();
    const api = createConsoleApi({
      capture: () => ({ assertCurrent: h.input.guard, principal: { kind: "account", userId: otherId } }), onRejected() {},
      fetch: async () => ({ status: 200, ok: true, json() { started.resolve(); return body.promise; } }) as Response,
    });
    const pending = uploadManagedFile({ ...h.input, request: api.request });
    await started.promise; h.scope.invalidate(); body.resolve(h.initial);
    await failure(pending, "stale_scope", true); expect(h.progress).toEqual([]);
  });
});
