import { describe, test, expect } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
import { harness as appHarness, tick } from "./support/app-harness.ts";
const path = "./features/settings/index.ts";
const catalog = () => ({ providers: { private: { label: "私人", base_url: "https://model.test", api_format: "openai", credential_status: "available" }, shared: { label: "共享", shared: true, base_url: "", credential_status: "available" } }, catalog: { "private:m": { provider: "private", model: "upstream", label: "模型", api_format: "openai-responses", api_format_source: "probe", capabilities: ["vision", "tool_use"], coding_ready: true, context_window: 100000 }, "shared:m": { provider: "shared", model: "s", shared: true } } });
async function harness(extra?: (p: string, o: any) => unknown, operator = false) {
  return featureHarness(path, "createSettingsPage", async (p, o) => {
    const result = extra?.(p, o); if (result !== undefined) return result;
    if (p === "/models") return catalog();
    if (p === "/settings") return { schemaVersion: 1, webAccessEnabled: true, knowloomMcpUrl: "https://user:secret@knowledge.test/?token=secret", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000 };
    if (p === "/knowloom/status") return { endpoint: "https://user:secret@knowledge.test/?token=secret", reachable: true, serverName: "KnowLoom", serverVersion: "1.2", tools: ["search"], detail: "就绪" };
    return {};
  }, operator);
}
function modelButton(h: any, text: string) {
  const match = /^(编辑|测试|删除)模型 (.+)$/.exec(text)!;
  const row = h.page.node.querySelectorAll("tr").find((node: any) => node.dataset.modelId === match[2]);
  const action = row?.querySelectorAll("button").find((node: any) => node.textContent === match[1]);
  if (!action) throw Error("Missing model action " + text); return action;
}
/** 重新读取 is the refresh icon beside the title (spec §3), every other label is a real button. */
async function click(h: any, text: string) { (text === "重新读取" ? h.page.node.querySelector(".vl-refresh") : /^(编辑|测试|删除)模型 /.test(text) ? modelButton(h, text) : h.button(text)).click(); await flush(); }
/** Buttons inside one credential row (spec §5.3). */
const secretRow = (h: any, key: string) => h.page.node.querySelector(`[data-secret-row=${key}]`);
const secretButtons = (h: any, key: string) => secretRow(h, key).querySelectorAll("button").map((b: any) => b.textContent);
async function secretClick(h: any, key: string, label: string) { secretRow(h, key).querySelectorAll("button").find((b: any) => b.textContent === label).click(); await flush(); }
const drawerOf = (h: any) => h.document.body.querySelector(".vl-drawer");
async function confirm(h: any) { await click(h, "确认"); }
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);
const syncRows = [
  { model_id: "private:new", upstream_model: "new", label: "新模型", imported: true },
  { model_id: "private:existing", upstream_model: "existing", label: "已有模型", imported: false },
];
const syncPlan = (token = "a".repeat(64), providerId = "private") => ({ provider_id: providerId, status: "confirmation_required", sync_token: token, models: syncRows,
  missing_models: [{ model_id: "private:oldA", upstream_model: "old-a", label: "旧模型甲" }, { model_id: "private:oldB", upstream_model: "old-b", label: "旧模型乙" }], removed_model_ids: [] });
const syncResult = (removed: string[] = [], providerId = "private") => ({ provider_id: providerId, status: "synced", models: syncRows, missing_models: [], removed_model_ids: removed });
describe("正式设置页", () => {
  test("each model row visibly identifies its provider and shared source", async () => {
    const h = await harness(); await h.page.refresh();
    const rows = h.page.node.querySelectorAll("tr");
    const own = rows.find((node: import("./support/feature-harness.ts").TestNode) => node.dataset.modelId === "private:m")!;
    const shared = rows.find((node: import("./support/feature-harness.ts").TestNode) => node.dataset.modelId === "shared:m")!;
    expect(own.textContent).toContain("私人（private）");
    expect(shared.textContent).toContain("共享（shared）");
    expect(shared.textContent).toContain("平台共享");
    h.dispose();
  });
  test("model actions contain only edit, test and delete", async () => {
    const h = await harness(); await h.page.refresh();
    const row = h.page.node.querySelectorAll("tr").find((node: any) => node.dataset.modelId === "private:m");
    expect(row).toBeTruthy(); expect(row!.querySelectorAll("button").map((node: any) => node.textContent)).toEqual(["编辑", "测试", "删除"]);
    h.dispose();
  });
  test("probe opens a pending modal, shows its result and keeps a row state after closing", async () => {
    const pending = deferred();
    const h = await harness(p => p.endsWith("/test") ? pending.promise : undefined);
    await h.page.refresh();
    const row = () => h.page.node.querySelectorAll("tr").find((n: any) => n.dataset.modelId === "private:m")!;
    expect(row().textContent).toContain("未测试");
    await click(h, "测试模型 private:m"); await confirm(h);
    expect(h.page.node.querySelector("dialog")?.textContent).toContain("测试中");
    pending.resolve({ status: "ok", checks: { connectivity: "passed", streaming: "passed", tool_call: "passed", parallel_tools: "not_tested" }, sample: "pong" }); await flush();
    expect(h.page.node.querySelector("dialog")?.textContent).toContain("pong");
    expect(row().textContent).toContain("✓ 通过");
    await click(h, "关闭结果"); expect(h.page.node.querySelector("dialog")).toBeNull();
    expect(row().textContent).toContain("✓ 通过"); h.dispose();
  });
  test("persisted probe checks distinguish untested, passing and failed models", async () => {
    const data = catalog() as any;
    data.catalog["private:m"].capability_checks = { connectivity: "passed", streaming: "passed", tool_call: "passed", parallel_tools: "not_tested" };
    data.catalog["shared:m"].capability_checks = { connectivity: "passed", streaming: "failed", tool_call: "not_tested" };
    const h = await harness(p => p === "/models" ? data : undefined); await h.page.refresh();
    const rows = h.page.node.querySelectorAll("tr");
    expect(rows.find((n: any) => n.dataset.modelId === "private:m")?.textContent).toContain("✓ 通过");
    expect(rows.find((n: any) => n.dataset.modelId === "shared:m")?.textContent).toContain("✕ 失败"); h.dispose();
  });
  test("probe transport failure is visible in its modal without inventing a failed model result", async () => {
    const h = await harness(p => { if (p.endsWith("/test")) throw Error("offline"); });
    await h.page.refresh(); await click(h, "测试模型 private:m"); await confirm(h);
    expect(h.page.node.querySelector("dialog")?.textContent).toContain("结果未确认");
    expect(h.page.node.querySelectorAll("tr").find((n: any) => n.dataset.modelId === "private:m")?.textContent).toContain("未测试");
    h.dispose(); expect(h.page.node.querySelector("dialog")).toBeNull();
  });
  for (const failure of ["transport", "failed-result"]) test(`a ${failure} probe does not block another model or a manual retry`, async () => {
    let first = true;
    const h = await harness(p => {
      if (!p.endsWith("/test")) return;
      if (first) { first = false; if (failure === "transport") throw Error("offline"); return { status: "failed", checks: { connectivity: "failed" } }; }
      return { status: "ok", checks: { connectivity: "passed", streaming: "passed", tool_call: "passed" }, sample: "second model works" };
    });
    await h.page.refresh(); await click(h, "测试模型 private:m"); await confirm(h);
    expect(writes(h)).toHaveLength(1); await click(h, "关闭结果");
    await click(h, "测试模型 shared:m"); await confirm(h);
    expect(writes(h)).toHaveLength(2); expect(h.page.node.querySelector("dialog")?.textContent).toContain("second model works");
    await click(h, "关闭结果"); await click(h, "测试模型 private:m"); await confirm(h);
    expect(writes(h)).toHaveLength(3); expect(h.page.node.querySelector("dialog")?.textContent).toContain("second model works"); h.dispose();
  });
  test("probe reads the actual Runtime test envelope", async () => {
    const h = await harness(p => p.endsWith("/test") ? { test: { status: "ok", checks: { connectivity: "passed", streaming: "passed", tool_call: "passed" }, sample: "runtime pong" } } : undefined);
    await h.page.refresh(); await click(h, "测试模型 private:m"); await confirm(h);
    expect(h.page.node.querySelector("dialog")?.textContent).toContain("runtime pong");
    expect(h.page.node.querySelectorAll("tr").find((n: any) => n.dataset.modelId === "private:m")?.textContent).toContain("✓ 通过"); h.dispose();
  });
  test("refresh provider models fetches upstream and retains old entries unless explicitly removed", async () => {
    const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? syncResult() : syncPlan() : undefined);
    await h.page.refresh();
    expect(h.page.node.textContent).not.toContain("刷新模型列表 shared");
    await click(h, "刷新模型列表 private");
    expect(writes(h).at(-1).options.body).toEqual({ refresh: true });
    expect(h.page.node.textContent).toContain("旧模型甲");
    await click(h, "保留全部旧模型并同步"); await confirm(h);
    expect(writes(h).at(-1).options.body).toEqual({ refresh: false, syncToken: "a".repeat(64), deleteModelIds: [] });
    h.dispose();
  });

  test("saved capabilities survive reloading and reopening the personal model editor", async () => {
    const data = catalog();
    const h = await harness((p, o) => {
      if (p === "/models") return data;
      if (p === "/models/private%3Am" && o?.method === "PUT") {
        data.catalog["private:m"].capabilities = o.body.capabilities;
        return {};
      }
    });
    await h.page.refresh(); await click(h, "编辑模型 private:m");
    h.byId("model-capabilities-reasoning").checked = true;
    h.byId("model-capabilities-reasoning").dispatch("change");
    await click(h, "保存"); await h.page.refresh(); await click(h, "编辑模型 private:m");
    expect(h.byId("model-capabilities-reasoning").checked).toBe(true);
    expect(h.byId("model-capabilities-vision").checked).toBe(true);
    expect(h.byId("model-capabilities-tool_use").checked).toBe(true);
    h.dispose();
  });

  test("model capabilities can be selected and cleared in the dropdown", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑模型 private:m");
    expect(h.byId("model-capabilities-tool_use").checked).toBe(true);
    expect(h.byId("model-capabilities-vision").checked).toBe(true);
    h.byId("model-capabilities-streaming").checked = true; h.byId("model-capabilities-streaming").dispatch("change");
    expect(h.page.isDirty()).toBe(true); await click(h, "保存");
    expect(writes(h).at(-1).options.body.capabilities).toEqual(["streaming", "tool_use", "vision"]);
    await click(h, "编辑模型 private:m");
    for (const key of ["vision", "tool_use"]) { h.byId("model-capabilities-" + key).checked = false; h.byId("model-capabilities-" + key).dispatch("change"); }
    await click(h, "保存"); expect(writes(h).at(-1).options.body.capabilities).toEqual([]);
    h.dispose();
  });

  test("beforeLeave settles true when a pending scoped dialog rejects after settings disposal", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑供应商 private");
    const secret = h.input("provider-apiKey", "old-secret"), label = h.input("provider-label", "old-draft");
    const ask = h.context.dialogs.ask;
    // Match app.ts's actual feature context: reset resolves the native dialog,
    // but the post-await scope guard rejects instead of returning its fallback.
    h.context.dialogs.ask = async (...args: any[]) => {
      h.context.guard(); const answer = await ask(...args); h.context.guard(); return answer;
    };
    const leave = h.page.beforeLeave().then((value: boolean) => ({ value }), (error: unknown) => ({ error }));
    await flush(); expect(h.document.body.querySelector("dialog")).not.toBeNull();
    h.dispose(); expect(secret.value).toBe(""); expect(label.value).toBe("");
    expect(await leave).toEqual({ value: true });
    expect(h.page.isBusy()).toBe(false); expect(h.page.node.textContent).toBe(""); expect(writes(h)).toEqual([]);
  });

  for (const action of ["我的账号", "网页搜索"]) test(`settings reset during ${action} dirty question cannot leak a scoped rejection or mutate the new session`, async () => {
    // Real shell navigation / category transition and the actual scoped dialogs,
    // not the feature harness's unguarded fallback-only reset behavior.
    const h = await appHarness({ catalog: catalog() }); await h.login();
    h.menuButton("设置").click(); await tick();
    h.button("编辑供应商 private").click(); await tick();
    const act = () => action === "我的账号" ? h.menuButton(action) : h.button(action);
    const secret = h.input("provider-apiKey", "old-secret"), label = h.input("provider-label", "keep-while-live");
    act().click(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#settings"); expect(h.byId("provider-label")).toBe(label);
    expect(label.value).toBe("keep-while-live"); expect(secret.value).toBe("old-secret");
    const before = h.calls.length;
    act().click(); await tick(); const question = h.document.body.querySelector("dialog")!;
    expect(question).toBeTruthy();
    h.store.set("voxloom.console.logout-epoch", "settings-reset"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    expect(secret.value).toBe(""); expect(label.value).toBe(""); expect(h.document.body.querySelector("dialog")).toBeNull();
    expect(h.document.getElementById("provider")).toBeNull(); expect(h.calls.length).toBe(before);
    await h.login(); question.dispatch("close"); await tick();
    expect(h.location.hash).toBe("#agents/agent_fake_one/edit"); expect(h.calls.some(call => call.init.method === "PUT")).toBe(false);
    expect(h.calls.some(call => call.path.endsWith("/settings") || call.path.endsWith("/integrations"))).toBe(false);
    h.menuButton("设置").click(); await tick();
    h.button("编辑供应商 private").click(); await tick();
    expect(h.byId("provider-label").value).toBe("私人"); expect(h.byId("provider-apiKey").value).toBe("");
  });

  for (const operator of [false, true]) test(`settings has exactly three tabs and a header refresh; identity lives in the avatar menu (operator=${operator})`, async () => {
    const h = await harness(undefined, operator); await h.page.refresh();
    expect(h.page.node.textContent).not.toContain("个人集成");
    // R9: a participant's tabs are 模型 / 联网搜索 / 帐号与密码; the platform parameters are the operator's 运行设置 tab.
    expect(h.page.node.textContent).toContain(operator ? "平台模型目录、运行参数与集成" : "模型、联网搜索密钥与帐号");
    expect(() => h.button("个人集成")).toThrow(); expect(h.page.node.querySelector("#integrations")).toBeNull();
    expect(() => h.button("我的账号")).toThrow();
    const tabs = h.page.node.querySelector(".vs-tabs");
    expect(tabs.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(operator ? ["模型与供应商", "运行设置", "网页访问"] : ["模型与供应商", "网页搜索", "帐号与密码"]);
    expect(tabs.querySelectorAll("button").map((b: any) => b.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    const head = h.page.node.querySelectorAll("header")[0]!;
    expect(head.querySelectorAll("button").map((b: any) => b.textContent)).not.toContain("重新读取");
    expect(head.querySelector(".vl-refresh")).not.toBeNull();
    await click(h, "编辑供应商 private"); const draft = h.input("provider-label", "keep until host asks");
    await click(h, "重新读取"); await click(h, "继续编辑");
    expect(h.navigations).toEqual([]); expect(h.byId("provider-label")).toBe(draft); expect(h.page.isDirty()).toBe(true);
    h.dispose();
  });
  test("the model catalog takes the full width and add / edit forms open in a drawer", async () => {
    const h = await harness(); await h.page.refresh();
    const table = h.page.node.querySelector(".model-catalog");
    expect(table).not.toBeNull(); expect(table.className).toContain("model-table");
    expect(table.parentNode.className).toContain("model-catalog-wrap");
    expect(drawerOf(h)).toBeNull(); expect(h.document.getElementById("provider")).toBeNull();
    await click(h, "添加供应商");
    expect(drawerOf(h)).not.toBeNull(); expect(drawerOf(h).querySelector("#provider")).not.toBeNull();
    expect(h.page.node.querySelector("#provider")).toBeNull();
    h.dispose();
  });
  test("closing a clean drawer drops the form; a dirty drawer asks first", async () => {
    const h = await harness(); await h.page.refresh();
    await click(h, "添加供应商"); expect(h.page.isDirty()).toBe(false);
    const close = drawerOf(h).querySelectorAll("button").find((b: any) => b.getAttribute("aria-label") === "关闭"); close.click(); await flush();
    expect(drawerOf(h)).toBeNull(); expect(h.document.getElementById("provider")).toBeNull();
    await click(h, "添加供应商"); h.input("provider-providerId", "draft");
    drawerOf(h).querySelectorAll("button").find((b: any) => b.getAttribute("aria-label") === "关闭").click(); await flush();
    expect(h.document.body.querySelector("dialog")!.textContent).toContain("未保存"); await click(h, "继续编辑");
    expect(drawerOf(h)).not.toBeNull(); expect(h.byId("provider-providerId").value).toBe("draft");
    drawerOf(h).querySelectorAll("button").find((b: any) => b.getAttribute("aria-label") === "关闭").click(); await flush(); await click(h, "放弃并离开");
    expect(drawerOf(h)).toBeNull(); expect(h.page.isDirty()).toBe(false); expect(writes(h)).toEqual([]);
    h.dispose();
  });
  // Legacy admin-service:19 and account-ui:171: select the live form option
  // and assert its request, rather than searching generated script strings.
  for (const editing of [false, true]) test(`OpenAI Responses provider ${editing ? "edit" : "creation"} submits the explicitly selected API format`, async () => {
    const h = await harness(); await h.page.refresh(); await click(h, editing ? "编辑供应商 private" : "添加供应商");
    const format = h.byId("provider-apiFormat");
    expect(format.options.find(option => option.value === "openai-responses")?.textContent).toBe("OpenAI Responses");
    expect(h.byId("provider-apiKey")).toHaveProperty("required", false); expect(h.byId("provider-apiKey").value).toBe("");
    if (!editing) h.input("provider-providerId", "keyless");
    h.input("provider-label", "Responses provider"); h.input("provider-baseUrl", "http://127.0.0.1:8000/v1"); h.input("provider-apiFormat", "openai-responses", "change");
    expect(writes(h)).toHaveLength(0); await click(h, "保存");
    expect(writes(h)).toEqual([{ path: "/models/providers/" + (editing ? "private" : "keyless"), options: { method: "PUT", body: { label: "Responses provider", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", apiFormat: "openai-responses" } } }]);
    expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  for (const editing of [false, true]) test(`OpenAI Responses model ${editing ? "edit" : "creation"} sends a format override only after selection`, async () => {
    const h = await harness(); await h.page.refresh(); await click(h, editing ? "编辑模型 private:m" : "添加模型");
    expect(h.byId("model-apiFormat").value).toBe("");
    expect(h.byId("model-apiFormat").options.find(option => option.value === "openai-responses")?.textContent).toBe("OpenAI Responses");
    if (!editing) { h.input("model-modelId", "private:responses"); h.input("model-providerId", "private", "change"); h.input("model-upstreamModel", "responses-model"); }
    h.input("model-label", "Responses model"); h.input("model-apiFormat", "openai-responses", "change");
    expect(writes(h)).toHaveLength(0); await click(h, "保存");
    expect(writes(h)).toEqual([{ path: editing ? "/models/private%3Am" : "/models/private%3Aresponses", options: { method: "PUT", body: {
      providerId: "private", upstreamModel: editing ? "upstream" : "responses-model", label: "Responses model", apiFormat: "openai-responses", capabilities: editing ? ["vision", "tool_use"] : ["text_generation", "streaming", "tool_use"],
    } } }]);
    expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  for (const [credential, expected] of [["not_configured", "未设置 API Key"], ["available", "凭据已配置"], ["missing", "凭据缺失"]] as const) test(`provider ${credential} has distinct credential health and a blank optional secret editor`, async () => {
    const h = await harness(p => p === "/models" ? { providers: { local: { label: "Local", base_url: "http://127.0.0.1:8000/v1", api_format: "openai", credential_status: credential } }, catalog: {} } : undefined);
    await h.page.refresh();
    const row = h.page.node.querySelector("table").querySelectorAll("tr")[1];
    expect(row.children[2].textContent).toBe(expected);
    if (credential !== "missing") { expect(row.textContent).not.toContain("凭据缺失"); expect(row.className).not.toMatch(/degraded|error|warning/); }
    expect(writes(h)).toHaveLength(0); await click(h, "编辑供应商 local");
    expect(h.byId("provider-apiKey")).toHaveProperty("required", false); expect(h.byId("provider-apiKey").type).toBe("password"); expect(h.byId("provider-apiKey").value).toBe("");
    h.input("provider-label", "Local renamed"); await click(h, "保存");
    expect(writes(h)).toEqual([{ path: "/models/providers/local", options: { method: "PUT", body: { label: "Local renamed", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", apiFormat: "openai" } } }]);
    h.dispose();
  });
  test("import preview reports proposed additions and missing models without authorizing synchronization", async () => {
    const plan = syncPlan(); const h = await harness(p => p.endsWith("/import") ? plan : undefined);
    await h.page.refresh(); await click(h, "导入模型 private");
    expect(writes(h)).toEqual([{ path: "/models/providers/private/import", options: { method: "POST", body: { refresh: false } } }]);
    expect(h.page.node.textContent).toContain("待确认"); expect(h.page.node.textContent).toContain("拟新增 1");
    expect(h.page.node.textContent).toContain("private:oldA"); expect(h.page.node.textContent).toContain("old-b");
    expect(h.page.node.textContent).not.toContain("已导入"); expect(h.page.node.textContent).not.toContain(plan.sync_token);
    expect(h.byId("import-missing-0").checked).toBe(false); expect(h.byId("import-missing-1").checked).toBe(false);
    expect(h.button("删除所选旧模型并同步").disabled).toBe(true);
    expect(h.calls.filter(c => c.path === "/models")).toHaveLength(1); h.dispose();
  });
  test("keeping all missing models sends an explicit empty deletion set and reports only synced counts", async () => {
    const plan = syncPlan(); const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? syncResult() : plan : undefined);
    await h.page.refresh(); await click(h, "导入模型 private");
    const selected = h.byId("import-missing-0"); selected.checked = true; selected.dispatch("change");
    await click(h, "保留全部旧模型并同步"); expect(writes(h)).toHaveLength(1);
    expect(h.document.body.querySelector("dialog")?.textContent).toContain("保留全部旧模型"); await confirm(h);
    expect(writes(h)[1]).toEqual({ path: "/models/providers/private/import", options: { method: "POST", body: { refresh: false, syncToken: plan.sync_token, deleteModelIds: [] } } });
    expect(h.page.node.textContent).toContain("已导入 1"); expect(h.page.node.textContent).toContain("已有 1"); expect(h.page.node.textContent).toContain("已移除 0");
    expect(h.page.node.textContent).not.toContain(plan.sync_token); h.dispose();
  });
  test("deleting a missing subset requires impact confirmation and freezes the reviewed IDs", async () => {
    const plan = syncPlan(); const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? syncResult(o.body.deleteModelIds) : plan : undefined);
    await h.page.refresh(); await click(h, "导入模型 private");
    const selected = h.byId("import-missing-1"); selected.checked = true; selected.dispatch("change");
    await click(h, "删除所选旧模型并同步"); expect(writes(h)).toHaveLength(1);
    const question = h.document.body.querySelector("dialog")!.textContent;
    expect(question).toContain("private:oldB"); expect(question).not.toContain("private:oldA"); expect(question).toContain("Agent");
    selected.checked = false; selected.dispatch("change");
    await confirm(h); expect(writes(h)[1].options.body).toEqual({ refresh: false, syncToken: plan.sync_token, deleteModelIds: ["private:oldB"] });
    expect(h.page.node.textContent).toContain("已移除 1"); expect(h.page.node.textContent).toContain("private:oldB"); h.dispose();
  });
  test("cancelled import confirmation does not synchronize and can be explicitly confirmed later", async () => {
    const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? syncResult() : syncPlan() : undefined);
    await h.page.refresh(); await click(h, "导入模型 private"); await click(h, "保留全部旧模型并同步"); await click(h, "取消");
    expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).not.toContain("已导入");
    await click(h, "保留全部旧模型并同步"); await confirm(h); expect(writes(h)).toHaveLength(2); h.dispose();
  });
  test("old import controls cannot act after changing target category refreshing closing or leaving", async () => {
    for (const next of ["编辑供应商 private", "编辑模型 private:m", "网页搜索", "重新读取", "关闭结果", "leave", "dispose", "account"]) {
      const h = await harness(p => p.endsWith("/import") ? syncPlan() : undefined);
      await h.page.refresh(); await click(h, "导入模型 private"); const stale = h.button("保留全部旧模型并同步");
      if (next === "leave") expect(await h.page.beforeLeave()).toBe(true);
      else if (next === "dispose") h.dispose();
      else if (next === "account") h.context.session.user.userId = "another-account";
      else await click(h, next);
      stale.dispatch("click"); await flush();
      expect(writes(h)).toHaveLength(1); expect(h.document.body.querySelector("dialog") === null).toBe(true); h.dispose();
    }
  });
  test("a replacement import report invalidates the previous digest even for the same provider", async () => {
    let previews = 0; const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? syncResult() : syncPlan((++previews === 1 ? "a" : "b").repeat(64)) : undefined);
    await h.page.refresh(); await click(h, "导入模型 private"); const stale = h.button("保留全部旧模型并同步");
    await click(h, "导入模型 private"); stale.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(2);
    expect(h.document.body.querySelector("dialog") === null).toBe(true);
    await click(h, "保留全部旧模型并同步"); await confirm(h); expect(writes(h)[2].options.body.syncToken).toBe("b".repeat(64)); h.dispose();
  });
  test("switching provider invalidates the old plan and encodes the new captured provider ID", async () => {
    const id = "other:provider", token = "b".repeat(64);
    const h = await harness((p, o) => {
      if (p === "/models") { const value = catalog(); return { ...value, providers: { ...value.providers, [id]: value.providers.private } }; }
      if (p === "/models/providers/private/import") return syncPlan();
      if (p === "/models/providers/other%3Aprovider/import") return o?.body.syncToken ? syncResult([], id) : syncPlan(token, id);
      return undefined;
    });
    await h.page.refresh(); await click(h, "导入模型 private"); const stale = h.button("保留全部旧模型并同步");
    await click(h, "导入模型 " + id); stale.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(2);
    await click(h, "保留全部旧模型并同步"); expect(h.document.body.querySelector("dialog")!.textContent).toContain(id); await confirm(h);
    expect(writes(h)[2]).toEqual({ path: "/models/providers/other%3Aprovider/import", options: { method: "POST", body: { refresh: false, syncToken: token, deleteModelIds: [] } } }); h.dispose();
  });
  test("a non-synced decision response consumes the plan and never automatically confirms again", async () => {
    for (const result of [{ ...syncResult(), status: "unknown" }, syncPlan("b".repeat(64)), syncResult([], "other-provider")]) {
      const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? result : syncPlan() : undefined);
      await h.page.refresh(); await click(h, "导入模型 private"); const stale = h.button("保留全部旧模型并同步");
      await click(h, "保留全部旧模型并同步"); await confirm(h);
      expect(h.page.node.textContent).toContain("未明确确认"); expect(h.page.node.textContent).not.toContain("已导入");
      expect(() => h.button("保留全部旧模型并同步")).toThrow(); stale.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
    }
  });
  test("a late preview cannot restore controls after account disposal", async () => {
    const gate = deferred<unknown>(); const h = await harness(p => p.endsWith("/import") ? gate.promise : undefined);
    await h.page.refresh(); await click(h, "导入模型 private"); h.dispose(); gate.resolve(syncPlan()); await flush();
    expect(h.page.node.textContent).toBe(""); expect(writes(h)).toHaveLength(1); expect(h.calls.filter(c => c.path === "/models")).toHaveLength(1);
  });
  test("closing a report during its confirmation invalidates the queued synchronization", async () => {
    const h = await harness(p => p.endsWith("/import") ? syncPlan() : undefined); await h.page.refresh(); await click(h, "导入模型 private");
    await click(h, "保留全部旧模型并同步"); const staleConfirm = h.button("确认"); await click(h, "关闭结果"); staleConfirm.click(); await flush();
    expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("invalid provider digest or missing-model identity cannot authorize an import decision", async () => {
    const invalid = [
      { ...syncPlan(), provider_id: "other-provider" }, { ...syncPlan(), sync_token: undefined }, { ...syncPlan(), sync_token: "bad" },
      { ...syncPlan(), sync_token: "A".repeat(64) }, { ...syncPlan(), missing_models: [{ model_id: "", upstream_model: "bad", label: "坏条目" }] },
      { ...syncPlan(), missing_models: [syncPlan().missing_models[0], syncPlan().missing_models[0]] },
    ];
    for (const result of invalid) {
      const h = await harness(p => p.endsWith("/import") ? result : undefined); await h.page.refresh(); await click(h, "导入模型 private");
      expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).not.toContain("已导入");
      expect(() => h.button("保留全部旧模型并同步")).toThrow(); expect(() => h.button("删除所选旧模型并同步")).toThrow(); h.dispose();
    }
  });
  test("unknown missing or failed import status is not presented as success", async () => {
    for (const result of [{ models: syncRows }, { ...syncResult(), status: "unknown" }, { ...syncResult(), status: "failed" }, { ...syncResult(), provider_id: "other-provider" }]) {
      const h = await harness(p => p.endsWith("/import") ? result : undefined); await h.page.refresh(); await click(h, "导入模型 private");
      expect(h.page.node.textContent).not.toContain("已导入"); expect(h.page.node.textContent).toContain("未明确确认");
      expect(() => h.button("保留全部旧模型并同步")).toThrow(); expect(writes(h)).toHaveLength(1); h.dispose();
    }
  });
  test("failed or stale decisions are consumed without automatic replay and require a fresh plan", async () => {
    let previews = 0, attempts = 0; const h = await harness((p, o) => {
      if (!p.endsWith("/import")) return undefined;
      if (!o?.body.syncToken) return syncPlan((++previews === 1 ? "a" : "b").repeat(64));
      if (++attempts === 1) return Promise.reject(new Error("stale digest " + o.body.syncToken));
      return syncResult();
    });
    await h.page.refresh(); await click(h, "导入模型 private"); const stale = h.button("保留全部旧模型并同步");
    await click(h, "保留全部旧模型并同步"); await confirm(h); expect(writes(h)).toHaveLength(2);
    expect(h.page.node.textContent).not.toContain("a".repeat(64)); expect(h.page.node.textContent).toContain("重新导入");
    stale.dispatch("click"); await flush(); expect(writes(h)).toHaveLength(2);
    await click(h, "重新生成导入计划"); expect(writes(h)[2].options.body).toEqual({ refresh: false });
    await click(h, "保留全部旧模型并同步"); await confirm(h); expect(writes(h)[3].options.body.syncToken).toBe("b".repeat(64)); h.dispose();
  });
  test("closing an in-flight synchronization report suppresses its late result in the same scope", async () => {
    const gate = deferred<unknown>(); const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? gate.promise : syncPlan() : undefined);
    await h.page.refresh(); await click(h, "导入模型 private"); await click(h, "保留全部旧模型并同步"); await confirm(h);
    await click(h, "关闭结果"); gate.resolve(syncResult()); await flush();
    expect(h.page.node.textContent).not.toContain("同步完成"); expect(h.page.node.textContent).not.toContain("已导入");
    expect(h.calls.filter(c => c.path === "/models")).toHaveLength(1); expect(writes(h)).toHaveLength(2); h.dispose();
  });
  test("late synchronization completion cannot restore a disposed report or reread another scope", async () => {
    const gate = deferred<unknown>(); const h = await harness((p, o) => p.endsWith("/import") ? o?.body.syncToken ? gate.promise : syncPlan() : undefined);
    await h.page.refresh(); await click(h, "导入模型 private"); await click(h, "保留全部旧模型并同步"); await confirm(h);
    expect(h.page.isBusy()).toBe(true); h.dispose(); gate.resolve(syncResult()); await flush();
    expect(h.page.node.textContent).toBe(""); expect(h.calls.filter(c => c.path === "/models")).toHaveLength(1);
  });
  test("save-and-leave refuses a disappeared provider without changing normal edit or explicit creation", async () => {
    for (const removed of [true, false]) {
      let saved = false;
      const h = await harness((path, options) => {
        if (options?.method) { saved = true; return {}; }
        if (path !== "/models") return undefined;
        const value = catalog();
        return saved && removed ? { ...value, providers: { shared: value.providers.shared } } : value;
      });
      await h.page.refresh(); await click(h, "编辑模型 private:m"); h.input("model-label", "保存模型标签");
      await click(h, "编辑供应商 private"); await click(h, "保存并离开");
      expect(writes(h)).toHaveLength(1); expect(writes(h)[0].path).toBe("/models/private%3Am");
      if (removed) {
        expect(h.page.node.querySelector("form") === null).toBe(true);
        expect(h.page.node.textContent).toContain("目标已变化");
        expect(h.page.node.textContent).toContain("重新读取");
        await click(h, "添加供应商"); expect(h.byId("provider-providerId").value).toBe("");
      } else {
        expect(h.byId("provider-providerId").value).toBe("private");
        expect(h.byId("provider-providerId").disabled).toBe(true);
        expect(h.byId("provider-label").value).toBe("私人");
      }
      expect(writes(h)).toHaveLength(1); h.dispose();
    }
  });
  test("save-and-leave refuses a disappeared model without changing normal edit or explicit creation", async () => {
    for (const removed of [true, false]) {
      let saved = false;
      const h = await harness((path, options) => {
        if (options?.method) { saved = true; return {}; }
        if (path !== "/models") return undefined;
        const value = catalog();
        return saved && removed ? { ...value, catalog: { "shared:m": value.catalog["shared:m"] } } : value;
      });
      await h.page.refresh(); await click(h, "编辑供应商 private"); h.input("provider-label", "保存供应商名称");
      await click(h, "编辑模型 private:m"); await click(h, "保存并离开");
      expect(writes(h)).toHaveLength(1); expect(writes(h)[0].path).toBe("/models/providers/private");
      if (removed) {
        expect(h.page.node.querySelector("form") === null).toBe(true);
        expect(h.page.node.textContent).toContain("目标已变化");
        expect(h.page.node.textContent).toContain("重新读取");
        await click(h, "添加模型"); expect(h.byId("model-modelId").value).toBe("");
      } else {
        expect(h.byId("model-modelId").value).toBe("private:m");
        expect(h.byId("model-modelId").disabled).toBe(true);
        expect(h.byId("model-upstreamModel").value).toBe("upstream");
      }
      expect(writes(h)).toHaveLength(1); h.dispose();
    }
  });
  test("save-and-leave completes provider save before changing category", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑供应商 private"); h.input("provider-label", "已保存名称"); await click(h, "网页搜索"); await click(h, "保存并离开"); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("Exa API Key"); h.dispose();
  });
  test("forged shared IDs cannot convert platform objects into private entries", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await click(h, "添加供应商"); h.input("provider-providerId", "shared"); h.input("provider-apiKey", "do-not-send"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); await click(h, "添加模型"); await click(h, "放弃并离开"); h.input("model-modelId", "shared:m"); h.input("model-providerId", "private", "change"); h.input("model-upstreamModel", "upstream"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); h.dispose();
  });
  test("initial read failure is local, stale reads never restore disposed page", async () => {
    const gate = deferred<unknown>(); const h = await harness(p => p === "/models" ? gate.promise : undefined); const pending = h.page.refresh(); expect(h.page.isBusy()).toBe(true); h.dispose(); gate.resolve(catalog()); await pending; expect(h.page.node.textContent).toBe("");
    const failed = await harness(p => p === "/models" ? Promise.reject(new Error("secret")) : undefined); await failed.page.refresh(); expect(failed.page.node.textContent).toContain("读取失败"); expect(failed.page.node.textContent).not.toContain("secret"); failed.dispose();
  });
  test("status details redact authenticated endpoint while retaining the actual failure", async () => {
    const h = await harness(p => p === "/knowloom/status" ? { endpoint: "https://user:credential@k.test/?token=secret", reachable: false, detail: "连接失败 https://user:credential@k.test/?token=secret" } : undefined, true); await h.page.refresh(); await click(h, "运行设置"); expect(h.page.node.textContent).toContain("连接失败"); expect(h.page.node.textContent).not.toContain("credential"); expect(h.page.node.textContent).not.toContain("token=secret"); h.dispose();
  });
  test("label-only edit explicitly preserves an empty capability array without overwriting learned metadata", async () => {
    const h = await harness(p => {
      if (p !== "/models") return undefined;
      const value = catalog(); value.catalog["private:m"].capabilities = []; return value;
    });
    await h.page.refresh(); await click(h, "编辑模型 private:m");
    expect(h.byId("model-apiFormat").value).toBe("");
    h.input("model-label", "新标签"); await click(h, "保存");
    expect(writes(h)).toHaveLength(1);
    expect(writes(h)[0]).toEqual({ path: "/models/private%3Am", options: { method: "PUT", body: {
      providerId: "private", upstreamModel: "upstream", label: "新标签", capabilities: [],
    } } });
    expect(h.page.isDirty()).toBe(false);
    h.dispose();
  });
  test("label-only edit seeds missing capabilities with the editable text defaults", async () => {
    const h = await harness(p => {
      if (p !== "/models") return undefined;
      const value = catalog(); const { capabilities: _capabilities, ...model } = value.catalog["private:m"];
      return { ...value, catalog: { ...value.catalog, "private:m": model } };
    });
    await h.page.refresh(); await click(h, "编辑模型 private:m"); h.input("model-label", "无能力字段的标签更新"); await click(h, "保存");
    expect(writes(h)).toHaveLength(1);
    expect(writes(h)[0]).toEqual({ path: "/models/private%3Am", options: { method: "PUT", body: {
      providerId: "private", upstreamModel: "upstream", label: "无能力字段的标签更新", capabilities: ["text_generation", "streaming", "tool_use"],
    } } });
    h.dispose();
  });
  test("import report survives a failed post-action reread without implying all imported", async () => {
    let reads = 0; const h = await harness((p) => p.endsWith("/import") ? syncResult() : p === "/models" && ++reads > 1 ? Promise.reject(new Error("read failure")) : undefined); await h.page.refresh(); await click(h, "导入模型 private"); expect(h.page.node.textContent).toContain("已有 1"); expect(h.page.node.textContent).toContain("重新读取失败"); expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("lazy refresh and shared controls cannot mutate even for operator", async () => {
    const h = await harness(undefined, true); expect(h.calls).toHaveLength(0); await h.page.refresh();
    expect(h.page.node.textContent).toContain("平台共享"); expect(h.page.node.textContent).toContain("凭据已配置");
    expect(() => h.button("编辑供应商 shared")).toThrow(); expect(() => modelButton(h, "删除模型 shared:m")).toThrow();
    expect(() => h.button("导入模型 shared")).toThrow(); expect(() => h.button("发现模型 shared")).toThrow();
    expect(() => h.button("个人集成")).toThrow(); expect(h.calls.some(c => c.path === "/integrations")).toBe(false); h.dispose();
  });
  test("managed platform models expose the source editor instead of blocked legacy actions", async () => {
    const h = await harness(p => p === "/models" ? { ...catalog(), modelSync: { state: "applied", desiredRevision: "sha256:managed", appliedRevision: "sha256:managed" } } : p === "/provisions" ? { revision: 1, providers: [] } : undefined, true);
    await h.page.refresh();
    expect(h.page.node.querySelector(".provider-workspace")).toBeTruthy();
    await click(h, "添加供应商");
    expect(h.document.body.textContent).toContain("上游地址");
    expect(h.navigations).toEqual([]);
    expect(drawerOf(h)).toBeNull();
    expect(writes(h)).toHaveLength(0);
    h.dispose();
  });
  test("a stale provider editor shows the managed-by-provisions rejection instead of a generic save failure", async () => {
    let h!: Awaited<ReturnType<typeof harness>>;
    h = await harness(p => p === "/models/providers/new" ? Promise.reject(new h.window.testApiError(409, "platform_models_managed_by_provisions", "请在平台模型供给中管理该配置。")) : undefined, true);
    await h.page.refresh(); await click(h, "添加供应商"); h.input("provider-providerId", "new"); await click(h, "保存");
    expect(drawerOf(h).textContent).toContain("请在平台模型供给中管理该配置。");
    expect(drawerOf(h).textContent).not.toContain("保存未完成");
    expect(h.page.node.textContent).not.toContain("操作结果未确认");
    h.dispose();
  });
  test("provider create/update/discover/import/delete use exact payloads and real reports", async () => {
    const h = await harness((p) => p.endsWith("/discover") ? { models: [{ label: "发现模型", upstream_model: "found" }] } : p.endsWith("/import") ? syncResult() : undefined);
    await h.page.refresh(); await click(h, "添加供应商"); h.input("provider-providerId", "new:provider"); h.input("provider-label", "新增"); await click(h, "保存");
    expect(writes(h)[0]).toEqual({ path: "/models/providers/new%3Aprovider", options: { method: "PUT", body: { label: "新增", baseUrl: "", apiKey: "", apiFormat: "openai" } } });
    await click(h, "编辑供应商 private"); expect(h.byId("provider-apiKey").value).toBe(""); h.input("provider-label", "改名"); await click(h, "保存"); expect(writes(h)[1].options.body.apiKey).toBe("");
    await click(h, "发现模型 private"); expect(h.page.node.textContent).toContain("found");
    await click(h, "导入模型 private"); expect(h.page.node.textContent).toContain("已导入 1"); expect(h.page.node.textContent).toContain("已有 1"); expect(writes(h).at(-1).options.body).toEqual({ refresh: false });
    await click(h, "删除供应商 private"); expect(h.document.body.textContent).toContain("名下模型和凭据"); await confirm(h); expect(writes(h).at(-1).path).toBe("/models/providers/private/delete"); h.dispose();
  });
  test("model requires explicit provider, preserves capabilities and omits automatic format", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加模型"); expect(h.byId("model-providerId").value).toBe(""); h.input("model-modelId", "new:m"); h.input("model-upstreamModel", "m"); await click(h, "保存"); expect(writes(h)).toHaveLength(0);
    h.input("model-providerId", "private", "change"); await click(h, "保存"); expect(writes(h)[0].path).toBe("/models/new%3Am");
    await click(h, "编辑模型 private:m"); h.input("model-label", "新标签"); await click(h, "保存"); expect(writes(h).at(-1).options.body).toEqual({ providerId: "private", upstreamModel: "upstream", label: "新标签", capabilities: ["vision", "tool_use"] });
    await click(h, "删除模型 private:m"); await confirm(h); expect(writes(h).at(-1).path).toBe("/models/private%3Am/delete"); h.dispose();
  });
  test("a rejected model save shows the reason and can be corrected without reloading", async () => {
    let h!: Awaited<ReturnType<typeof harness>>;
    let rejected = true;
    h = await harness(p => p === "/models/private%3Am" && rejected
      ? Promise.reject(new h.window.testApiError(400, "model_provider_missing", "供应商已不存在，请重新选择供应商。"))
      : undefined);
    await h.page.refresh(); await click(h, "编辑模型 private:m");
    h.input("model-label", "草稿"); await click(h, "保存");
    expect(drawerOf(h).textContent).toContain("供应商已不存在，请重新选择供应商。");
    rejected = false;
    await click(h, "保存");
    expect(writes(h)).toHaveLength(2);
    expect(drawerOf(h)).toBeNull();
    h.dispose();
  });
  for (const committed of [false, true]) test(`model save recovery preserves the draft and checks the catalog (committed=${committed})`, async () => {
    const data = catalog();
    let h!: Awaited<ReturnType<typeof harness>>;
    let sends = 0, failRead = false;
    h = await harness((p, o) => {
      if (p === "/models") return failRead ? Promise.reject(new Error("offline")) : structuredClone(data);
      if (p !== "/models/private%3Am" || o?.method !== "PUT" || ++sends !== 1) return;
      if (committed) data.catalog["private:m"].label = o.body.label;
      return Promise.reject(new h.window.testApiError(0, "network_error", "无法连接控制台"));
    });
    await h.page.refresh(); await click(h, "编辑模型 private:m");
    h.input("model-label", "保留的草稿"); await click(h, "保存"); await click(h, "保存");
    expect(sends).toBe(1);
    failRead = true; await click(h, "重新读取模型目录");
    expect(drawerOf(h).textContent).toContain("目录读取失败");
    expect(h.byId("model-label").value).toBe("保留的草稿");
    failRead = false; await click(h, "重新读取模型目录");
    expect(sends).toBe(1);
    expect(h.byId("model-label").value).toBe("保留的草稿");
    expect(drawerOf(h).textContent).toContain(committed ? "已确认目录与上次提交一致" : "可以再次保存");
    expect(h.page.isDirty()).toBe(!committed);
    await click(h, "保存");
    expect(sends).toBe(committed ? 1 : 2);
    h.dispose();
  });
  test("model save recovery will not overwrite a different version found in the catalog", async () => {
    const data = catalog();
    let h!: Awaited<ReturnType<typeof harness>>;
    h = await harness(p => {
      if (p === "/models") return structuredClone(data);
      if (p === "/models/private%3Am") return Promise.reject(new h.window.testApiError(0, "network_error", "无法连接控制台"));
    });
    await h.page.refresh(); await click(h, "编辑模型 private:m");
    h.input("model-label", "我的草稿"); await click(h, "保存");
    data.catalog["private:m"].label = "别人保存的版本";
    await click(h, "重新读取");
    expect(h.byId("model-label").value).toBe("我的草稿");
    expect(drawerOf(h).textContent).toContain("同一模型已变化");
    await click(h, "保存");
    expect(writes(h)).toHaveLength(1);
    h.dispose();
  });
  test("probe confirmation and partial/failed/ok reports whitelist known fields", async () => {
    let status = "partial";
    const h = await harness(p => p.endsWith("/test") ? { status, coding_ready: status === "ok", checks: { connectivity: "passed", streaming: "failed", tool_call: "not_tested", credential: "DO_NOT_RENDER" }, capabilities: ["text_generation"], sample: "pong", credential: "DO_NOT_RENDER" } : undefined);
    await h.page.refresh();
    for (const next of ["partial", "failed", "ok"]) { status = next; await click(h, "测试模型 shared:m"); expect(h.document.body.textContent).toContain("调用模型"); await confirm(h); expect(writes(h).at(-1).options.body).toEqual({}); expect(h.page.node.textContent).toContain(next); expect(h.page.node.textContent).toContain("pong"); expect(h.page.node.textContent).not.toContain("DO_NOT_RENDER"); }
    h.dispose();
  });
  test("a participant's settings carry no platform parameter: no 运行设置 tab, no /settings read or write, 帐号与密码 links to 我的账号", async () => {
    const h = await harness(); await h.page.refresh();
    expect(() => h.button("运行设置")).toThrow();
    await click(h, "网页搜索"); await click(h, "帐号与密码");
    const text = h.page.node.textContent as string;
    for (const gone of ["群聊并发", "并发与编程简报", "编程简报", "毫秒", "沙箱", "钉钉帐号", "隔离", "知识服务地址", "QCA", "Skill 来源", "secret"]) expect(text).not.toContain(gone);
    for (const shown of ["密码（可选）", "钉钉身份"]) expect(text).toContain(shown);
    for (const id of ["settings-maxConcurrentInbox", "settings-codingBriefTimeoutMs", "setting-workspace-write", "setting-web-access", "setting-isolation-mode", "setting-dingtalk-auto-provision", "knowloom-url-value"]) expect(h.document.getElementById(id), id).toBeNull();
    await click(h, "前往我的账号"); expect(h.navigations).toEqual(["#account"]);
    // Nothing the participant console does touches the platform parameters (the PATCH schema is unchanged; only the UI moved).
    expect(h.calls.filter(c => c.path === "/settings")).toEqual([]);
    expect(writes(h)).toHaveLength(0); h.dispose();
  });
  test("the platform operator still manages coding-brief timing on the runtime tab", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("编程简报超时"); expect(h.page.node.textContent).toContain("编程简报结算余量");
    h.input("settings-codingBriefTimeoutMs", "300001"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); h.input("settings-codingBriefTimeoutMs", "60000");
    h.input("settings-maxConcurrentInbox", "8"); await click(h, "保存");
    expect(writes(h).at(-1)).toEqual({ path: "/settings", options: { method: "PATCH", body: { maxConcurrentInbox: 8, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000 } } });
    h.dispose();
  });
  test("个人知识服务地址: 清除地址 sits beside the field only when configured; the address is write-only", async () => {
    const configured = await harness(undefined, true); await configured.page.refresh(); await click(configured, "运行设置");
    expect(secretButtons(configured, "knowloomMcpUrl")).toEqual(["轮换", "清除地址"]);
    expect(secretRow(configured, "knowloomMcpUrl").textContent).toContain("已配置"); expect(configured.page.node.textContent).not.toContain("secret");
    expect(configured.page.node.textContent).not.toContain("knowledge.test");
    await secretClick(configured, "knowloomMcpUrl", "轮换");
    expect(drawerOf(configured).querySelector("#knowloom-url-value").type).toBe("password"); expect(configured.byId("knowloom-url-value").value).toBe("");
    configured.input("knowloom-url-value", "https://new.test/mcp"); await click(configured, "保存");
    expect(writes(configured).at(-1)).toEqual({ path: "/settings", options: { method: "PATCH", body: { knowloomMcpUrl: "https://new.test/mcp" } } });
    expect(drawerOf(configured)).toBeNull();
    await secretClick(configured, "knowloomMcpUrl", "清除地址"); expect(drawerOf(configured)).toBeNull();
    expect(configured.document.body.querySelector("dialog")!.textContent).toContain("清除当前帐号的 MCP 地址"); await confirm(configured);
    expect(writes(configured).at(-1)).toEqual({ path: "/settings", options: { method: "PATCH", body: { knowloomMcpUrl: "" } } });
    configured.dispose();
    const empty = await harness(p => p === "/settings" ? { schemaVersion: 1, webAccessEnabled: false, knowloomMcpUrl: "", maxConcurrentInbox: 4 } : undefined, true);
    await empty.page.refresh(); await click(empty, "运行设置");
    expect(secretButtons(empty, "knowloomMcpUrl")).toEqual(["配置"]); expect(secretRow(empty, "knowloomMcpUrl").textContent).toContain("未配置");
    expect(() => empty.button("清除地址")).toThrow(); expect(() => empty.button("清除 MCP 地址")).toThrow();
    empty.dispose();
  });
  test("KnowLoom connection is one status line plus 测试连接, never four empty lines", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await click(h, "运行设置");
    const line = h.page.node.querySelector(".acct-status");
    expect(line.textContent).toContain("可连接"); expect(line.textContent).toContain("KnowLoom 1.2"); expect(line.textContent).toContain("1 个工具");
    for (const label of ["服务：", "工具：", "详情：", "地址："]) expect(h.page.node.textContent).not.toContain(label);
    const before = h.calls.length; await click(h, "测试连接");
    expect(h.calls.slice(before).map(c => c.path)).toEqual(["/knowloom/status"]); expect(h.page.node.querySelectorAll(".acct-status")).toHaveLength(1);
    h.dispose();
  });
  test("a failed connection shows Chinese detail only; English or credential text never leaks", async () => {
    for (const [detail, shown] of [["connect ECONNREFUSED https://user:credential@k.test/?token=secret", "请检查地址或稍后重试"], ["连接超时", "连接超时"]]) {
      const h = await harness(p => p === "/knowloom/status" ? { endpoint: "https://user:credential@k.test/", reachable: false, detail } : undefined, true);
      await h.page.refresh(); await click(h, "运行设置");
      const line = h.page.node.querySelector(".acct-status").textContent;
      expect(line).toContain("不可连接"); expect(line).toContain(shown); expect(line).not.toContain("credential"); expect(line).not.toContain("ECONNREFUSED"); h.dispose();
    }
  });
  test("QCA 执行器 lives on the runtime tab: address and token, §5.3 display, write-only", async () => {
    const h = await harness(p => p === "/integrations" ? { qcaEndpoint: "https://qca.test", qcaTokenConfigured: true, exaApiKeyConfigured: false, braveApiKeyConfigured: false, qcaToken: "PRIVATE_QCA" } : undefined, true);
    await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("QCA 执行器"); expect(h.page.node.textContent).toContain("https://qca.test");
    expect(h.page.node.textContent).not.toContain("PRIVATE_QCA");
    expect(secretButtons(h, "qcaEndpoint")).toEqual(["修改", "清除地址"]); expect(secretButtons(h, "qcaToken")).toEqual(["轮换", "清除"]);
    expect(secretRow(h, "qcaToken").textContent).toContain("已配置"); expect(secretRow(h, "qcaToken").textContent).not.toContain("PRIVATE");
    // address: HTTPS validation, then a confirmed PATCH
    await secretClick(h, "qcaEndpoint", "修改"); expect(h.byId("qca-endpoint-value").value).toBe("https://qca.test");
    for (const bad of ["http://bad.test", "https://qca.test?token=no", "https://user:secret@qca.test", "https://qca.test/#private", "not-a-url"]) { h.input("qca-endpoint-value", bad); await click(h, "保存"); expect(writes(h)).toHaveLength(0); }
    h.input("qca-endpoint-value", "https://qca2.test"); await click(h, "保存"); expect(h.document.body.querySelector("dialog")!.textContent).toContain("重新连接"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { qcaEndpoint: "https://qca2.test" } } });
    // token: rotate sends only the token, clear sends the empty string after confirmation
    await secretClick(h, "qcaToken", "轮换"); expect(h.byId("qca-token-value").type).toBe("password"); h.input("qca-token-value", "new-token"); await click(h, "保存"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { qcaToken: "new-token" } } });
    expect(h.document.getElementById("qca-token-value")).toBeNull();
    await secretClick(h, "qcaToken", "清除"); expect(h.document.body.querySelector("dialog")!.textContent).toContain("当前帐号的 QCA Token"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { qcaToken: "" } } });
    await secretClick(h, "qcaEndpoint", "清除地址"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { qcaEndpoint: "" } } });
    h.dispose();
  });
  test("nothing configured: knowledge address, QCA, Exa and Brave offer only 配置 and never a clear button", async () => {
    const op = await harness(p => p === "/settings" ? { schemaVersion: 1, webAccessEnabled: false, knowloomMcpUrl: "", maxConcurrentInbox: 4 } : undefined, true); await op.page.refresh(); await click(op, "运行设置");
    expect(secretButtons(op, "qcaToken")).toEqual(["配置"]); expect(secretButtons(op, "qcaEndpoint")).toEqual(["配置"]);
    expect(secretRow(op, "qcaToken").textContent).toContain("未配置");
    expect(op.page.node.querySelectorAll("button").some((b: any) => /^清除/.test(b.textContent))).toBe(false);
    op.dispose();
    const h = await harness(); await h.page.refresh();
    await click(h, "网页搜索");
    for (const key of ["exaApiKey", "braveApiKey"]) { expect(secretButtons(h, key)).toEqual(["配置"]); expect(secretRow(h, key).textContent).toContain("未配置"); }
    expect(h.page.node.querySelectorAll("button").some((b: any) => /^清除/.test(b.textContent))).toBe(false);
    h.dispose();
  });
  test("§5.3: last 4 and update time appear when the API exposes them, otherwise only 已配置", async () => {
    const h = await harness(p => p === "/integrations" ? { qcaEndpoint: "", qcaTokenConfigured: true, qcaTokenLast4: "abcd", qcaTokenUpdatedAt: Date.now() - 5 * 60_000, exaApiKeyConfigured: true, braveApiKeyConfigured: false } : undefined);
    await h.page.refresh();
    await click(h, "网页搜索"); expect(secretRow(h, "exaApiKey").querySelector(".acct-secret-text").textContent).toBe("已配置");
    expect(secretButtons(h, "exaApiKey")).toEqual(["轮换", "清除"]); h.dispose();
    const op = await harness(p => p === "/integrations" ? { qcaEndpoint: "", qcaTokenConfigured: true, qcaTokenLast4: "abcd", qcaTokenUpdatedAt: Date.now() - 5 * 60_000, exaApiKeyConfigured: true, braveApiKeyConfigured: false } : undefined, true);
    await op.page.refresh(); await click(op, "运行设置");
    expect(secretRow(op, "qcaToken").textContent).toContain("已配置 · 末 4 位 abcd · 更新于 5 分钟前"); op.dispose();
  });
  test("网页搜索 tab: Exa and Brave keys, write-only, plus a one-line pointer to the session switch", async () => {
    const h = await harness(p => p === "/integrations" ? { qcaEndpoint: "", qcaTokenConfigured: false, exaApiKeyConfigured: true, braveApiKeyConfigured: false, exaApiKey: "PRIVATE_EXA" } : undefined);
    await h.page.refresh(); await click(h, "网页搜索");
    expect(h.page.node.textContent).toContain("Exa API Key"); expect(h.page.node.textContent).toContain("Brave API Key"); expect(h.page.node.textContent).not.toContain("PRIVATE_EXA");
    expect(h.page.node.textContent).not.toContain("QCA"); expect(h.page.node.textContent).not.toContain("并发");
    expect(secretButtons(h, "exaApiKey")).toEqual(["轮换", "清除"]); expect(secretButtons(h, "braveApiKey")).toEqual(["配置"]);
    await secretClick(h, "braveApiKey", "配置"); h.input("web-braveApiKey-value", "brave-key"); await click(h, "保存"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { braveApiKey: "brave-key" } } });
    await secretClick(h, "exaApiKey", "清除"); expect(h.document.body.querySelector("dialog")!.textContent).toContain("Exa API Key"); await confirm(h);
    expect(writes(h).at(-1)).toEqual({ path: "/integrations", options: { method: "PATCH", body: { exaApiKey: "" } } });
    await click(h, "前往会话"); expect(h.navigations).toEqual(["#channels/sessions"]);
    expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "清除地址")).toBe(false);
    h.dispose();
  });
  test("a rejected secret write shows Chinese text and never the secret or an English message", async () => {
    const { responseError } = await import("../../src/admin/console/client/core/errors.ts");
    const h = await harness((p, o) => { if (p === "/integrations" && o?.method === "PATCH") throw responseError(403, { code: "operator_required", message: "Platform administration is unavailable" }); });
    await h.page.refresh(); await click(h, "网页搜索"); await secretClick(h, "exaApiKey", "配置"); const field = h.input("web-exaApiKey-value", "PRIVATE_KEY");
    await click(h, "保存"); await confirm(h);
    expect(field.value).toBe(""); expect(h.document.body.textContent).not.toContain("PRIVATE_KEY"); expect(h.document.body.textContent).not.toMatch(/Platform administration/);
    expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("operator mode never edits personal search keys: 网页访问 has no Exa/Brave rows; /integrations is read only for the QCA block on 运行设置", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await click(h, "网页访问");
    expect(h.calls.some(c => c.path === "/integrations")).toBe(false);
    expect(h.page.node.querySelector("[data-secret-row=exaApiKey]")).toBeNull(); expect(h.page.node.querySelector("[data-secret-row=braveApiKey]")).toBeNull();
    await click(h, "运行设置"); expect(h.calls.some(c => c.path === "/integrations")).toBe(true);
    expect(h.page.node.querySelector("[data-secret-row=exaApiKey]")).toBeNull(); expect(secretRow(h, "qcaToken")).toBeTruthy(); h.dispose();
  });
  test("dirty stay/discard/save, failed secret and unknown outcome never auto replay", async () => {
    const h = await harness((_p, o) => o?.method ? Promise.reject(new Error("secret-should-not-leak")) : undefined); await h.page.refresh(); await click(h, "编辑供应商 private"); const secret = h.input("provider-apiKey", "secret-should-not-leak"); h.input("provider-label", "保留的名称草稿");
    await click(h, "网页搜索"); await click(h, "继续编辑"); expect(h.byId("provider-apiKey").value).toBe("secret-should-not-leak");
    await click(h, "保存"); expect(secret.value).toBe(""); expect(h.page.node.textContent).not.toContain("secret-should-not-leak"); await click(h, "保存"); expect(writes(h)).toHaveLength(1);
    await click(h, "网页搜索"); await click(h, "放弃并离开"); expect(secret.value).toBe(""); h.dispose();
  });
  test("saving then reloading blocks target changes and dispose cancels late results", async () => {
    const gate = deferred<unknown>(); let reads = 0;
    const h = await harness((p) => p === "/models" && ++reads > 1 ? gate.promise : undefined); await h.page.refresh(); await click(h, "编辑供应商 private"); h.input("provider-apiKey", "new-key"); await click(h, "保存"); expect(h.page.isBusy()).toBe(true); await click(h, "添加供应商"); expect(h.byId("provider-providerId").value).toBe("private"); h.dispose(); gate.resolve(catalog()); await flush(); expect(h.page.node.textContent).not.toContain("new-key");
  });
});

describe("运行设置与 Skill 目录管理分离", () => {
  const withRoots = (p: string) => p === "/settings"
    ? { schemaVersion: 1, webAccessEnabled: false, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000,
      skillRoots: [{ id: "legacy", label: "旧目录", path: "/srv/legacy" }], skillRootStatus: [{ id: "legacy", ok: false, error: "skill_root_missing" }],
      sharedSkillRoots: [{ id: "team", label: "团队", path: "/srv/shared" }] }
    : undefined;
  const patches = (h: any) => h.calls.filter((c: any) => c.options?.method === "PATCH").map((c: any) => c.options.body);
  for (const operator of [true]) test(`ordinary settings has no Skill root editor (operator=${operator})`, async () => {
    const h = await harness(withRoots, operator);
    await h.page.refresh(); await click(h, "运行设置");
    for (const id of ["skillroot-label", "skillroot-id", "skillroot-path"]) expect(h.page.node.querySelector("#" + id)).toBeNull();
    expect(() => h.button("添加根目录")).toThrow(); expect(() => h.button("删除根目录 legacy")).toThrow();
    expect(h.page.node.textContent).not.toContain("/srv/legacy"); expect(h.page.node.textContent).not.toContain("/srv/shared");
    expect(patches(h)).toEqual([]); h.dispose();
  });
  for (const operator of [true]) test(`saving ordinary settings never includes local or shared Skill roots (operator=${operator})`, async () => {
    const h = await harness(withRoots, operator);
    await h.page.refresh(); await click(h, "运行设置");
    h.input("settings-maxConcurrentInbox", "8"); await click(h, "保存");
    expect(patches(h)).toEqual([{ maxConcurrentInbox: 8, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000 }]);
    expect(h.page.isDirty()).toBe(false); h.dispose();
  });
});


describe("无沙箱写入工作目录开关", () => {
  const patches = (h: any) => h.calls.filter((c: any) => c.options?.method === "PATCH").map((c: any) => c.options.body);
  let enabled = false;
  const handler = (p: string, o: any) => {
    if (p === "/settings" && o?.method === "PATCH") { if ("workspaceWriteWithoutSandbox" in o.body) enabled = o.body.workspaceWriteWithoutSandbox; return {}; }
    if (p === "/settings") return { schemaVersion: 1, webAccessEnabled: false, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000, workspaceWriteWithoutSandbox: enabled, workspaceSandbox: "available" };
    return undefined;
  };
  test("enabling asks for confirmation first and cancelling sends nothing", async () => {
    enabled = false; const h = await harness(handler, true);
    await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("无沙箱时允许写入 Agent 工作目录"); expect(h.page.node.textContent).toContain("沙箱：可用未启用");
    const box = h.byId("setting-workspace-write"); expect(box.checked).toBe(false);
    box.checked = true; box.dispatch("change"); await flush();
    expect(h.document.body.querySelector("dialog")!.textContent).toContain("Agent 命令将以当前系统账号权限运行，可访问该账号能访问的一切。确认启用？");
    expect(patches(h)).toEqual([]); await click(h, "取消");
    expect(patches(h)).toEqual([]); expect(h.byId("setting-workspace-write").checked).toBe(false); h.dispose();
  });
  test("confirming sends the PATCH and disabling needs no confirmation", async () => {
    enabled = false; const h = await harness(handler, true);
    await h.page.refresh(); await click(h, "运行设置");
    let box = h.byId("setting-workspace-write"); box.checked = true; box.dispatch("change"); await flush(); await confirm(h); await flush();
    expect(patches(h)).toEqual([{ workspaceWriteWithoutSandbox: true }]); expect(h.byId("setting-workspace-write").checked).toBe(true);
    box = h.byId("setting-workspace-write"); box.checked = false; box.dispatch("change"); await flush();
    expect(h.document.body.querySelector("dialog")).toBeNull();
    expect(patches(h)).toEqual([{ workspaceWriteWithoutSandbox: true }, { workspaceWriteWithoutSandbox: false }]); h.dispose();
  });
});
test("operator web access can be enabled after confirmation and disabled from settings", async () => {
  let enabled = false;
  const h = await harness((p, o) => {
    if (p !== "/settings") return;
    if (o?.method === "PATCH") { enabled = o.body.webAccessEnabled; return {}; }
    return { schemaVersion: 1, webAccessEnabled: enabled, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000 };
  }, true);
  await h.page.refresh(); await click(h, "网页访问");
  expect(h.page.node.textContent).toContain("无需重启");
  let box = h.byId("setting-web-access"); expect(box.checked).toBe(false);
  box.checked = true; box.dispatch("change"); await flush();
  expect(writes(h)).toHaveLength(0); await click(h, "取消");
  expect(h.byId("setting-web-access").checked).toBe(false);
  box = h.byId("setting-web-access"); box.checked = true; box.dispatch("change"); await flush(); await confirm(h);
  expect(writes(h).at(-1).options.body).toEqual({ webAccessEnabled: true });
  expect(h.byId("setting-web-access").checked).toBe(true);
  box = h.byId("setting-web-access"); box.checked = false; box.dispatch("change"); await flush();
  expect(writes(h).at(-1).options.body).toEqual({ webAccessEnabled: false });
  expect(h.document.body.querySelector("dialog")).toBeNull(); h.dispose();
});

test("personal settings describe basic web tools without a second account switch", async () => {
  const h = await harness();
  await h.page.refresh(); await click(h, "网页搜索");
  expect(h.document.getElementById("setting-web-access")).toBeNull();
  expect(h.page.node.textContent).toContain("单个会话能否访问外网，在该会话上开关");
  expect(writes(h)).toHaveLength(0); h.dispose();
});

describe("R2 钉钉帐号 settings row", () => {
  test("the operator toggles auto-provisioning and saves the cap; participants do not see the row", async () => {
    let auto = { enabled: true, maxAccountsPerCorp: null as number | null };
    const h = await harness((p, o) => {
      if (p !== "/settings") return;
      if (o?.method === "PATCH") { auto = { ...auto, ...o.body.dingtalkAutoProvision }; return {}; }
      return { schemaVersion: 1, webAccessEnabled: true, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000, dingtalkAutoProvision: auto };
    }, true);
    await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("钉钉企业成员首次联系机器人时自动创建帐号");
    expect(h.byId("setting-dingtalk-auto-provision").checked).toBe(true);
    h.input("setting-auto-provision-cap", "x"); await click(h, "保存上限"); expect(writes(h)).toHaveLength(0);
    h.input("setting-auto-provision-cap", "25"); await click(h, "保存上限");
    expect(writes(h).at(-1).options.body).toEqual({ dingtalkAutoProvision: { maxAccountsPerCorp: 25 } });
    expect(h.byId("setting-auto-provision-cap").value).toBe("25");
    const box = h.byId("setting-dingtalk-auto-provision"); box.checked = false; box.dispatch("change"); await flush();
    expect(writes(h).at(-1).options.body).toEqual({ dingtalkAutoProvision: { maxAccountsPerCorp: 25 } });
    await click(h, "确认");
    expect(writes(h).at(-1).options.body).toEqual({ dingtalkAutoProvision: { enabled: false } });
    expect(auto.enabled).toBe(false);
    h.dispose();
    const participant = await harness(); await participant.page.refresh(); expect(() => participant.button("运行设置")).toThrow();
    expect(participant.page.node.textContent).not.toContain("自动创建帐号"); participant.dispose();
  });
});

describe("R7 隔离 settings row", () => {
  test("the operator sets the isolation mode and local execution after confirming; participants do not see the row", async () => {
    let isolation = { mode: "shared_host", localExecution: "allowed" };
    const h = await harness((p, o) => {
      if (p !== "/settings") return;
      if (o?.method === "PATCH") { isolation = { ...isolation, ...o.body.isolation }; return {}; }
      return { schemaVersion: 1, webAccessEnabled: true, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000, isolation };
    }, true);
    await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("shared_host：所有已开通钉钉任务权限的成员在本机运行");
    expect(h.page.node.textContent).toContain("dedicated_executors：多人部署");
    expect(h.byId("setting-isolation-mode").value).toBe("shared_host");
    expect(h.byId("setting-isolation-local-execution").checked).toBe(false);
    h.byId("setting-isolation-mode").value = "dedicated_executors";
    const box = h.byId("setting-isolation-local-execution"); box.checked = true;
    await click(h, "保存隔离设置");
    expect(writes(h)).toHaveLength(0);
    await click(h, "确认");
    expect(writes(h).at(-1).options.body).toEqual({ isolation: { mode: "dedicated_executors", localExecution: "disabled" } });
    expect(isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
    expect(h.byId("setting-isolation-mode").value).toBe("dedicated_executors");
    h.dispose();
    const participant = await harness(); await participant.page.refresh(); expect(() => participant.button("运行设置")).toThrow();
    expect(participant.page.node.textContent).not.toContain("隔离模式"); participant.dispose();
  });
});

describe("R12 代码仓库主机 settings row", () => {
  test("the operator edits gitHosts and the repository cache limits; participants do not see the row", async () => {
    let state = { gitHosts: ["github.com", "gitlab.com", "code.alibaba-inc.com"], repoCache: { maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 } };
    const h = await harness((p, o) => {
      if (p !== "/settings") return;
      if (o?.method === "PATCH") { state = { ...state, ...o.body }; return {}; }
      return { schemaVersion: 1, webAccessEnabled: true, knowloomMcpUrl: "", maxConcurrentInbox: 4, codingBriefTimeoutMs: 60000, codingBriefSettlementMarginMs: 5000, ...state };
    }, true);
    await h.page.refresh(); await click(h, "运行设置");
    expect(h.page.node.textContent).toContain("代码仓库主机");
    expect(h.page.node.textContent).toContain("允许的仓库主机（gitHosts）");
    expect(h.byId("setting-git-hosts").value).toBe("github.com, gitlab.com, code.alibaba-inc.com");
    expect(h.byId("setting-repo-cache-max-gib").value).toBe("20");
    expect(h.byId("setting-repo-cache-max-age-days").value).toBe("30");
    h.input("setting-git-hosts", "https://evil.example"); await click(h, "保存主机"); expect(writes(h)).toHaveLength(0);
    expect(h.page.node.textContent).toContain("主机须为不重复的小写域名");
    h.input("setting-git-hosts", "git.corp.example, GitHub.com"); await click(h, "保存主机");
    expect(writes(h).at(-1).options.body).toEqual({ gitHosts: ["git.corp.example", "github.com"] });
    expect(h.byId("setting-git-hosts").value).toBe("git.corp.example, github.com");
    h.input("setting-repo-cache-max-gib", "-1"); await click(h, "保存缓存设置"); expect(writes(h)).toHaveLength(1);
    h.input("setting-repo-cache-max-gib", "0.5"); h.input("setting-repo-cache-max-age-days", "7"); await click(h, "保存缓存设置");
    expect(writes(h).at(-1).options.body).toEqual({ repoCache: { maxBytes: 536_870_912, maxAgeDays: 7 } });
    expect(h.byId("setting-repo-cache-max-gib").value).toBe("0.5");
    h.input("setting-git-hosts", ""); await click(h, "保存主机");
    expect(writes(h)).toHaveLength(2); await confirm(h);
    expect(writes(h).at(-1).options.body).toEqual({ gitHosts: [] });
    h.dispose();
    const participant = await harness(); await participant.page.refresh(); expect(() => participant.button("运行设置")).toThrow();
    expect(participant.page.node.textContent).not.toContain("gitHosts"); participant.dispose();
  });
});
