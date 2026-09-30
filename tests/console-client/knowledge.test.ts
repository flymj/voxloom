import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../../src/admin/admin-service.ts";
import { startAdminConsole } from "../../src/admin/console-server.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { writeSettings } from "../../src/config/settings.ts";
import { DynamicKnowledgeService } from "../../src/knowledge/dynamic-service.ts";
import { CredentialStore } from "../../src/secrets/credential-store.ts";
import { Registry } from "../../src/storage/registry.ts";
import { WorkspaceManager } from "../../src/workspaces/workspace-manager.ts";
import { parseInstallations } from "../../src/admin/console/client/features/knowledge/model.ts";
import { featureHarness, flush, deferred, TestNode } from "./support/feature-harness.ts";
const kb = { kbId: "kb/a", name: "Handbook", path: "/account/projects/kb", state: "ready", queryable: true, docs: 12, recipe: "docs" };
const inst = { installationId: "i/a", agentId: "a", state: "active", revision: 1, conversationId: "team-a" };
const candidate = { candidateId: "c/a", title: "Decision", content: "private complete content", kind: "decision", status: "pending", revision: 2, sourceMessageIds: ["m"], sourceRuntimeRunId: "r", createdAt: 1 };
const bundle = { bundleId: "b/a", label: "Release", revision: 3, active: true, status: "active", buildId: "build1", releaseDigest: "digest", segmentCount: 7, importedAt: 1 };
function knowledge(id = inst.installationId) { return { installationId: id, staticBundles: [bundle], dynamicCandidates: [candidate] }; }
async function base(path: string, options?: any): Promise<unknown> {
  if (path === "/knowloom/status") return { reachable: true, endpoint: "https://user:SECRET@host/?token=SECRET", serverName: "KnowLoom", serverVersion: "1", tools: [], detail: "https://user:SECRET@host" };
  if (path === "/knowloom/kbs") return { markdown: "", kbs: [kb] };
  if (path.startsWith("/knowloom/releases")) return [{ buildId: "build1", releaseDir: "/account/projects/kb/builds/one", createdAt: "2026-09-28" }];
  if (path === "/installations") return [inst, { ...inst, installationId: "other", conversationId: "team-b", state: "paused" }];
  if (options?.method === "PATCH") return { ...candidate, ...options.body };
  if (path.endsWith("/import")) return bundle;
  if (path.endsWith("/disable")) return { ...bundle, active: false, status: "disabled", revision: 4 };
  if (path.endsWith("/confirm") || path.endsWith("/reject")) return { ...candidate, revision: 3, status: path.endsWith("confirm") ? "active" : "rejected" };
  return knowledge(path.split("/")[2] === "other" ? "other" : inst.installationId);
}
async function setup(handler = base) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/knowledge/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness("./features/knowledge/index.ts", "createKnowledgePage", handler);
}
async function choose(h: Awaited<ReturnType<typeof setup>>, id = inst.installationId) { h.input("knowledge-installation", id, "change"); await flush(); }
test("installation parser follows state and rejects fabricated status-only or unknown state DTOs", () => {
  for (const state of ["active", "paused", "unbound_retained"] as const) expect(parseInstallations([{ installationId: "i", conversationId: "team", state }])).toEqual([{ installationId: "i", conversationId: "team", state }]);
  expect(() => parseInstallations([{ installationId: "i", conversationId: "team", status: "active" }])).toThrow();
  expect(() => parseInstallations([{ installationId: "i", conversationId: "team", state: "disabled" }])).toThrow();
});
test("real HTTP nonempty Registry installations support knowledge editing confirmation and release import", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowledge-page-http-"));
  const paths = resolvePaths(root, {});
  let registry: Registry | null = null, workspaces: WorkspaceManager | null = null;
  let host: Awaited<ReturnType<typeof startAdminConsole>> | undefined, h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    // A fresh isolated root with no Knowledge endpoint: no external service or model is used.
    writeSettings(paths, { knowloomMcpUrl: "" });
    registry = Registry.open(paths.registryDb); workspaces = new WorkspaceManager(paths.workspacesDir);
    const admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile), paths });
    const localAgent = admin.createAgent({ displayName: "HTTP fixture Agent", modelId: "fixture:model", instructions: "Fixture only." });
    registry.createConnection({ connectionId: "knowledge-fixture-channel", displayName: "Fixture channel", clientId: "fixture-client", robotCode: "fixture-robot", secretRef: "fixture/not-a-real-account", secretGeneration: 1 });
    const installations = ["active", "paused", "unbound_retained"].map(state => {
      const conversationId = "fixture-" + state;
      registry!.discover({ provider: "dingtalk", connectionId: "knowledge-fixture-channel", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
      const installation = admin.bindInstallation({ connectionId: "knowledge-fixture-channel", conversationId, agentId: localAgent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, codingWorkspaceId: null, expectedRevision: null });
      new DynamicKnowledgeService(workspaces!.open(installation)).propose({ sourceForgetEpoch: 0, sourceRuntimeRunId: "fixture-run-" + state, question: "HTTP candidate", answer: "Original fixture body", createdAt: Date.now() });
      return state === "active" ? installation : admin.setInstallationState(installation.installationId, state === "paused" ? "pause" : "unbind", installation.revision);
    });
    workspaces.close(); workspaces = null; registry.close(); registry = null;
    const releaseDir = join(root, "projects", "kb", "builds", "fixture-build"); mkdirSync(join(releaseDir, "store"), { recursive: true });
    const payloads: Record<string, string> = {
      "runtime_manifest.json": JSON.stringify({ schema_version: 1, build_id: "fixture-build" }),
      "store/segments.jsonl": JSON.stringify({ segment_id: "fixture-segment", segment_set: "section", doc_id: "fixture-doc", section_id: "fixture-section", page_range: null, block_ids: [], text: "Fixture release evidence", token_count: 4, parent_segment_id: null, strategy: "segment.heading_section", metadata: { source_locator: { normalized_path: "fixture.md", line_start: 1, line_end: 1 } } }) + "\n",
    };
    for (const [name, content] of Object.entries(payloads)) writeFileSync(join(releaseDir, name), content, { mode: 0o600 });
    writeFileSync(join(releaseDir, "release_manifest.json"), JSON.stringify({ schema_version: 2, build_id: "fixture-build", created_at: "2026-09-28T00:00:00Z", payload_checksums: Object.fromEntries(Object.entries(payloads).map(([name, content]) => [name, createHash("sha256").update(content).digest("hex")])) }), { mode: 0o600 });
    host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "fixture-knowledge-console-token", runtimeConfig: async () => { throw new Error("Runtime must not be called by this fixture"); } });
    const endpoint = host, pending = new Set<Promise<unknown>>(), responses: Array<{ path: string; status: number; body: any }> = [];
    const request = (path: string, options?: { method?: string; body?: unknown }): Promise<unknown> => {
      const operation = (async () => {
        const response = await fetch(endpoint.origin + "/api/admin/v1" + path, { method: options?.method ?? "GET", headers: { authorization: "Bearer " + endpoint.token, origin: endpoint.origin, "content-type": "application/json" }, ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
        const body = await response.json(); responses.push({ path, status: response.status, body });
        if (!response.ok) throw { status: response.status };
        return body;
      })(); pending.add(operation); void operation.then(() => pending.delete(operation), () => pending.delete(operation)); return operation;
    };
    const settle = async () => { for (let round = 0; round < 20; round++) { await flush(); if (!pending.size) return; await Promise.allSettled([...pending]); } throw new Error("Fixture HTTP work did not settle"); };
    const actualList = await request("/installations") as Array<Record<string, unknown>>;
    expect(actualList).toHaveLength(3); expect(actualList.map(item => item.state).sort()).toEqual(["active", "paused", "unbound_retained"]); expect(actualList.every(item => !Object.hasOwn(item, "status"))).toBe(true);
    h = await featureHarness("./features/knowledge/index.ts", "createKnowledgePage", request, true); await h.page.refresh();
    expect(h.page.node.querySelector("#knowledge-installation") !== null).toBe(true); expect(h.byId("knowledge-installation").value).toBe("");
    const active = installations[0]!; h.input("knowledge-installation", active.installationId, "change"); await settle(); expect(h.page.node.textContent).toContain("Original fixture body");
    h.button("编辑 HTTP candidate").click(); await settle(); h.input("knowledge-candidate-title", "HTTP reviewed"); h.input("knowledge-candidate-content", "Reviewed fixture body"); h.button("保存候选").click(); await settle();
    const knowledgePath = "/installations/" + active.installationId + "/knowledge";
    let latest = await request(knowledgePath) as any; expect(latest.dynamicCandidates[0]).toMatchObject({ title: "HTTP reviewed", content: "Reviewed fixture body", status: "pending", revision: 2 });
    h.button("确认生效 HTTP reviewed").click(); await settle(); h.button("确认操作").click(); await settle(); latest = await request(knowledgePath) as any; expect(latest.dynamicCandidates[0]).toMatchObject({ status: "active", revision: 3 });
    h.button("导入静态副本").click(); await settle(); h.input("knowledge-import-label", "HTTP release"); h.input("knowledge-import-releaseDir", releaseDir); h.button("确认导入").click(); await settle();
    latest = await request(knowledgePath) as any; expect(latest.staticBundles[0]).toMatchObject({ label: "HTTP release", buildId: "fixture-build", status: "active", active: true, segmentCount: 1, revision: 1 });
    h.button("停用 HTTP release").click(); await settle(); h.button("确认操作").click(); await settle(); latest = await request(knowledgePath) as any; expect(latest.staticBundles[0]).toMatchObject({ status: "disabled", active: false, revision: 1 }); // Disabling preserves the immutable release revision.
    for (const inactive of installations.slice(1)) {
      h.input("knowledge-installation", inactive.installationId, "change"); await settle(); expect(h.page.node.textContent).toContain("只读"); expect(h.page.node.textContent).toContain("Original fixture body");
      expect(h.page.node.querySelectorAll("button").some((control: any) => control.textContent === "导入静态副本" || control.textContent.startsWith("编辑 HTTP"))).toBe(false);
    }
    expect(responses.every(response => response.status < 400)).toBe(true);
  } finally { h?.dispose(); if (host) await host.stop(); workspaces?.close(); registry?.close(); rmSync(root, { recursive: true, force: true }); }
});
test("discarding candidate then staying on dirty query restores the real candidate baseline", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush();
  h.input("knowledge-candidate-content", "unsaved candidate edit"); h.input("knowledge-query-question", "unexecuted query");
  const leaving = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  expect(h.byId("knowledge-candidate-content").value).toBe(candidate.content); expect(h.byId("knowledge-query-question").value).toBe("unexecuted query");
  h.input("knowledge-query-question", ""); expect(h.page.isDirty()).toBe(false); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
});
test("query navigation never offers execution as save-and-leave", async () => {
  const h = await setup(); await h.page.refresh(); h.input("knowledge-query-kb", kb.kbId, "change"); h.input("knowledge-query-question", "May bill");
  const retrieval = h.byId("knowledge-query-retrievalOnly"); retrieval.checked = false; retrieval.dispatch("change");
  const leaving = h.page.beforeLeave(); await flush(); const dialog = h.document.body.querySelector("dialog"); expect(dialog.textContent).not.toContain("保存并离开");
  h.button("放弃并离开").click(); expect(await leaving).toBe(true); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
});
for (const failed of [false, true]) test("manual query fallback remains explicit with " + (failed ? "failed" : "empty") + " catalog", async () => {
  const h = await setup(async (path, options) => {
    if (path === "/knowloom/kbs") { if (failed) throw new Error("private catalog failure"); return { markdown: "", kbs: [] }; }
    if (path === "/knowloom/status" && failed) throw new Error("private status failure");
    if (path === "/knowloom/query") return { ...options.body, markdown: "manual result" };
    return base(path, options);
  }); await h.page.refresh();
  expect(h.page.node.querySelector("#knowledge-query-manualKb")).not.toBeNull(); expect(h.byId("knowledge-query-manualKb").value).toBe("");
  h.input("knowledge-query-question", "Explicit question"); h.button("执行查询").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("knowledge-query-targetSource", "manual", "change"); h.input("knowledge-query-manualKb", " /account/projects/manual-kb "); h.button("执行查询").click(); await flush();
  expect(h.calls.find(c => c.options?.method)?.options.body).toEqual({ kb: "/account/projects/manual-kb", question: "Explicit question", mode: "fast", retrievalOnly: true });
  expect(h.byId("knowledge-answer").textContent).toBe("manual result"); expect(h.page.node.textContent).not.toContain("已保存。");
  const input = h.byId("knowledge-query-manualKb"); await h.page.refresh(); expect(h.byId("knowledge-query-manualKb")).toBe(input); expect(input.value.trim()).toBe("/account/projects/manual-kb");
});
for (const verb of ["confirm", "reject"]) test("successful " + verb + " closes the clean pending editor", async () => {
  let state = "pending";
  const h = await setup(async (path, options) => {
    if (path.endsWith("/" + verb)) { state = verb === "confirm" ? "active" : "rejected"; return { ...candidate, status: state, revision: 3 }; }
    if (path.endsWith("/knowledge")) return { ...knowledge(), dynamicCandidates: [{ ...candidate, status: state }] };
    return base(path, options);
  }); await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); const old = h.byId("knowledge-candidate-content");
  h.button((verb === "confirm" ? "确认生效 " : "拒绝 ") + "Decision").click(); await flush(); h.button("确认操作").click(); await flush();
  expect(h.page.node.querySelector("#knowledge-candidate")).toBeNull(); expect(old.value).toBe(""); expect(h.page.node.textContent).toContain(state);
});
test("candidate edits during confirmation cancel the command and retain the draft", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); h.button("确认生效 Decision").click(); await flush();
  h.input("knowledge-candidate-content", "new draft during confirmation"); h.button("确认操作").click(); await flush();
  expect(h.calls.filter(c => c.options?.method)).toHaveLength(0); expect(h.byId("knowledge-candidate-content").value).toBe("new draft during confirmation"); expect(h.page.isDirty()).toBe(true);
});
test("candidate programmatic edits during a command response are retained read-only", async () => {
  const pending = deferred<unknown>(); const h = await setup(async (path, options) => path.endsWith("/confirm") ? pending.promise : base(path, options));
  await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); h.button("确认生效 Decision").click(); await flush(); h.button("确认操作").click(); await flush();
  h.input("knowledge-candidate-content", "late draft"); pending.resolve({ ...candidate, status: "active", revision: 3 }); await flush();
  expect(h.byId("knowledge-candidate-content").value).toBe("late draft"); expect(h.byId("knowledge-candidate").querySelector("fieldset")?.disabled).toBe(true);
});
test("knowledge lazy load separates account catalog from explicitly selected session", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh();
  expect(h.page.node.textContent).toContain("账号可见"); expect(h.page.node.textContent).toContain("会话实例"); expect(h.page.node.textContent).toContain("12"); expect(h.page.node.textContent).not.toContain("SECRET");
  expect(h.byId("knowledge-query-kb").value).toBe(""); expect(h.byId("knowledge-installation").value).toBe(""); expect(h.calls.some(c => c.path.endsWith("/knowledge"))).toBe(false);
  await choose(h); expect(h.page.node.textContent).toContain(candidate.content); expect(h.page.node.textContent).toContain("build1");
});
test("knowledge query sends exact explicit options and safely renders complete markdown", async () => {
  const markdown = "<script>bad()</script> [link](javascript:bad)\n" + "evidence ".repeat(2000);
  const h = await setup(async (path, options) => path === "/knowloom/query" ? { ...options.body, markdown } : base(path, options)); await h.page.refresh();
  h.input("knowledge-query-question", " Why? "); h.button("执行查询").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("knowledge-query-kb", kb.kbId, "change"); h.input("knowledge-query-mode", "deep", "change"); h.input("knowledge-query-topK", "50");
  const retrieval = h.byId("knowledge-query-retrievalOnly"); retrieval.checked = false; retrieval.dispatch("change");
  expect(h.page.node.textContent).toContain("可能调用模型"); h.button("执行查询").click(); await flush();
  expect(h.calls.find(c => c.options?.method)).toEqual({ path: "/knowloom/query", options: { method: "POST", body: { question: "Why?", kb: kb.kbId, mode: "deep", topK: 50, retrievalOnly: false } } });
  expect(h.byId("knowledge-answer").textContent).toBe(markdown); expect(h.byId("knowledge-answer").querySelector("script")).toBeNull();
});
test("the account catalog renders one dense row per knowledge base", async () => {
  // One stacked card per KB wasted a screen each; the catalog is a table with
  // one row per KB and the release action inside the row.
  const h = await setup(); await h.page.refresh();
  const tbody = h.page.node.querySelectorAll("tbody")[0];
  expect(tbody?.children).toHaveLength(1);
  const cells = tbody!.children[0]!.children;
  expect(cells.map((td: TestNode) => td.textContent)).toEqual(["Handbook", "kb/a", "ready", "12", "docs", "可查询", "发布版本"]);
  expect(cells[6]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["发布版本"]);
  expect(h.page.node.textContent).not.toContain("篇文档");
  h.dispose();
});

test("real release selection and manual import post only label and releaseDir to explicit active instance", async () => {
  const h = await setup(); await h.page.refresh(); h.button("发布版本").click(); await flush();
  expect(h.calls.at(-1)?.path).toBe("/knowloom/releases?kbPath=%2Faccount%2Fprojects%2Fkb");
  h.input("knowledge-release", "/account/projects/kb/builds/one", "change"); await choose(h); h.button("导入静态副本").click(); await flush();
  h.input("knowledge-import-label", "Manual"); h.input("knowledge-import-releaseDir", "relative.zip"); h.button("确认导入").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("knowledge-import-releaseDir", "/account/projects/kb/builds/one"); h.button("确认导入").click(); await flush();
  expect(h.calls.find(c => c.options?.method)).toEqual({ path: "/installations/i%2Fa/knowledge/import", options: { method: "POST", body: { label: "Manual", releaseDir: "/account/projects/kb/builds/one" } } });
});
test("knowledge pending edits use CAS and actions require clear target confirmations", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush();
  h.input("knowledge-candidate-title", "Updated"); h.input("knowledge-candidate-content", "Full body"); h.button("保存候选").click(); await flush();
  expect(h.calls.find(c => c.options?.method)).toEqual({ path: "/installations/i%2Fa/knowledge/candidates/c%2Fa", options: { method: "PATCH", body: { expectedRevision: 2, title: "Updated", content: "Full body" } } });
  for (const label of ["确认生效 Decision", "拒绝 Decision", "停用 Release"]) {
    const before = h.calls.filter(c => c.options?.method).length; h.button(label).click(); await flush(); expect(h.document.body.textContent).toContain("team-a"); expect(h.calls.filter(c => c.options?.method)).toHaveLength(before);
    h.button("确认操作").click(); await flush();
  }
  const writes = h.calls.filter(c => c.options?.method); expect(writes.slice(1).map(c => c.path.split("/").at(-1))).toEqual(["confirm", "reject", "disable"]); expect(writes.at(-1)?.options.body).toEqual({ expectedRevision: 3 });
});
test("knowledge inactive instances and nonpending candidates are read only", async () => {
  const h = await setup(async (path, options) => path.endsWith("/knowledge") ? { ...knowledge(path.includes("other") ? "other" : inst.installationId), dynamicCandidates: [{ ...candidate, status: "active" }, { ...candidate, candidateId: "r", status: "rejected" }] } : base(path, options)); await h.page.refresh(); await choose(h);
  expect(h.page.node.querySelectorAll("button").some((n: any) => n.textContent.startsWith("编辑 "))).toBe(false);
  await choose(h, "other"); expect(h.page.node.textContent).toContain("只读"); expect(h.page.node.querySelectorAll("button").some((n: any) => n.textContent === "导入静态副本")).toBe(false);
});
test("knowledge conflict retains draft and cannot bypass acknowledgement by refresh or reselect", async () => {
  let revision = 2, writes = 0;
  const h = await setup(async (path, options) => { if (options?.method === "PATCH") { writes++; if (writes === 1) { revision = 3; throw { status: 409 }; } return { ...candidate, ...options.body, revision: 4 }; } if (path.endsWith("/knowledge")) return { ...knowledge(), dynamicCandidates: [{ ...candidate, revision }] }; return base(path, options); });
  await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); h.input("knowledge-candidate-content", "draft survives"); h.button("保存候选").click(); await flush();
  expect(h.byId("knowledge-candidate-content").value).toBe("draft survives"); await h.page.refresh(); h.button("保存候选").click(); await flush(); expect(writes).toBe(1);
  h.button("读取最新版本").click(); await flush(); expect(h.page.node.textContent).toContain("修订 3"); h.button("接受最新版本").click(); await flush(); h.button("保存候选").click(); await flush(); expect(writes).toBe(2); expect(h.calls.filter(c => c.options?.method).at(-1)?.options.body.expectedRevision).toBe(3);
});
test("knowledge scope changes erase private text and invalidate detached and late actions", async () => {
  const late = deferred<unknown>(); const h = await setup(async (path, options) => path.includes("/other/knowledge") ? late.promise : base(path, options)); await h.page.refresh(); await choose(h);
  const old = h.button("确认生效 Decision"); await choose(h, "other"); expect(h.page.node.textContent).not.toContain(candidate.content); const count = h.calls.length; old.click(); await flush(); expect(h.calls).toHaveLength(count);
  await choose(h); late.resolve({ ...knowledge("other"), dynamicCandidates: [{ ...candidate, content: "late OTHER private knowledge" }] }); await flush(); expect(h.byId("knowledge-installation").value).toBe(inst.installationId); expect(h.page.node.textContent).not.toContain("late OTHER private knowledge");
  const body = h.page.node; h.dispose(); expect(body.textContent).toBe("");
});
test("knowledge unknown catalog and query failures are not zero or success and redact endpoint errors", async () => {
  const h = await setup(async path => { if (path === "/installations") return []; throw new Error("https://user:SECRET@host/other/account"); }); await h.page.refresh();
  expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("SECRET"); expect(h.page.node.textContent).not.toContain("0 个知识库");
});
test("knowledge save-and-switch completes and erases detached private text", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); const privateNode = h.page.node.querySelectorAll("pre").find((n: any) => n.textContent === candidate.content);
  h.button("编辑 Decision").click(); await flush(); h.input("knowledge-candidate-content", "saved draft"); h.input("knowledge-installation", "other", "change"); await flush(); h.button("保存并离开").click(); await flush();
  expect(h.byId("knowledge-installation").value).toBe("other"); expect(h.page.node.textContent).toContain("只读"); expect(privateNode.textContent).toBe("");
});
test("detached knowledge conflict action cannot read after latest acceptance", async () => {
  const h = await setup(async (path, options) => { if (options?.method === "PATCH") throw { status: 409 }; return base(path, options); }); await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); h.button("保存候选").click(); await flush();
  const old = h.button("读取最新版本"); old.click(); await flush(); h.button("接受最新版本").click(); await flush(); const count = h.calls.length; old.click(); await flush(); expect(h.calls).toHaveLength(count);
});
test("knowledge query validates integer limits, uses retrieval-only and rejects malformed success", async () => {
  const h = await setup(async (path, options) => path === "/knowloom/query" ? {} : base(path, options)); await h.page.refresh(); h.input("knowledge-query-kb", kb.kbId, "change"); h.input("knowledge-query-question", "Q");
  for (const top of ["0", "51", "1.5"]) { h.input("knowledge-query-topK", top); h.button("执行查询").click(); await flush(); }
  expect(h.calls.filter(c => c.options?.method)).toHaveLength(0); h.input("knowledge-query-topK", ""); h.button("执行查询").click(); await flush();
  expect(h.calls.at(-1)?.options.body).toEqual({ kb: kb.kbId, question: "Q", mode: "fast", retrievalOnly: true }); expect(h.byId("knowledge-answer").textContent).toBe(""); expect(h.page.node.textContent).toContain("查询未完成");
});
test("accepting a now-active candidate retains a read-only draft without retry writes", async () => {
  let writes = 0;
  const h = await setup(async (path, options) => { if (options?.method === "PATCH") { writes++; throw { status: 409 }; } if (writes && path.endsWith("/knowledge")) return { ...knowledge(), dynamicCandidates: [{ ...candidate, status: "active", revision: 3 }] }; return base(path, options); });
  await h.page.refresh(); await choose(h); h.button("编辑 Decision").click(); await flush(); h.input("knowledge-candidate-content", "draft"); h.button("保存候选").click(); await flush(); h.button("读取最新版本").click(); await flush(); h.button("接受最新版本").click(); await flush();
  expect(h.byId("knowledge-candidate-content").value).toBe("draft"); expect(h.byId("knowledge-candidate").querySelector("fieldset")?.disabled).toBe(true); h.button("保存候选").click(); await flush(); expect(writes).toBe(1);
});
test("detached whole knowledge page cannot query or mutate without host disposal", async () => {
  const h = await setup(); await h.page.refresh(); h.input("knowledge-query-kb", kb.kbId, "change"); h.input("knowledge-query-question", "Q"); const submit = h.button("执行查询"); h.page.node.remove(); const count = h.calls.length; submit.click(); await flush(); expect(h.calls).toHaveLength(count);
});
test("late query and release results are discarded on account disposal", async () => {
  const pending = deferred<unknown>(); const h = await setup(async (path, options) => path === "/knowloom/query" || path.startsWith("/knowloom/releases") ? pending.promise : base(path, options)); await h.page.refresh();
  h.button("发布版本").click(); h.input("knowledge-query-kb", kb.kbId, "change"); h.input("knowledge-query-question", "Q"); h.button("执行查询").click(); await flush(); h.dispose(); pending.resolve({ kb: kb.kbId, question: "Q", markdown: "private result" }); await flush(); expect(h.page.node.textContent).toBe(""); expect(h.notices).toHaveLength(0);
});
