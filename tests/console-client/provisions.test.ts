import { describe, test, expect } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const data = () => ({ revision: 9, providers: [{ providerId: "platform", label: "平台", baseUrl: "https://platform.test/v1", apiFormat: "openai", apiKeyConfigured: true, models: ["a", "b"], sharedModels: ["a"] }], channels: [{ key: "c/1", displayName: "钉钉", clientId: "cid", robotCode: "robot", clientSecretConfigured: true }] });
async function harness(extra?: (p: string, o: any) => unknown, operator = true) { return featureHarness("./features/provisions/index.ts", "createProvisionsPage", async (p, o) => { const result = extra?.(p, o); return result === undefined ? data() : result; }, operator); }
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);
describe("正式平台分发", () => {
  test("managed supply only exposes model authorization and links connection editing to settings", async () => {
    const h = await harness(() => ({ ...data(), modelSync: { state: "applied", desiredRevision: "r", appliedRevision: "r", processAdoption: { state: "verified" } } }));
    await h.page.refresh();
    expect(h.page.node.textContent).toContain("模型授权");
    expect(h.page.node.textContent).not.toContain("https://platform.test");
    expect(h.page.node.textContent).not.toContain("API Key");
    expect(h.page.node.textContent).not.toContain("编辑平台供应商");
    expect(h.page.node.textContent).not.toContain("删除平台供应商");
    await click(h, "模型连接"); expect(h.navigations).toEqual(["#config"]);
    await click(h, "管理授权");
    expect(h.byId("provision-share-model0").checked).toBe(true);
    h.byId("provision-share-model0").checked = false; h.byId("provision-share-model0").dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).at(-1)).toMatchObject({ path: "/provisions/providers/platform/share", options: { body: { models: [], revision: 9 } } }); h.dispose();
  });
  // Legacy account-ui:171,214: keyless endpoints remain valid provisioning
  // targets, and a missing optional key is not a degraded credential reference.
  test("keyless platform provider is not degraded and a label edit preserves its absent key", async () => {
    const state = data(); state.providers[0]!.apiKeyConfigured = false;
    const h = await harness(() => state); await h.page.refresh();
    const row = h.page.node.querySelector("table").querySelectorAll("tr")[1];
    expect(row.children[2].textContent).toBe("未配置 API Key"); expect(row.textContent).not.toMatch(/凭据缺失|降级|故障/); expect(row.className).not.toMatch(/degraded|error|warning/);
    expect(writes(h)).toHaveLength(0); await click(h, "编辑平台供应商 platform");
    expect(h.byId("provision-provider-apiKey")).toHaveProperty("required", false); expect(h.byId("provision-provider-apiKey").value).toBe("");
    h.input("provision-provider-label", "Keyless renamed"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); await click(h, "确认");
    expect(writes(h)).toEqual([{ path: "/provisions/providers", options: { method: "POST", body: { providerId: "platform", label: "Keyless renamed", baseUrl: "https://platform.test/v1", apiFormat: "openai", models: ["a", "b"] } } }]);
    expect(writes(h)[0].options.body).not.toHaveProperty("apiKey"); expect(writes(h)[0].options.body).not.toHaveProperty("sharedModels"); h.dispose();
  });
  test("OpenAI Responses keyless provision creation sends the selected format after explicit confirmation", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加平台供应商");
    expect(h.byId("provision-provider-apiFormat").options.find(option => option.value === "openai-responses")?.textContent).toBe("OpenAI Responses");
    expect(h.byId("provision-provider-apiKey")).toHaveProperty("required", false); expect(h.byId("provision-provider-apiKey").value).toBe("");
    for (const [key, value] of Object.entries({ providerId: "keyless", label: "Keyless Responses", baseUrl: "http://127.0.0.1:8000/v1", models: "local-model" })) h.input("provision-provider-" + key, value);
    h.input("provision-provider-apiFormat", "openai-responses", "change"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); await click(h, "确认");
    expect(writes(h)).toEqual([{ path: "/provisions/providers", options: { method: "POST", body: { providerId: "keyless", label: "Keyless Responses", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "openai-responses", models: ["local-model"], sharedModels: ["local-model"] } } }]);
    expect(writes(h)[0].options.body).not.toHaveProperty("apiKey"); expect(h.page.isDirty()).toBe(false); h.dispose();
  });
  test("saving revoked shares before opening provider edit uses the refreshed sharing state", async () => {
    const state = data();
    const h = await harness((path, options) => {
      if (path.endsWith("/share") && options?.method) state.providers[0]!.sharedModels = [...options.body.models];
      return state;
    });
    await h.page.refresh(); await click(h, "授权分享 platform");
    const shared = h.byId("provision-share-model0"); shared.checked = false; shared.dispatch("change");
    await click(h, "编辑平台供应商 platform"); await click(h, "保存并离开"); await click(h, "确认");
    expect(writes(h)[0].options.body).toEqual({ models: [] });
    h.input("provision-provider-models", ""); await click(h, "保存");
    expect(h.page.node.textContent).not.toContain("请先调整分享，再移除已分享的登记模型。");
    await click(h, "确认");
    expect(writes(h)).toHaveLength(2);
    expect(writes(h)[1].options.body).toEqual({ providerId: "platform", label: "平台", baseUrl: "https://platform.test/v1", apiFormat: "openai", models: [] });
    h.dispose();
  });
  test("opening sharing after save-and-leave uses the newly registered models", async () => {
    const state = data(); state.providers[0]!.sharedModels = [];
    const h = await harness((path, options) => {
      if (path === "/provisions/providers" && options?.method) state.providers[0]!.models = [...options.body.models];
      return state;
    });
    await h.page.refresh(); await click(h, "编辑平台供应商 platform"); h.input("provision-provider-models", "new-model");
    await click(h, "授权分享 platform"); await click(h, "保存并离开"); await click(h, "确认");
    const model = h.byId("provision-share-model0"); model.checked = true; model.dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)[1]).toEqual({ path: "/provisions/providers/platform/share", options: { method: "POST", body: { models: ["new-model"] } } });
    h.dispose();
  });
  test("opening channel after save-and-leave uses refreshed channel values and blank secret", async () => {
    const state = data();
    const h = await harness((_path, options) => {
      if (options?.method) Object.assign(state.channels[0]!, { displayName: "最新渠道", clientId: "latest-client", robotCode: "latest-robot" });
      return state;
    });
    await h.page.refresh(); await click(h, "编辑平台供应商 platform"); h.input("provision-provider-label", "新名称");
    await click(h, "编辑平台渠道 c/1"); await click(h, "保存并离开"); await click(h, "确认");
    expect(h.byId("provision-channel-displayName").value).toBe("最新渠道");
    expect(h.byId("provision-channel-clientId").value).toBe("latest-client");
    expect(h.byId("provision-channel-robotCode").value).toBe("latest-robot");
    expect(h.byId("provision-channel-clientSecret").value).toBe("");
    h.dispose();
  });
  test("a disappeared edit or sharing target is reported instead of recreating an old or new editor", async () => {
    for (const target of ["编辑平台供应商 platform", "授权分享 platform", "编辑平台渠道 c/1"]) {
      const state = data();
      const h = await harness((_path, options) => {
        if (options?.method) { state.providers = []; state.channels = []; }
        return state;
      });
      await h.page.refresh(); await click(h, "编辑平台供应商 platform"); h.input("provision-provider-label", "保存名称");
      await click(h, target); await click(h, "保存并离开"); await click(h, "确认");
      expect(writes(h)).toHaveLength(1);
      expect(h.page.node.textContent).toContain("不存在");
      expect(h.page.node.querySelector("form") === null).toBe(true);
      h.dispose();
    }
  });
  test("a failed post-save reread does not reopen a stale existing editor", async () => {
    let reads = 0;
    const h = await harness((_path, options) => !options?.method && ++reads > 1 ? Promise.reject(new Error("read failed")) : data());
    await h.page.refresh(); await click(h, "编辑平台供应商 platform"); h.input("provision-provider-label", "保存名称");
    await click(h, "编辑平台渠道 c/1"); await click(h, "保存并离开"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1);
    expect(h.page.node.querySelector("form") === null).toBe(true);
    expect(h.page.node.textContent).toContain("重新读取");
    h.dispose();
  });
  test("label-only provider edits preserve Chinese and ASCII commas inside model names", async () => {
    const state = data(); state.providers[0]!.models = ["model，v1", "model,v2"]; state.providers[0]!.sharedModels = [...state.providers[0]!.models];
    const h = await harness(() => state);
    await h.page.refresh(); await click(h, "编辑平台供应商 platform");
    expect(h.byId("provision-provider-models").value).toBe("model，v1\nmodel,v2");
    expect(h.page.node.textContent).toContain("每行一个");
    h.input("provision-provider-label", "只改名称"); await click(h, "保存"); await click(h, "确认");
    expect(writes(h)[0].options.body).toEqual({ providerId: "platform", label: "只改名称", baseUrl: "https://platform.test/v1", apiFormat: "openai", models: ["model，v1", "model,v2"] });
    h.dispose();
  });
  test("new provider parses only newlines and shares comma-containing names without splitting", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加平台供应商");
    for (const [key, value] of Object.entries({ providerId: "comma-models", label: "逗号模型", baseUrl: "https://models.test", models: "model，v1\r\nmodel,v2\n" })) h.input("provision-provider-" + key, value);
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)[0].options.body.models).toEqual(["model，v1", "model,v2"]);
    expect(writes(h)[0].options.body.sharedModels).toEqual(["model，v1", "model,v2"]);
    h.dispose();
  });
  test("save-and-leave preserves target through confirmation then opens next editor", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑平台供应商 platform"); h.input("provision-provider-apiKey", "platform-key"); await click(h, "编辑平台渠道 c/1"); await click(h, "保存并离开"); await click(h, "确认"); expect(writes(h).at(-1).options.body.providerId).toBe("platform"); expect(h.byId("provision-channel-clientSecret").value).toBe(""); h.dispose();
  });
  test("new provider can withhold all sharing; existing ID cannot bypass subset editor", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加平台供应商"); for (const [k, v] of Object.entries({ providerId: "platform", label: "平台", baseUrl: "https://p.test", models: "a\nb" })) h.input("provision-provider-" + k, v); await click(h, "保存"); expect(writes(h)).toHaveLength(0); h.input("provision-provider-providerId", "new"); const share = h.byId("provision-provider-shareAll"); share.checked = false; share.dispatch("change"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body.sharedModels).toEqual([]); h.dispose();
  });
  test("operator identity invalidation while confirming wipes channel secret", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑平台渠道 c/1"); const secret = h.input("provision-channel-clientSecret", "old-platform-secret"); await click(h, "保存"); h.context.session.operator = false; await click(h, "确认"); expect(writes(h)).toHaveLength(0); expect(secret.value).toBe(""); h.dispose();
  });
  test("role direct entry zero requests and lazy operator load", async () => { for (const role of [false, true]) { const h = await harness(undefined, role); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.calls.length).toBe(role ? 1 : 0); if (!role) expect(h.page.node.textContent).toContain("仅平台操作者"); h.dispose(); } });
  test("create provider explicitly defaults to all shared with full business fields", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加平台供应商"); expect(h.page.node.textContent).toContain("默认全部分享"); expect(h.byId("provision-provider-shareAll").checked).toBe(true);
    for (const [k,v] of Object.entries({ providerId: "new", label: "新平台", baseUrl: "https://new.test", apiFormat: "anthropic", apiKey: "new-secret", models: "one\ntwo" })) h.input("provision-provider-" + k, v, k === "apiFormat" ? "change" : "input");
    await click(h, "保存"); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).toContain("账户租户"); await click(h, "确认"); expect(writes(h).at(-1)).toEqual({ path: "/provisions/providers", options: { method: "POST", body: { providerId: "new", label: "新平台", baseUrl: "https://new.test", apiFormat: "anthropic", apiKey: "new-secret", models: ["one", "two"], sharedModels: ["one", "two"] } } }); h.dispose();
  });
  test("update preserves blank secret and exact existing sharing subset; validates registered models", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑平台供应商 platform"); expect(h.byId("provision-provider-apiKey").value).toBe(""); h.input("provision-provider-models", "b"); await click(h, "保存"); expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("先调整分享");
    h.input("provision-provider-models", "a\nb\nc"); h.input("provision-provider-label", "改名"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ providerId: "platform", label: "改名", baseUrl: "https://platform.test/v1", apiFormat: "openai", models: ["a", "b", "c"] }); h.dispose();
  });
  test("share checkboxes allow a subset or revoke all; provider deletion confirms downstream removal", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "授权分享 platform"); const a = h.byId("provision-share-model0"), b = h.byId("provision-share-model1"); a.checked = false; a.dispatch("change"); b.checked = true; b.dispatch("change"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ models: ["b"] });
    await click(h, "授权分享 platform"); h.byId("provision-share-model0").checked = false; h.byId("provision-share-model0").dispatch("change"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ models: [] });
    await click(h, "删除平台供应商 platform"); expect(h.document.body.textContent).toContain("移除"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/provisions/providers/platform/delete"); h.dispose();
  });
  test("channel create requires secret, update blank preserves and delete encodes key", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "添加平台渠道"); for (const [k,v] of Object.entries({ key: "new", displayName: "新渠道", clientId: "id", robotCode: "code" })) h.input("provision-channel-" + k, v); await click(h, "保存"); expect(writes(h)).toHaveLength(0);
    h.input("provision-channel-clientSecret", "secret"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ key: "new", displayName: "新渠道", clientId: "id", robotCode: "code", clientSecret: "secret" });
    await click(h, "编辑平台渠道 c/1"); expect(h.byId("provision-channel-clientSecret").value).toBe(""); h.input("provision-channel-displayName", "改名"); await click(h, "保存"); await click(h, "确认"); expect(writes(h).at(-1).options.body).toEqual({ key: "c/1", displayName: "改名", clientId: "cid", robotCode: "robot" });
    await click(h, "删除平台渠道 c/1"); await click(h, "确认"); expect(writes(h).at(-1).path).toBe("/provisions/channels/c%2F1/delete"); h.dispose();
  });
  test("cancel and dirty switch clear secrets without cross-target sends", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "编辑平台供应商 platform"); const secret = h.input("provision-provider-apiKey", "draft-key"); await click(h, "保存"); await click(h, "取消"); expect(writes(h)).toHaveLength(0); expect(secret.value).toBe("");
    h.input("provision-provider-apiKey", "draft-key"); await click(h, "编辑平台渠道 c/1"); await click(h, "继续编辑"); expect(secret.value).toBe("draft-key"); await click(h, "编辑平台渠道 c/1"); await click(h, "放弃并离开"); expect(secret.value).toBe(""); expect(h.byId("provision-channel-clientSecret").value).toBe(""); h.dispose();
  });
  test("unknown mutation never replays and account switch cancels pending confirmation", async () => {
    const h = await harness((_p, o) => o?.method ? Promise.reject(new Error("credential-value")) : undefined); await h.page.refresh(); await click(h, "编辑平台渠道 c/1"); const secret = h.input("provision-channel-clientSecret", "credential-value"); await click(h, "保存"); await click(h, "确认"); expect(secret.value).toBe(""); expect(h.page.node.textContent).not.toContain("credential-value"); await click(h, "保存"); expect(writes(h)).toHaveLength(1); h.dispose();
    const h2 = await harness(); await h2.page.refresh(); await click(h2, "删除平台渠道 c/1"); const confirm = h2.button("确认"); h2.dispose(); confirm.click(); await flush(); expect(writes(h2)).toHaveLength(0);
  });
  test("post-save refresh remains busy and late completion cannot restore disposed data", async () => {
    let read = 0; const gate = deferred<unknown>(); const h = await harness((_p, o) => !o?.method && ++read > 1 ? gate.promise : undefined); await h.page.refresh(); await click(h, "编辑平台渠道 c/1"); h.input("provision-channel-clientSecret", "new-secret"); await click(h, "保存"); await click(h, "确认"); expect(h.page.isBusy()).toBe(true); await click(h, "添加平台渠道"); expect(h.byId("provision-channel-key").value).toBe("c/1"); h.dispose(); gate.resolve(data()); await flush(); expect(h.page.node.textContent).not.toContain("new-secret");
  });
});
describe("平台知识库供给", () => {
  const a1 = "11111111-1111-4111-8111-111111111111";
  const b2 = "22222222-2222-4222-8222-222222222222";
  const users = [{ userId: a1, username: "alice", displayName: "甲", enabled: true }, { userId: b2, username: "bob", displayName: "乙", enabled: true }];
  const groups = [{ groupId: "g1", name: "研发" }, { groupId: "g2", name: "运营" }];
  const catalog = { source: { kind: "account", accountId: a1 }, kbs: [{ kbId: "kb-1", name: "产品库", queryable: true, docs: 12 }, { kbId: "kb-2", name: "FAQ", queryable: true, docs: 3 }], sharing: { available: true } };
  const state = () => ({ ...data(), knowledge: [{ knowledgeId: "k1", label: "产品知识", source: { kind: "account", accountId: a1 }, kbIds: ["kb-1", "kb-gone"], groupIds: ["g1"], distributedAccounts: 4, distribution: { authorizedAccounts: 4, activeAccounts: 4, pendingIssueAccounts: 0, pendingRevokeCount: 0 } }] });
  const knowHarness = (override?: (p: string, o: any) => unknown) => harness((p, o) => {
    const r = override?.(p, o); if (r !== undefined) return r;
    if (p === "/users") return users; if (p === "/groups") return groups;
    if (p === `/knowledge/catalog?source=account&accountId=${a1}`) return catalog;
    if (p === "/knowledge/catalog?source=platform") return { ...catalog, source: { kind: "platform" } };
    if (o?.method === "PUT" && p.startsWith("/provisions/knowledge/")) {
      const body = o.body, source = body?.source;
      const sourceValid = source?.kind === "platform" ? Object.keys(source).join() === "kind"
        : source?.kind === "account" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(source.accountId) && Object.keys(source).sort().join() === "accountId,kind";
      if (!body || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision <= 0 || !sourceValid
        || typeof body.label !== "string" || body.label.trim().length < 1 || body.label.trim().length > 200
        || !Array.isArray(body.kbIds) || body.kbIds.length < 1 || body.kbIds.length > 64
        || body.kbIds.some((id: unknown) => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u.test(id))
        || !Array.isArray(body.groupIds) || body.groupIds.length > 64
        || body.groupIds.some((id: unknown) => typeof id !== "string" || id.length < 1 || id.length > 128)
        || Object.keys(body).sort().join() !== "expectedRevision,groupIds,kbIds,label,source") {
        throw Object.assign(new Error("backend schema rejected knowledge PUT"), { status: 400 });
      }
    }
    return state();
  });
  test("lists the source and actual distribution state instead of equating saved with shared", async () => {
    const h = await knowHarness(); await h.page.refresh();
    const text = h.page.node.textContent;
    for (const part of ["产品知识 · k1", "甲", "2 个", "研发", "已共享 4"]) expect(text).toContain(part);
    expect(text).not.toContain(a1); h.dispose();
  });
  test("edits KBs and groups together and PUTs source plus the root expectedRevision", async () => {
    const h = await knowHarness(); await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    expect(h.byId("provision-knowledge-kb:kb-gone").checked).toBe(true);
    const faq = h.byId("provision-knowledge-kb:kb-2"); faq.checked = true; faq.dispatch("change");
    const operations = h.byId("provision-knowledge-group:g2"); operations.checked = true; operations.dispatch("change");
    await click(h, "保存"); expect(writes(h)).toHaveLength(0); await click(h, "确认");
    expect(writes(h)).toEqual([{ path: "/provisions/knowledge/k1", options: { method: "PUT", body: { expectedRevision: 9, label: "产品知识", source: { kind: "account", accountId: a1 }, kbIds: ["kb-1", "kb-2", "kb-gone"], groupIds: ["g1", "g2"] } } }]);
    h.dispose();
  });
  test("new editors load the explicit platform catalog and reject an empty KB selection", async () => {
    const h = await knowHarness(); await h.page.refresh(); await click(h, "新增知识库供给");
    expect(h.calls.some(call => call.path === "/knowledge/catalog?source=platform")).toBe(true);
    h.input("provision-knowledge-knowledgeId", "k3"); h.input("provision-knowledge-label", "第三");
    await click(h, "保存"); expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("请勾选 1–64 个知识库");
    h.dispose();
  });
  test("delete uses the same root CAS after confirmation", async () => {
    const h = await knowHarness(); await h.page.refresh(); await click(h, "删除知识库供给 k1");
    expect(h.document.body.textContent).toContain("撤销"); await click(h, "确认");
    expect(writes(h).at(-1)).toEqual({ path: "/provisions/knowledge/k1/delete", options: { method: "POST", body: { expectedRevision: 9 } } });
    h.dispose();
  });
});
test("platform supply shows pending and only matching applied revisions as effective",async()=>{for(const modelSync of [{state:"pending",desiredRevision:"new",appliedRevision:"old"},{state:"applied",desiredRevision:"new",appliedRevision:"old"},{state:"applied",desiredRevision:"new",appliedRevision:"new"}]){const h=await harness(()=>({...data(),modelSync:{...modelSync,processAdoption:{state:"verified"}}}));await h.page.refresh();expect(h.page.node.textContent).toContain(modelSync.state==="applied"&&modelSync.desiredRevision===modelSync.appliedRevision?"模型配置已生效":"模型配置尚未生效");h.dispose();}});
