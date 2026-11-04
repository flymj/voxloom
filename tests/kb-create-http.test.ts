import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { JobFailure, type DingTalkCollector } from "../src/knowledge/kb-create/orchestrator.ts";
import { startFakeKnowLoom } from "./helpers/fake-knowloom.ts";

const PREFIX = "/api/admin/v1/knowledge/create-jobs";
const PREVIEW = "/api/admin/v1/knowledge/dingtalk/preview";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function setup(collector: DingTalkCollector | null = null) {
  const saved = [process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL, process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN];
  cleanups.push(() => {
    for (const [index, key] of ["VOXLOOM_KNOWLOOM_SUPERVISE_URL", "VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN"].entries()) {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    }
  });
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-kb-create-http-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "parent"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const parent = await startAdminConsole({
    paths, port: 0, token: "root-operator-token",
    kbCreate: { collector, pollMs: 5, tickMs: 20, freeBytes: () => 2 ** 40, managed: { retryDelayMs: 1 } },
    accountWorkers: { async ensure() { throw new Error("Must not enter account worker"); }, async reconcile() {}, async close() {} },
  });
  cleanups.push(() => parent.stop());
  const accounts = registry.accounts();
  const alice = await accounts.register({ username: "alice", displayName: "A", password: "Disposable-password-123" });
  const bob = await accounts.register({ username: "bobby", displayName: "B", password: "Disposable-password-123" });
  const fake = startFakeKnowLoom([alice.user.userId, bob.user.userId]);
  cleanups.push(() => fake.stop());
  Object.assign(process.env, fake.env);
  const call = (session = alice, path = PREFIX, method = "GET", body?: string | Uint8Array | object, extra: Record<string, string | null> = {}) => {
    const raw = body !== undefined && typeof body === "object" && !(body instanceof Uint8Array) ? JSON.stringify(body) : body as string | Uint8Array | undefined;
    const headers = new Headers({ cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin });
    if (method !== "GET") headers.set("content-type", "application/json");
    for (const [key, value] of Object.entries(extra)) { if (value === null) headers.delete(key); else headers.set(key, value); }
    return fetch(parent.origin + path, { method, headers, ...(raw === undefined ? {} : { body: raw }) });
  };
  return { root, parent, alice, bob, fake, call, registry };
}
const createBody = (files = [{ relPath: "docs/a.md", size: 5 }]) => ({ name: "我的知识库", source: { kind: "upload", files }, agentIds: ["agent-1"] });

test("an append job carries its target knowledge base from creation, and a malformed one is refused", async () => {
  const f = await setup();
  const targetKbId = "kb_" + "a".repeat(32);
  const response = await f.call(f.alice, PREFIX, "POST", { ...createBody(), targetKbId });
  expect(response.status).toBe(201);
  const job = await response.json() as any;
  expect(job.kbId).toBe(targetKbId);
  expect(job.kbRef).toBe(targetKbId);
  expect(job.state).toBe("awaiting_upload");
  for (const bad of ["kb_notauuid", "kb_" + "z".repeat(32), 42, null])
    expect((await f.call(f.alice, PREFIX, "POST", { ...createBody(), targetKbId: bad })).status).toBe(400);
});

test("guards match the managed gateway: no authorization header, account binding, origin on mutations, workers and operators refused", async () => {
  const f = await setup();
  for (const [headers, status] of [
    [{ cookie: null }, 401], [{ "x-voxloom-account-id": null }, 409], [{ "x-voxloom-account-id": f.bob.user.userId }, 409],
    [{ authorization: "Bearer invalid" }, 401], [{ authorization: `Bearer ${f.parent.token}` }, 403],
  ] as const) expect((await f.call(f.alice, PREFIX, "GET", undefined, headers)).status).toBe(status);
  for (const origin of [null, "https://foreign.invalid", "null"]) {
    expect((await f.call(f.alice, PREFIX, "POST", createBody(), { origin })).status).toBe(403);
    expect((await f.call(f.alice, PREVIEW, "POST", { links: ["https://alidocs.dingtalk.com/i/nodes/a"] }, { origin })).status).toBe(403);
  }
  expect((await f.call(f.alice, PREVIEW, "GET")).status).toBe(404);
  expect((await f.call(f.alice, PREFIX + "/not-a-uuid")).status).toBe(404);
  const worker = await startAdminConsole({ paths: resolvePaths(join(f.root, "worker")), accountWorker: true, port: 0, token: "private-worker-token" });
  cleanups.push(() => worker.stop());
  for (const path of [PREFIX, PREVIEW]) {
    const response = await fetch(worker.origin + path, { headers: { authorization: `Bearer ${worker.token}`, cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId } });
    expect(response.status).toBe(403);
    const cookieOnly = await fetch(worker.origin + path, { headers: { cookie: `voxloom_session=${f.alice.sessionToken}`, "x-voxloom-account-id": f.alice.user.userId } });
    expect(cookieOnly.status).toBe(403);
    expect(await cookieOnly.json()).toEqual({ code: "personal_account_required" });
  }
  expect(f.fake.calls).toHaveLength(0);
});

test("the operator bearer never reaches the wizard even with a body that would otherwise pass", async () => {
  const f = await setup();
  const response = await fetch(f.parent.origin + PREFIX, { method: "POST", headers: { authorization: `Bearer ${f.parent.token}`, origin: f.parent.origin, "content-type": "application/octet-stream" }, body: "x" });
  expect(response.status).toBe(403);
});

test("create accepts a body far over the console's 128 KiB cap (5000 paths) and answers the contract's JobView", async () => {
  const f = await setup();
  const files = Array.from({ length: 3000 }, (_, i) => ({ relPath: `folder-${i % 30}/some-quite-long-document-name-${i}.md`, size: 1 }));
  const response = await f.call(f.alice, PREFIX, "POST", createBody(files));
  expect(response.status).toBe(201);
  const view = await response.json() as any;
  expect(JSON.stringify(createBody(files)).length).toBeGreaterThan(128 * 1024);
  expect(view).toMatchObject({ sourceKind: "upload", state: "awaiting_upload", percent: 0, kbId: null, kbRef: null, error: null, report: null, agentIds: ["agent-1"], boundAgentIds: [] });
  expect(view.files).toHaveLength(3000);
  expect(view.phases.map((p: any) => p.key)).toEqual(["collect", "upload", "import", "build", "publish"]);
  expect(view.phases[0].state).toBe("skipped");
});

test("error contract: invalid_request, limit_exceeded, unsupported_type with details, job_active, json_required", async () => {
  const f = await setup();
  const post = async (body: unknown) => { const r = await f.call(f.alice, PREFIX, "POST", body as object); return [r.status, await r.json()] as const; };
  expect((await post({ name: "", source: { kind: "upload", files: [] } }))[1]).toMatchObject({ code: "invalid_request" });
  expect(await post(createBody([{ relPath: "a.md", size: 17 * 1024 * 1024 }]))).toEqual([413, expect.objectContaining({ code: "limit_exceeded" })]);
  expect(await post(createBody([{ relPath: "a.exe", size: 1 }]))).toEqual([422, { code: "unsupported_type", details: [{ relPath: "a.exe", reason: "unsupported_format" }] }]);
  expect((await f.call(f.alice, PREFIX, "POST", "{", { "content-type": "application/json" })).status).toBe(400);
  expect((await f.call(f.alice, PREFIX, "POST", "{}", { "content-type": "text/plain" })).status).toBe(415);
  const first = await (await f.call(f.alice, PREFIX, "POST", createBody())).json() as any;
  const chunk = new TextEncoder().encode("hello");
  const put = (offset: number, body: Uint8Array, extra: Record<string, string | null> = {}, session = f.alice) =>
    f.call(session, `${PREFIX}/${first.jobId}/files/${first.files[0].fileId}?offset=${offset}`, "PUT", body, { "content-type": "application/octet-stream", "x-content-sha256": sha(body), ...extra });
  expect((await put(0, chunk, { "content-type": "application/json" })).status).toBe(415);
  expect((await put(0, chunk, { "x-content-sha256": "nope" })).status).toBe(400);
  expect(await (await put(0, chunk, { "x-content-sha256": "0".repeat(64) })).json()).toEqual({ code: "chunk_digest_mismatch" });
  expect((await put(0, new Uint8Array(1024 * 1024 + 1))).status).toBe(413);
  expect(await (await put(3, chunk)).json()).toEqual({ code: "offset_mismatch", received: 0 });
  expect((await put(0, chunk, {}, f.bob)).status).toBe(404);        // another account cannot touch the job
  expect((await f.call(f.bob, `${PREFIX}/${first.jobId}`)).status).toBe(404);
  expect((await f.call(f.alice, `${PREFIX}/${first.jobId}/files/${first.files[0].fileId}?offset=0&x=1`, "PUT", chunk, { "content-type": "application/octet-stream", "x-content-sha256": sha(chunk) })).status).toBe(400);
  expect(await (await put(0, chunk)).json()).toEqual({ fileId: first.files[0].fileId, received: 5 });
  expect((await f.call(f.alice, `${PREFIX}/${first.jobId}/start`, "POST", {})).status).toBe(200);
  const second = await post(createBody());
  expect(second).toEqual([409, { code: "job_active" }]);
  // Console/account setup plus seventeen sequential HTTP requests (including
  // oversized bodies) need an integration runner budget under suite CPU load;
  // the default 5s can stop the server midway through the error-contract checks.
}, 30_000);

test("end to end over HTTP: chunked upload, start, poll, bindings, list", async () => {
  const f = await setup();
  const data = new TextEncoder().encode("# hello\n".repeat(200_000)); // ~1.6 MB: two 1 MiB chunks
  const created = await (await f.call(f.alice, PREFIX, "POST", createBody([{ relPath: "docs/big.md", size: data.length }, { relPath: "docs/note.markdown", size: 3 }]))).json() as any;
  const big = created.files.find((file: any) => file.relPath === "docs/big.md");
  for (let offset = 0; offset < data.length; offset += 1024 * 1024) {
    const part = data.subarray(offset, offset + 1024 * 1024);
    const r = await f.call(f.alice, `${PREFIX}/${created.jobId}/files/${big.fileId}?offset=${offset}`, "PUT", part, { "content-type": "application/octet-stream", "x-content-sha256": sha(part) });
    expect(r.status).toBe(200);
  }
  expect((await f.call(f.alice, `${PREFIX}/${created.jobId}/start`, "POST", {})).status).toBe(409); // note.markdown is not complete
  const note = created.files.find((file: any) => file.relPath === "docs/note.markdown");
  const nb = new TextEncoder().encode("abc");
  await f.call(f.alice, `${PREFIX}/${created.jobId}/files/${note.fileId}?offset=0`, "PUT", nb, { "content-type": "application/octet-stream", "x-content-sha256": sha(nb) });
  const started = await (await f.call(f.alice, `${PREFIX}/${created.jobId}/start`, "POST", {})).json() as any;
  expect(started.state).toBe("queued");
  let view: any;
  const seen: number[] = [];
  for (let i = 0; i < 2000; i++) {
    view = await (await f.call(f.alice, `${PREFIX}/${created.jobId}`)).json();
    seen.push(view.percent);
    if (["succeeded", "failed"].includes(view.state)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(view.state).toBe("succeeded");
  expect(seen.every((value, index) => index === 0 || value >= seen[index - 1]!)).toBe(true);
  expect(view.percent).toBe(95);
  expect(view.kbRef).toMatch(/^kb_[0-9a-f]{32}$/u);
  expect(view.report.included).toBe(2);
  // the markdown file was renamed for KnowLoom, but the report speaks in the user's names
  const kb = [...f.fake.kbs.values()][0]!;
  expect([...kb.docs.values()].map(doc => doc.archive_path).sort()).toEqual(["docs/big.md", "docs/note.md"]);
  // bindings are recorded only for the agents chosen at creation
  const bind = (agentId: string) => f.call(f.alice, `${PREFIX}/${created.jobId}/bindings`, "POST", { agentId });
  expect((await bind("agent-2")).status).toBe(400);
  expect((await (await bind("agent-1")).json() as any).boundAgentIds).toEqual(["agent-1"]);
  expect((await (await bind("agent-1")).json() as any).boundAgentIds).toEqual(["agent-1"]);
  const list = await (await f.call(f.alice, PREFIX)).json() as any;
  expect(list.jobs.map((job: any) => job.jobId)).toEqual([created.jobId]);
  expect((await (await f.call(f.bob, PREFIX)).json() as any).jobs).toEqual([]);
  // no secret or KnowLoom internals in anything returned
  const text = JSON.stringify([view, list]);
  for (const secret of [process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN!, "managed-private-", "127.0.0.1", f.root]) expect(text).not.toContain(secret);
});

test("retry and cancel routes follow the state machine", async () => {
  const f = await setup();
  f.fake.state.buildFails = true;
  const created = await (await f.call(f.alice, PREFIX, "POST", createBody())).json() as any;
  const body = new TextEncoder().encode("hello");
  await f.call(f.alice, `${PREFIX}/${created.jobId}/files/${created.files[0].fileId}?offset=0`, "PUT", body, { "content-type": "application/octet-stream", "x-content-sha256": sha(body) });
  await f.call(f.alice, `${PREFIX}/${created.jobId}/start`, "POST", {});
  let view: any;
  for (let i = 0; i < 2000 && view?.state !== "failed"; i++) { view = await (await f.call(f.alice, `${PREFIX}/${created.jobId}`)).json(); await new Promise(resolve => setTimeout(resolve, 10)); }
  expect(view).toMatchObject({ state: "failed", error: { code: "build_failed", phase: "build" } });
  expect((await f.call(f.alice, `${PREFIX}/${created.jobId}/cancel`, "POST", {})).status).toBe(409);
  f.fake.state.buildFails = false;
  expect((await f.call(f.alice, `${PREFIX}/${created.jobId}/retry`, "POST", {})).status).toBe(200);
  for (let i = 0; i < 2000 && view?.state !== "succeeded"; i++) { view = await (await f.call(f.alice, `${PREFIX}/${created.jobId}`)).json(); await new Promise(resolve => setTimeout(resolve, 10)); }
  expect(view.state).toBe("succeeded");
  expect((await f.call(f.alice, `${PREFIX}/${created.jobId}/retry`, "POST", {})).status).toBe(409);
});

test("DingTalk preview: 503 without a collector, collector result with one, 409 when DWS is not signed in", async () => {
  const f = await setup();
  const links = { links: ["https://alidocs.dingtalk.com/i/nodes/a"] };
  const response = await f.call(f.alice, PREVIEW, "POST", links);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "dingtalk_unavailable" });
  const job = await f.call(f.alice, PREFIX, "POST", { name: "dt", source: { kind: "dingtalk", links: links.links } });
  expect(job.status).toBe(201);
  expect(((await job.json()) as any).state).toBe("queued");
  const preview = { roots: [{ link: links.links[0]!, ok: true, node: { nodeId: "a", title: "A", type: "doc", includable: true } }], totals: { docs: 1, skipped: 0 } };
  const g = await setup({ async collect() { throw new Error("n/a"); }, async preview() { return preview as any; } });
  expect(await (await g.call(g.alice, PREVIEW, "POST", links)).json()).toEqual(preview);
  expect((await g.call(g.alice, PREVIEW, "POST", { links: ["http://insecure"] })).status).toBe(400);
  const h = await setup({ async collect() { throw new Error("n/a"); }, async preview() { throw new JobFailure("dws_login_required"); } });
  const login = await h.call(h.alice, PREVIEW, "POST", links);
  expect(login.status).toBe(409);
  expect(await login.json()).toEqual({ code: "dws_login_required" });
});
