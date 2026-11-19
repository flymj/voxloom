// Knowledge-job control tools against a fake KbCreateService port and a real idempotency table.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { CONTROL_TOOLS, MANAGEMENT_MCP_TOOLS, MCP_TOOLS, type McpPrincipal } from "../src/control/catalog.ts";
import { executeKnowledgeJobTool, knowledgeJobPayload, type KnowledgeJobsPort } from "../src/control/knowledge-jobs.ts";
import { ApiError } from "../src/knowledge/kb-create/service.ts";
import type { JobView } from "../src/knowledge/kb-create/progress.ts";
import type { DtPreview } from "../src/knowledge/kb-create/orchestrator.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const principal: McpPrincipal = { userId: "acct-1", displayName: "alice" };
const ID = "11111111-2222-3333-4444-555555555555";
const LINK = "https://alidocs.dingtalk.com/i/nodes/a";

function view(patch: Partial<JobView> = {}): JobView {
  return {
    jobId: ID, name: "库", sourceKind: "dingtalk", state: "queued", percent: 0,
    phases: [{ key: "collect", label: "读取钉钉文档", state: "pending", done: 0, total: 0, unit: "docs" }],
    kbId: null, kbRef: null, createdKb: false, error: null, report: null, agentIds: [], boundAgentIds: [], createdAt: 1, updatedAt: 2, ...patch,
  };
}

function fixture() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const jobs: JobView[] = [];
  const state: { error: unknown; collector: boolean; preview: DtPreview } = { error: null, collector: true, preview: { roots: [], totals: { docs: 0, skipped: 0 } } };
  const guard = () => { if (state.error !== null) throw state.error; };
  const port: KnowledgeJobsPort = {
    hasCollector: () => state.collector,
    create(accountId, body) { calls.push({ op: "create", args: [accountId, body] }); guard(); const job = view({ jobId: `${"0".repeat(8)}-0000-0000-0000-${String(jobs.length).padStart(12, "0")}` }); jobs.push(job); return job; },
    get(accountId, jobId) { calls.push({ op: "get", args: [accountId, jobId] }); guard(); return view({ files: [{ fileId: "f", relPath: "secret/path.md", size: 1, received: 0 }] }); },
    list(accountId) { calls.push({ op: "list", args: [accountId] }); guard(); return { jobs: [view()] }; },
    async cancel(accountId, jobId) { calls.push({ op: "cancel", args: [accountId, jobId] }); guard(); return view({ state: "cancelled" }); },
    retry(accountId, jobId) { calls.push({ op: "retry", args: [accountId, jobId] }); guard(); return view({ state: "queued" }); },
    async preview(accountId, body) { calls.push({ op: "preview", args: [accountId, body] }); guard(); return state.preview; },
  };
  const run = (name: string, args: Record<string, unknown>, who: McpPrincipal = principal, withPort: KnowledgeJobsPort | null = port) =>
    executeKnowledgeJobTool(name, args, who, { port: withPort, accounts });
  return { accounts, calls, jobs, state, port, run };
}

const createArgs = (extra: Record<string, unknown> = {}) => ({ name: "库", source: { kind: "dingtalk", links: [LINK] }, idempotencyKey: "key-1", ...extra });

test("catalog: six tools, strict schemas, annotations, and only the writes are management tools", () => {
  const names = ["preview_dingtalk_knowledge", "create_knowledge_base", "get_knowledge_job", "list_knowledge_jobs", "cancel_knowledge_job", "retry_knowledge_job"];
  const effects = Object.fromEntries(names.map(name => { const spec = CONTROL_TOOLS.find(tool => tool.name === name)!; return [name, spec]; }));
  for (const name of names) {
    expect(effects[name]!.inputSchema.additionalProperties).toBe(false);
    expect(effects[name]!.surfaces.has("mcp") && effects[name]!.surfaces.has("chat")).toBe(true);
    expect(MCP_TOOLS.some(tool => tool.name === name)).toBe(true);
  }
  expect(names.filter(name => effects[name]!.effect === "write").sort()).toEqual(["cancel_knowledge_job", "create_knowledge_base", "retry_knowledge_job"]);
  expect(names.filter(name => MANAGEMENT_MCP_TOOLS.has(name)).sort()).toEqual(["cancel_knowledge_job", "create_knowledge_base", "retry_knowledge_job"]);
  const start = MCP_TOOLS.findIndex(tool => tool.name === names[0]);
  expect(MCP_TOOLS.slice(start, start + names.length).map(tool => tool.name)).toEqual(names);
  expect(effects.create_knowledge_base!.description).toContain("get_knowledge_job");
});

test("argument validation rejects malformed input before touching the port", async () => {
  const f = fixture();
  const bad: Array<[string, Record<string, unknown>]> = [
    ["preview_dingtalk_knowledge", {}], ["preview_dingtalk_knowledge", { links: [] }], ["preview_dingtalk_knowledge", { links: [1] }],
    ["preview_dingtalk_knowledge", { links: Array(51).fill(LINK) }], ["preview_dingtalk_knowledge", { links: ["x".repeat(2049)] }],
    ["create_knowledge_base", createArgs({ name: "" })], ["create_knowledge_base", createArgs({ name: "x".repeat(101) })],
    ["create_knowledge_base", createArgs({ idempotencyKey: undefined })], ["create_knowledge_base", createArgs({ source: "x" })],
    ["create_knowledge_base", createArgs({ source: { kind: "upload", links: [LINK] } })],
    ["create_knowledge_base", createArgs({ source: { kind: "dingtalk", links: [] } })],
    ["create_knowledge_base", createArgs({ source: { kind: "dingtalk", links: [LINK], excludeNodeIds: [1] } })],
    ["create_knowledge_base", createArgs({ source: { kind: "dingtalk", links: [LINK], excludeNodeIds: Array(5001).fill("n") } })],
    ["create_knowledge_base", createArgs({ agentIds: Array(51).fill("a") })], ["create_knowledge_base", createArgs({ agentIds: [""] })],
    ["get_knowledge_job", {}], ["get_knowledge_job", { jobId: "nope" }], ["cancel_knowledge_job", { jobId: 5 }], ["retry_knowledge_job", { jobId: "X".repeat(36) }],
  ];
  for (const [name, args] of bad) {
    const outcome = await f.run(name, args);
    expect([name, outcome.isError, (outcome.payload as any).code]).toEqual([name, true, "invalid_arguments"]);
  }
  expect(f.calls).toEqual([]);
});

test("anonymous and guest principals are refused; a missing port is unavailable", async () => {
  const f = fixture();
  for (const who of [{ userId: "", displayName: "anonymous", anonymous: true }, { userId: "g1", displayName: "anonymous", guest: true }] as McpPrincipal[]) {
    expect(((await f.run("list_knowledge_jobs", {}, who)).payload as any).code).toBe("auth_required");
  }
  for (const [name, args] of [["list_knowledge_jobs", {}], ["get_knowledge_job", { jobId: ID }], ["create_knowledge_base", createArgs()], ["preview_dingtalk_knowledge", { links: [LINK] }]] as const) {
    const outcome = await f.run(name, args as Record<string, unknown>, principal, null);
    expect(outcome.isError).toBe(true);
    expect(outcome.payload).toMatchObject({ code: "unavailable", message: "Knowledge base creation is unavailable in this deployment." });
  }
});

test("job payload is a bounded projection: no files, counts for the report, optional stalled", async () => {
  const payload = knowledgeJobPayload(view({
    state: "succeeded", percent: 95, kbId: "kb-1", kbRef: "kb-1", stalled: true,
    report: { included: 3, omitted: [{ path: "/secret/a", reason: "r" }], skipped: [{ path: "b", reason: "r" }, { path: "c", reason: "r" }] },
    files: [{ fileId: "f", relPath: "secret.md", size: 1, received: 1 }],
  }));
  expect(payload).toEqual({
    jobId: ID, name: "库", sourceKind: "dingtalk", state: "succeeded", percent: 95,
    phases: [{ key: "collect", label: "读取钉钉文档", state: "pending", done: 0, total: 0, unit: "docs" }],
    kbRef: "kb-1", error: null, report: { included: 3, omitted: 1, skipped: 2 }, agentIds: [], boundAgentIds: [], stalled: true, createdAt: 1, updatedAt: 2,
  });
  expect(knowledgeJobPayload(view({ error: { code: "x", phase: "build" } })).error).toEqual({ code: "x", phase: "build" });
  expect("stalled" in knowledgeJobPayload(view())).toBe(false);
  const f = fixture();
  const got = await f.run("get_knowledge_job", { jobId: ID });
  expect(JSON.stringify(got.payload)).not.toContain("secret");
  expect(f.calls[0]).toEqual({ op: "get", args: ["acct-1", ID] });
  const listed = await f.run("list_knowledge_jobs", {});
  expect((listed.payload as any).jobs).toHaveLength(1);
  expect(((await f.run("cancel_knowledge_job", { jobId: ID })).payload as any).state).toBe("cancelled");
  expect(((await f.run("retry_knowledge_job", { jobId: ID })).payload as any).state).toBe("queued");
});

test("preview counts documents and skipped leaves by walking the tree", async () => {
  const f = fixture();
  f.state.preview = {
    roots: [
      { link: LINK, ok: true, node: { nodeId: "r", title: "根", type: "space", includable: false, children: [
        { nodeId: "a", title: "A", type: "doc", includable: true },
        { nodeId: "b", title: "B", type: "doc", includable: true },
        { nodeId: "c", title: "C", type: "other", includable: false, skipReason: "sheet" },
        { nodeId: "d", title: "D", type: "folder", includable: false, children: [{ nodeId: "e", title: "E", type: "doc", includable: true }, { nodeId: "f", title: "F", type: "file", includable: false, skipReason: "too_large" }] },
        { nodeId: "g", title: "G", type: "doc", includable: true, listSkip: "no_permission" },
      ] } },
      { link: "https://alidocs.dingtalk.com/i/nodes/z", ok: false, error: "no_permission" },
    ],
    totals: { docs: 4, skipped: 3 },
  };
  const outcome = await f.run("preview_dingtalk_knowledge", { links: [LINK] });
  expect(outcome.payload).toEqual({
    roots: [{ link: LINK, ok: true, title: "根", type: "space", docs: 4, skipped: 3 }, { link: "https://alidocs.dingtalk.com/i/nodes/z", ok: false, error: "no_permission", docs: 0, skipped: 0 }],
    totals: { docs: 4, skipped: 3 },
  });
  expect(f.calls[0]!.args[1]).toEqual({ links: [LINK] });
});

test("preview without a collector or with a failing DingTalk is dingtalk_unavailable; login errors are distinct", async () => {
  const f = fixture();
  f.state.collector = false;
  expect(((await f.run("preview_dingtalk_knowledge", { links: [LINK] })).payload as any).code).toBe("dingtalk_unavailable");
  expect(f.calls).toEqual([]);
  f.state.collector = true;
  f.state.error = new ApiError(503, "dingtalk_unavailable");
  expect(((await f.run("preview_dingtalk_knowledge", { links: [LINK] })).payload as any).code).toBe("dingtalk_unavailable");
});

test("every ApiError code maps to a stable code and never leaks the message or extra", async () => {
  const f = fixture();
  const table: Array<[string, string]> = [
    ["job_active", "knowledge_job_active"], ["dws_login_required", "dingtalk_login_required"], ["dws_auth_expired", "dingtalk_login_required"],
    ["dingtalk_failed", "dingtalk_unavailable"], ["invalid_state", "invalid_state"], ["upload_incomplete", "invalid_state"], ["not_found", "not_found"],
    ["invalid_request", "invalid_arguments"], ["unsupported_type", "invalid_arguments"], ["limit_exceeded", "invalid_arguments"],
    ["insufficient_disk", "insufficient_disk"], ["unavailable", "internal_error"], ["body_too_large", "internal_error"],
  ];
  for (const [code, mapped] of table) {
    f.state.error = new ApiError(409, code, { details: [{ relPath: "/secret/leak" }], received: 7 });
    for (const [name, args] of [["get_knowledge_job", { jobId: ID }], ["create_knowledge_base", createArgs({ idempotencyKey: `k-${code}` })]] as const) {
      const outcome = await f.run(name, args as Record<string, unknown>);
      expect([code, (outcome.payload as any).code]).toEqual([code, mapped]);
      expect(JSON.stringify(outcome.payload)).not.toContain("leak");
      expect((outcome.payload as any).details).toBeUndefined();
    }
  }
  const limits = { totalBytes: 1, files: 2, fileBytes: 3 };
  f.state.error = new ApiError(413, "limit_exceeded", { limits, other: "x" });
  expect((await f.run("get_knowledge_job", { jobId: ID })).payload).toMatchObject({ code: "invalid_arguments", details: { limits } });
  f.state.error = new Error("boom /secret");
  expect(JSON.stringify((await f.run("list_knowledge_jobs", {})).payload)).not.toContain("secret");
});

test("create_knowledge_base is durably idempotent: replay, digest conflict, reconciliation, and a refused create keeps the key usable", async () => {
  const f = fixture();
  const first = await f.run("create_knowledge_base", createArgs());
  expect(first.isError).toBe(false);
  expect(f.calls[0]!.args).toEqual(["acct-1", { name: "库", source: { kind: "dingtalk", links: [LINK], excludeNodeIds: [] }, agentIds: [] }]);
  const replay = await f.run("create_knowledge_base", createArgs());
  expect(replay).toEqual(first);
  expect(f.jobs).toHaveLength(1);
  // Omitted defaults and their explicit equivalents are the same request.
  expect(await f.run("create_knowledge_base", createArgs({ agentIds: [], source: { kind: "dingtalk", links: [LINK], excludeNodeIds: [] } }))).toEqual(first);
  for (const change of [{ name: "别的" }, { agentIds: ["a1"] }, { source: { kind: "dingtalk", links: [LINK, LINK] } }, { source: { kind: "dingtalk", links: [LINK], excludeNodeIds: ["n"] } }]) {
    expect((await f.run("create_knowledge_base", createArgs(change))).payload).toMatchObject({ code: "idempotency_conflict" });
  }
  expect(f.jobs).toHaveLength(1);
  // Another principal has its own key space.
  expect((await f.run("create_knowledge_base", createArgs(), { userId: "acct-2", displayName: "bob" })).isError).toBe(false);
  expect(f.jobs).toHaveLength(2);
  // Historical receipts with no digest, and hollow claims, need reconciliation.
  f.accounts.claimMcpIdempotency("acct-1", "create_knowledge_base", "legacy", Date.now(), null);
  expect((await f.run("create_knowledge_base", createArgs({ idempotencyKey: "legacy" }))).payload).toMatchObject({ code: "idempotency_reconciliation_required" });
  // A refusal rolls the claim back so the same key works once the blocker clears.
  f.state.error = new ApiError(409, "job_active");
  expect((await f.run("create_knowledge_base", createArgs({ idempotencyKey: "busy" }))).payload).toMatchObject({ code: "knowledge_job_active" });
  f.state.error = null;
  expect((await f.run("create_knowledge_base", createArgs({ idempotencyKey: "busy" }))).isError).toBe(false);
});
