import { describe, expect, test } from "bun:test";
import { deferred, harness, tick } from "./support/app-harness.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";

const isPersonalKnowledgeRequest = (call: { path: string }) => call.path.includes("/managed/");

// Regression: the personal-knowledge page mounts for platform operators too,
// but its own liveness predicate requires a personal session, so an operator who
// opens 资源 → 知识库 used to strand the whole console (every later navigation
// silently refused). Two guards now allow that leave, and this suite pins the
// observable outcome rather than either line: `discardDraft` returns true for a
// page that is no longer current, and independently returns true when there is
// no draft to protect — which is the operator's actual situation, since a
// session that can never own personal knowledge never accumulates one. Mutating
// `discardDraft` to always refuse is what these tests catch.
describe("leaving the personal knowledge page", () => {
  test("an operator can leave a normalized legacy #library route and keep navigating", async () => {
    const h = await harness({
      stored: { "voxloom.console.token": "fake-operator-only" },
      transport: path => {
        if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: true, user: null }));
        return Promise.resolve(Response.json([]));
      },
    });
    h.button("操作者令牌").click(); await tick();
    h.button("使用本机已保存令牌").click(); await tick();
    expect(h.root.textContent).toContain("Agents");
    h.location.hash = "#library"; await tick();
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.root.textContent).toContain("个人知识库需要个人账号登录");
    // The denied page shows the explanation, not empty bordered work panels.
    const panels = h.root.querySelectorAll("*").filter((node: any) => String(node.className ?? "").includes("config-section"));
    expect(panels.length).toBeGreaterThan(0);
    expect(panels.every((node: any) => node.hidden === true)).toBe(true);
    // The console stays alive: navigation away works and later routes mount.
    h.button("Agents").click(); await tick();
    expect(h.location.hash).toBe("#agents");
    expect(h.root.querySelectorAll("*").some((node: any) => node.getAttribute?.("data-feature") === "library")).toBe(false);
    h.button("任务").click(); await tick();
    expect(h.location.hash).toBe("#tasks/overview");
    h.button("定时任务").click(); await tick();
    expect(h.location.hash).toBe("#tasks/schedules");
    h.button("资源").click(); await tick();
    expect(h.location.hash).toBe("#resources/libraries");
    h.button("模型与运行").click(); await tick();
    expect(h.location.hash).toBe("#resources/models");
    // No personal gateway request is ever issued for an operator session.
    expect(h.calls.some(call => call.path.includes("/knowledge/manage/"))).toBe(false);
  });

  test("a personal session with a knowledge draft still has to choose before leaving", async () => {
    const h = await harness({ transport: path => {
      if (path.endsWith("/knowledge/manage/capabilities")) {
        return Promise.resolve(Response.json({ schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list", "kb.create"] }));
      }
      if (path.includes("/knowledge/manage/")) return Promise.resolve(Response.json({ kbs: [] }));
      return undefined;
    } });
    await h.login(); await tick();
    h.button("资源").click(); await tick();
    expect(h.location.hash).toBe("#resources/libraries");
    // Positive control: the same predicate must observe real gateway reads here,
    // so the operator-side negative assertion cannot pass through a bad prefix.
    expect(h.calls.some(call => call.path.includes("/knowledge/manage/"))).toBe(true);
    h.input("managed-create-name", "草稿库");
    h.button("Agents").click(); await tick();
    // Dirty draft: leaving is refused until the operator chooses explicitly.
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.root.textContent).toContain("离开个人知识库");
    h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#agents");
  });
});

// One managed-knowledge fixture drives both harnesses: the shell harness wraps
// handle() in Response.json, the feature harness consumes it directly. The
// first chunk PUT is answered only when the test releases it, so `uploading`
// stays true for as long as the assertions need.
const MANAGED = "/knowledge/manage";
const CHUNK = 64 * 1024;
const kbId = "kb_" + "a".repeat(32);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stageId = uuid(1), uploadId = uuid(2);
const uploadBytes = Uint8Array.from({ length: CHUNK + 3 }, (_, index) => (index * 31 + 7) % 256);
const uploadFile = { name: "notes.bin", size: uploadBytes.length, arrayBuffer: async () => uploadBytes.slice().buffer };
const kb = { kb_id: kbId, name: "个人手册", recipe: "minimal_fts", created_at: "2026-09-28T00:00:00Z", revision: 0, eligibility_generation: 0 };
const managedCapabilities = { schema_version: "knowloom.managed-capabilities.v1",
  features: ["kb.list", "kb.get", "documents.list", "uploads.create", "uploads.begin", "uploads.chunk", "uploads.inspect", "uploads.seal", "jobs.list", "candidates.list", "publication.get"] };
type UploadRow = { upload_id: string; command_id: string; filename: string; size_bytes: number; sha256: string; offset: number };
function uploadServer() {
  let uploads: UploadRow[] = [], sealed = false, chunks = 0, release: (() => void) | null = null;
  const entries = () => uploads.map((upload, index) => ({ entry_id: uuid(30 + index), upload_id: upload.upload_id, archive_path: null,
    filename: upload.filename, outcome: "accepted", reason: null, size_bytes: upload.size_bytes, sha256: upload.sha256, mime_type: "application/octet-stream" }));
  const stage = () => ({ stage_id: stageId, kb_id: kbId, state: sealed ? "sealed" : "open", uploads,
    entries: sealed ? entries() : [], omissions_digest: null, import_recovery: null, import_receipt: null });
  const handle = (path: string, options: { method?: string | undefined; body?: Record<string, unknown> | undefined } = {}): unknown => {
    const body = options.body;
    if (path === MANAGED + "/capabilities") return managedCapabilities;
    if (path === MANAGED + "/kbs") return { kbs: [kb] };
    if (path === MANAGED + "/kbs/" + kbId + "/documents") return { documents: [] };
    if (path === MANAGED + "/kbs/" + kbId + "/jobs") return { jobs: [], has_more: false };
    if (path === MANAGED + "/kbs/" + kbId + "/candidates") return { candidates: [] };
    if (path === MANAGED + "/kbs/" + kbId + "/publication") return { kb_id: kbId, publication_revision: 0, candidate_id: null, build_id: null, activated_candidate_ids: [] };
    if (path === MANAGED + "/kbs/" + kbId) return kb;
    if (path === MANAGED + "/uploads" && options.method === "POST") return stage();
    if (path === MANAGED + "/uploads/" + stageId + "/begin") {
      const view: UploadRow = { upload_id: uploadId, command_id: String(body?.command_id), filename: String(body?.filename),
        size_bytes: Number(body?.size_bytes), sha256: String(body?.sha256), offset: 0 };
      uploads = [view]; return view;
    }
    if (path.startsWith(MANAGED + "/uploads/" + stageId + "/chunks/")) {
      const view: UploadRow = { ...uploads[0]!, offset: Number(body?.offset) + Buffer.from(String(body?.content_base64), "base64").length };
      uploads = [view]; chunks++;
      if (chunks === 1) { const gate = deferred<unknown>(); release = () => gate.resolve(view); return gate.promise; }
      return view;
    }
    if (path === MANAGED + "/uploads/" + stageId + "/seal") { sealed = true; return stage(); }
    if (path === MANAGED + "/uploads/" + stageId) return stage();
    throw new Error("Unexpected managed fixture route: " + path);
  };
  return {
    handle, chunkCount: () => chunks, isSealed: () => sealed,
    release() { const run = release; if (!run) throw new Error("No deferred chunk to release"); run(); },
    // Anything outside the personal gateway stays with the harness default fake
    // (session, login, models, agents).
    transport: (path: string, init: { method?: string; body?: string }) => {
      if (!path.startsWith("/api/admin/v1" + MANAGED)) return undefined;
      return (async () => Response.json(await handle(path.slice("/api/admin/v1".length),
        { method: init.method, body: init.body === undefined ? undefined : JSON.parse(init.body) as Record<string, unknown> })))();
    },
  };
}
type Server = ReturnType<typeof uploadServer>;
/** Drives the real shell + real client to a deferred first chunk PUT. */
async function inFlightUpload(): Promise<{ h: Awaited<ReturnType<typeof harness>>; server: Server }> {
  const server = uploadServer();
  const h = await harness({ transport: server.transport });
  await h.login(); await tick();
  h.button("资源").click(); await tick();
  expect(h.location.hash).toBe("#resources/libraries");
  h.input("managed-kb", kbId, "change"); await tick();
  h.button("创建上传暂存").click(); await tick();
  h.button("确认操作").click(); await tick();
  const picker: any = h.byId("managed-files");
  picker.files = [uploadFile]; picker.dispatch("change"); await tick();
  h.button("上传所选文件").click(); await tick();
  expect(server.chunkCount()).toBe(1);
  return { h, server };
}
const writes = (h: { calls: Array<{ path: string; init: { method?: string } }> }) =>
  h.calls.filter(call => call.init.method !== "GET" && call.path.includes("/knowledge/manage/"))
    .map(call => [call.path.replace("/api/admin/v1", ""), call.init.method]);
const featureWrites = (h: { calls: Array<{ path: string; options?: { method?: string } }> }) =>
  h.calls.filter(call => call.options?.method && call.options.method !== "GET").map(call => [call.path, call.options!.method]);
const shellMessage = (h: Awaited<ReturnType<typeof harness>>) => {
  const node = h.root.querySelectorAll("*").find((item: any) => String(item.className ?? "").split(/\s+/).includes("shell-message"));
  expect(node, "missing the shell message node").toBeTruthy();
  return node!;
};
/** Personal session parked on #resources/libraries with a dirty create-form draft. */
async function draftHarness() {
  const h = await harness({ transport: path => {
    if (path.endsWith("/knowledge/manage/capabilities")) {
      return Promise.resolve(Response.json({ schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list", "kb.create"] }));
    }
    if (path.includes("/knowledge/manage/")) return Promise.resolve(Response.json({ kbs: [] }));
    return undefined;
  } });
  await h.login(); await tick();
  h.button("资源").click(); await tick();
  expect(h.location.hash).toBe("#resources/libraries");
  h.input("managed-create-name", "草稿库");
  return h;
}
const beginWrite: [string, string] = [MANAGED + "/uploads/" + stageId + "/begin", "POST"];
const chunkWrite: [string, string] = [MANAGED + "/uploads/" + stageId + "/chunks/" + uploadId, "PUT"];
const stageWrite: [string, string] = [MANAGED + "/uploads", "POST"];

describe("an in-flight managed-knowledge upload owns the page", () => {
  test("Back restores the history pointer instead of leaving, then the page still works", async () => {
    const { h, server } = await inFlightUpload();
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/libraries"]);
    expect(h.history.index).toBe(1);
    expect(writes(h)).toEqual([stageWrite, beginWrite, chunkWrite]);
    h.history.back(); await tick();
    // traverse() must put the browser back on the source entry: an unacknowledged
    // chunk is never abandoned by a navigation, and the pointer is not stranded.
    expect(h.history.index).toBe(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/libraries"]);
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.root.querySelectorAll("*").some((node: any) => node.getAttribute("data-feature") === "library")).toBe(true);
    // No leave question, no abort/seal, and above all no further chunk write.
    expect(h.document.body.querySelectorAll("dialog")).toHaveLength(0);
    expect(server.chunkCount()).toBe(1);
    expect(writes(h)).toEqual([stageWrite, beginWrite, chunkWrite]);
    server.release(); await tick(); await tick();
    expect(server.chunkCount()).toBe(2);
    expect(h.root.textContent).toContain("文件上传完成；请显式封存检查，然后导入。");
    h.button("封存并检查").click(); await tick();
    h.button("确认操作").click(); await tick();
    expect(server.isSealed()).toBe(true);
    expect(h.root.textContent).toContain("notes.bin");
    expect(h.root.textContent).toContain("accepted");
    expect(writes(h).at(-1)).toEqual([MANAGED + "/uploads/" + stageId + "/seal", "POST"]);
  });

  test("the page's own leave guard refuses to discard an in-flight upload", async () => {
    const server = uploadServer();
    const h = await featureHarness("./features/managed-knowledge/index.ts", "createManagedKnowledgePage",
      async (path: string, options?: any) => server.handle(path, options ?? {}));
    try {
      await h.page.refresh();
      h.input("managed-kb", kbId, "change"); await flush();
      h.button("创建上传暂存").click(); await flush(); h.button("确认操作").click(); await flush();
      const picker: any = h.byId("managed-files");
      picker.files = [uploadFile]; picker.dispatch("change"); await flush();
      h.button("上传所选文件").click(); await flush();
      expect(server.chunkCount()).toBe(1); expect(h.page.isBusy()).toBe(true);
      const leaving = h.page.beforeLeave();
      await flush();
      // discardDraft() returns false on `uploading` before it can even ask: the
      // operator is never offered 放弃并离开 over an unacknowledged chunk.
      expect(h.document.body.querySelector("dialog")).toBeNull();
      expect(await Promise.race([leaving, Promise.resolve("pending")])).toBe(false);
      expect(featureWrites(h)).toEqual([stageWrite, beginWrite, chunkWrite]);
      server.release(); await flush(); await flush();
      expect(server.chunkCount()).toBe(2); expect(h.page.isBusy()).toBe(false);
      expect(h.page.node.textContent).toContain("文件上传完成；请显式封存检查，然后导入。");
    } finally { h.dispose(); }
  });

  // A silent refusal reads as a dead console: navigate() and traverse() must
  // publish the reason in the shell's live region and keep the route. Written
  // against the intended end state while app.ts still returned silently; the
  // notice has since landed and these three pin its exact copy.
  test("a navigation refused by an in-flight upload announces itself in the shell", async () => {
    const { h, server } = await inFlightUpload();
    const message = shellMessage(h);
    expect(message.hidden).toBe(true);
    const before = h.calls.length;
    h.button("Agents").click(); await tick();
    // The refusal itself is correct: the route and pointer do not move and the
    // in-flight upload issues no extra request and no leave question.
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.history.index).toBe(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/libraries"]);
    expect(h.calls.length).toBe(before);
    expect(h.document.body.querySelectorAll("dialog")).toHaveLength(0);
    expect(message.hidden).toBe(false);
    expect(message.textContent).toBe("当前页面有进行中的操作，请先暂停或等待完成后再切换。");
    server.release(); await tick(); await tick();
    h.button("Agents").click(); await tick();
    h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#agents");
  });

  test("a Back refused by an unhandled draft restores the pointer and says why", async () => {
    const h = await draftHarness();
    const message = shellMessage(h);
    expect(message.hidden).toBe(true);
    h.history.back(); await tick();
    h.button("继续编辑").click(); await tick();
    expect(h.history.index).toBe(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/libraries"]);
    expect(h.location.hash).toBe("#resources/libraries");
    expect(message.hidden).toBe(false);
    expect(message.textContent).toBe("当前页面有未处理的操作或草稿，请先处理后再返回。");
    // An explanation, not a lock: the draft survives and an explicit choice leaves.
    expect(h.byId("managed-create-name").value).toBe("草稿库");
    h.button("Agents").click(); await tick();
    h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#agents");
  });

  test("a button navigation refused by an unhandled draft says why instead of doing nothing", async () => {
    const h = await draftHarness();
    const message = shellMessage(h);
    const before = h.calls.length;
    h.button("Agents").click(); await tick();
    h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.history.index).toBe(1);
    expect(h.calls.length).toBe(before);
    expect(h.byId("managed-create-name").value).toBe("草稿库");
    expect(message.hidden).toBe(false);
    expect(message.textContent).toBe("当前页面有未处理的操作或草稿，请先处理后再切换。");
  });
});

