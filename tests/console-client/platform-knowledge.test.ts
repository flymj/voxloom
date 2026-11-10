import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { knowledgeSource, removeKnowledgeProvision } from "../../src/admin/console/client/features/knowledge/provision-editor.ts";

type PageKind = "platform" | "supply";
const a1 = "11111111-1111-4111-8111-111111111111";
const b2 = "22222222-2222-4222-8222-222222222222";
const c3 = "33333333-3333-4333-8333-333333333333";
const d4 = "44444444-4444-4444-8444-444444444444";
const users = [
  { userId: a1, username: "alice", displayName: "甲", enabled: true },
  { userId: b2, username: "bob", displayName: "乙", enabled: true },
  { userId: c3, username: "carol", displayName: "停用账号", enabled: false },
];
const groups = [{ groupId: "g:1", name: "研发" }, { groupId: "g:2", name: "运营" }];
const catalogs: Record<string, unknown> = {
  platform: { source: { kind: "platform" }, kbs: [{ kbId: "kb-platform", name: "平台手册", queryable: true, docs: 8 }], sharing: { available: true } },
  [a1]: { source: { kind: "account", accountId: a1 }, kbs: [{ kbId: "kb-1", name: "产品库", queryable: true, docs: 12 }, { kbId: "kb-2", name: "FAQ", queryable: false, docs: 3 }], sharing: { available: true } },
  [b2]: { source: { kind: "account", accountId: b2 }, kbs: [{ kbId: "kb-9", name: "乙的库", queryable: true, docs: 1 }], sharing: { available: true } },
};
const existing = () => ({
  knowledgeId: "k1", label: "产品知识", source: { kind: "account", accountId: a1 },
  kbIds: ["kb-1", "kb-gone"], groupIds: ["g:1"], distributedAccounts: 4,
  distribution: { authorizedAccounts: 4, activeAccounts: 4, pendingIssueAccounts: 0, pendingRevokeCount: 0 },
});
const root = () => ({ revision: 9, providers: [] as unknown[], channels: [] as unknown[], knowledge: [existing()] as Array<Record<string, any>> });
type KnowledgeState = ReturnType<typeof root>;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const exactKeys = (value: object, keys: string[]) => {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && keys.every(key => actual.includes(key));
};
function validateKnowledgePut(body: any, revision: unknown): void {
  const source = body?.source;
  const validSource = source && typeof source === "object" && !Array.isArray(source) && (
    (source.kind === "platform" && exactKeys(source, ["kind"]))
    || (source.kind === "account" && exactKeys(source, ["accountId", "kind"]) && typeof source.accountId === "string" && ACCOUNT_ID.test(source.accountId))
  );
  const valid = body && typeof body === "object" && !Array.isArray(body)
    && exactKeys(body, ["expectedRevision", "groupIds", "kbIds", "label", "source"])
    && Number.isSafeInteger(body.expectedRevision) && body.expectedRevision > 0
    && typeof body.label === "string" && body.label.trim().length > 0 && body.label.trim().length <= 200
    && Array.isArray(body.kbIds) && body.kbIds.length >= 1 && body.kbIds.length <= 64 && body.kbIds.every((id: unknown) => typeof id === "string" && KB_ID.test(id))
    && Array.isArray(body.groupIds) && body.groupIds.length <= 64 && body.groupIds.every((id: unknown) => typeof id === "string" && id.length >= 1 && id.length <= 128)
    && validSource;
  if (!valid) throw Object.assign(new Error("backend schema rejected knowledge PUT"), { status: 400 });
  if (body.expectedRevision !== revision) throw Object.assign(new Error("revision conflict"), { status: 409 });
}
function applyKnowledgePut(state: KnowledgeState, path: string, body: any): Record<string, unknown> {
  validateKnowledgePut(body, state.revision);
  const item = { knowledgeId: decodeURIComponent(path.split("/").at(-1)!), label: body.label.trim(), source: body.source, kbIds: [...body.kbIds], groupIds: [...body.groupIds], distributedAccounts: 0,
    distribution: { authorizedAccounts: body.groupIds.length, activeAccounts: 0, pendingIssueAccounts: body.groupIds.length, pendingRevokeCount: 0 } };
  const index = state.knowledge.findIndex(entry => entry.knowledgeId === item.knowledgeId);
  if (index < 0) state.knowledge.push(item); else state.knowledge[index] = item;
  state.revision++;
  return item;
}

async function harness(kind: PageKind, override?: (path: string, options: any, state: KnowledgeState) => unknown) {
  const state = root();
  const handler = async (path: string, options?: any): Promise<unknown> => {
    const special = override?.(path, options, state);
    if (special !== undefined) return special;
    if (path === "/provisions") return state;
    if (path === "/users") return users;
    if (path === "/groups") return groups;
    if (path === "/knowledge/visible") return { kbs: [], sources: [] };
    if (path.startsWith("/knowledge/catalog")) {
      const query = new URL("http://fixture" + path).searchParams;
      const source = query.get("source");
      if (source === "platform") return catalogs.platform;
      if (source === "account") return catalogs[query.get("accountId")!] ?? { source: { kind: "account", accountId: query.get("accountId") }, kbs: [], sharing: { available: false, reason: "源账号不可用" } };
      throw new Error("legacy catalog query: " + path);
    }
    if (options?.method === "PUT" && path.startsWith("/provisions/knowledge/")) return applyKnowledgePut(state, path, options.body);
    if (options?.method === "POST" && path.endsWith("/delete")) {
      if (!options.body || !exactKeys(options.body, ["expectedRevision"]) || !Number.isSafeInteger(options.body.expectedRevision) || options.body.expectedRevision <= 0) {
        throw Object.assign(new Error("backend schema rejected knowledge delete"), { status: 400 });
      }
      if (options.body.expectedRevision !== state.revision) throw Object.assign(new Error("revision conflict"), { status: 409 });
      state.revision++;
      return {};
    }
    return state;
  };
  const h = await featureHarness(kind === "platform" ? "./features/knowledge/platform.ts" : "./features/provisions/index.ts", kind === "platform" ? "createPlatformKnowledgePage" : "createProvisionsPage", handler, true);
  return Object.assign(h, { state });
}
const click = async (h: any, text: string) => { h.button(text).click(); await flush(); };
const check = (h: any, id: string, value = true) => { const control = h.byId(id); control.checked = value; control.dispatch("change"); };
const writes = (h: any) => h.calls.filter((call: any) => call.options?.method);
const confirmIfShown = async (h: any) => {
  const confirmation = h.document.body.querySelectorAll("button").find((node: any) => node.textContent === "确认" && !node.hidden);
  if (confirmation) { confirmation.click(); await flush(); }
};

for (const kind of ["platform", "supply"] as const) test(`${kind} uses the shared source, KB and group editor with the same CAS body`, async () => {
  const h = await harness(kind); await h.page.refresh(); await click(h, "新增知识库供给");
  h.input("provision-knowledge-knowledgeId", "k9"); h.input("provision-knowledge-label", "共享知识");
  h.input("provision-knowledge-source", `account:${a1}`, "change"); await flush();
  check(h, "provision-knowledge-kb:kb-1"); check(h, "provision-knowledge-group:g:2");
  await click(h, "保存"); expect(writes(h)).toHaveLength(0); await click(h, "确认");
  expect(writes(h)).toEqual([{ path: "/provisions/knowledge/k9", options: { method: "PUT", body: { expectedRevision: 9, label: "共享知识", source: { kind: "account", accountId: a1 }, kbIds: ["kb-1"], groupIds: ["g:2"] } } }]);
  expect(h.calls.filter((call: any) => call.path === "/provisions").length).toBe(2);
  expect(h.page.node.textContent).toContain("签发中");
  h.dispose();
});

describe("平台知识库共享", () => {
  test("platform source is explicit, read-only catalog driven, and an empty audience is labelled undistributed", async () => {
    const h = await harness("platform"); await h.page.refresh(); await click(h, "新增知识库供给");
    expect(h.byId("provision-knowledge-source").value).toBe("platform");
    expect(h.calls.some(call => call.path === "/knowledge/catalog?source=platform")).toBe(true);
    expect(h.page.node.querySelectorAll("input").some((node: any) => /url|token/iu.test(node.name))).toBe(false);
    h.input("provision-knowledge-knowledgeId", "platform-k"); h.input("provision-knowledge-label", "平台共享"); check(h, "provision-knowledge-kb:kb-platform");
    await click(h, "保存"); expect(h.document.body.textContent).toContain("未下发"); await click(h, "确认");
    expect(writes(h)[0].options.body).toMatchObject({ source: { kind: "platform" }, kbIds: ["kb-platform"], groupIds: [] });
    h.dispose();
  });

  test("disabled accounts stay visible but cannot be selected as a source", async () => {
    const h = await harness("platform"); await h.page.refresh(); await click(h, "新增知识库供给");
    const options = h.byId("provision-knowledge-source").options;
    const disabled = options.find((option: any) => option.value === `account:${c3}`);
    expect(disabled?.textContent).toContain("已停用"); expect(disabled?.disabled).toBe(true);
    expect(options.find((option: any) => option.value === "platform")?.disabled).toBe(false);
    h.dispose();
  });

  test("missing selected KBs survive catalog failures and can be removed by their real element reference", async () => {
    const h = await harness("supply", path => path.startsWith("/knowledge/catalog") ? Promise.reject(Object.assign(new Error("unavailable"), { status: 503 })) : undefined);
    await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    expect(h.page.node.textContent).toContain("知识服务不可用"); expect(h.page.node.textContent).not.toContain("尚无知识库");
    expect(h.byId("provision-knowledge-kb:kb-gone").checked).toBe(true);
    check(h, "provision-knowledge-kb:kb-gone", false);
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)[0].options.body).toMatchObject({ expectedRevision: 9, kbIds: ["kb-1"], source: { kind: "account", accountId: a1 } });
    h.dispose();
  });

  test("a new editor distinguishes catalog 503 from an empty catalog and rejects empty KB selection", async () => {
    const h = await harness("platform", path => path.startsWith("/knowledge/catalog") ? Promise.reject(Object.assign(new Error("unavailable"), { status: 503 })) : undefined);
    await h.page.refresh(); await click(h, "新增知识库供给");
    expect(h.page.node.textContent).toContain("知识服务不可用"); expect(h.page.node.textContent).not.toContain("尚无知识库");
    h.input("provision-knowledge-knowledgeId", "empty"); h.input("provision-knowledge-label", "空选择");
    await click(h, "保存"); expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("请勾选 1–64 个知识库");
    h.dispose();
  });

  test("source changes reload, clear source KBs with a hint, preserve the draft and the original dirty baseline", async () => {
    const h = await harness("supply"); await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    h.input("provision-knowledge-label", "切换来源草稿"); expect(h.page.isDirty()).toBe(true);
    h.input("provision-knowledge-source", `account:${b2}`, "change"); await flush();
    expect(h.calls.some(call => call.path === `/knowledge/catalog?source=account&accountId=${b2}`)).toBe(true);
    expect(h.byId("provision-knowledge-label").value).toBe("切换来源草稿");
    expect(h.byId("provision-knowledge-kb:kb-9").checked).toBe(false);
    expect(h.page.node.textContent).toContain("原来源的知识库选择已清除"); expect(h.page.isDirty()).toBe(true);
    const leaving = h.page.beforeLeave(); await flush(); await click(h, "继续编辑"); expect(await leaving).toBe(false);
    expect(h.byId("provision-knowledge-label").value).toBe("切换来源草稿");
    const discarding = h.page.beforeLeave(); await flush(); await click(h, "放弃并离开"); expect(await discarding).toBe(true);
    h.dispose();
  });

  test("409 retains the draft, requires reading the latest state, then retries with the new root revision", async () => {
    let conflict = true;
    const h = await harness("supply", (path, options, state) => {
      if (options?.method === "PUT" && conflict) {
        conflict = false; state.revision = 10; state.knowledge[0]!.label = "他人已修改";
        return Promise.reject(Object.assign(new Error("revision conflict"), { status: 409 }));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "编辑知识库供给 k1"); h.input("provision-knowledge-label", "我的冲突草稿");
    await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1);
    expect(h.byId("provision-knowledge-label").value).toBe("我的冲突草稿"); expect(h.page.node.textContent).toContain("读取最新状态");
    await click(h, "保存"); expect(writes(h)).toHaveLength(1);
    await click(h, "读取最新状态"); expect(h.page.node.textContent).toContain("他人已修改"); expect(h.byId("provision-knowledge-label").value).toBe("我的冲突草稿");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toHaveLength(2); expect(writes(h)[1].options.body.expectedRevision).toBe(10);
    h.dispose();
  });

  test("an unconfirmed write cannot replay before the draft reads real state", async () => {
    let fail = true;
    const h = await harness("supply", (path, options) => {
      if (options?.method === "PUT" && fail) { fail = false; return Promise.reject(new Error("network outcome unknown")); }
      return undefined;
    });
    await h.page.refresh(); await click(h, "编辑知识库供给 k1"); h.input("provision-knowledge-label", "未确认草稿");
    await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1);
    await click(h, "保存"); expect(writes(h)).toHaveLength(1);
    await click(h, "读取最新状态"); await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(2);
    h.dispose();
  });

  for (const kind of ["platform", "supply"] as const) for (const mode of ["edit", "new"] as const) {
    test(`${kind} ${mode} recognizes an unknown write already committed and never repeats its CAS PUT`, async () => {
      let unknown = true;
      const h = await harness(kind, (path, options, state) => {
        if (options?.method === "PUT" && unknown) {
          unknown = false;
          applyKnowledgePut(state, path, options.body);
          return Promise.reject(new Error("network outcome unknown after commit"));
        }
        return undefined;
      });
      await h.page.refresh();
      if (mode === "edit") {
        await click(h, "编辑知识库供给 k1");
        h.input("provision-knowledge-label", "已提交编辑草稿");
      } else {
        await click(h, "新增知识库供给");
        h.input("provision-knowledge-knowledgeId", "committed-new");
        h.input("provision-knowledge-label", "已提交新建草稿");
        check(h, "provision-knowledge-kb:kb-platform");
      }
      await click(h, "保存"); await click(h, "确认");
      expect(writes(h)).toHaveLength(1); expect(h.state.revision).toBe(10);
      await click(h, "读取最新状态");
      if (h.page.node.querySelector("#provision-knowledge")) {
        await click(h, "保存"); await confirmIfShown(h);
      }
      expect(writes(h)).toHaveLength(1);
      expect(h.state.revision).toBe(10);
      expect(h.page.node.querySelector("#provision-knowledge")).toBeNull();
      expect(h.page.node.textContent).toContain(mode === "edit" ? "已提交编辑草稿" : "已提交新建草稿");
      h.dispose();
    });
  }

  for (const kind of ["platform", "supply"] as const) test(`${kind} unknown committed recovery stays bound to the submitted ID after the new draft ID changes`, async () => {
    let unknown = true;
    const h = await harness(kind, (path, options, state) => {
      if (options?.method === "PUT" && unknown) {
        unknown = false;
        applyKnowledgePut(state, path, options.body);
        return Promise.reject(new Error("network outcome unknown after commit"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "新增知识库供给");
    h.input("provision-knowledge-knowledgeId", "committed-a"); h.input("provision-knowledge-label", "原提交对象");
    check(h, "provision-knowledge-kb:kb-platform");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1); expect(h.state.revision).toBe(10);
    h.input("provision-knowledge-knowledgeId", "different-b");
    await click(h, "读取最新状态");
    expect(h.page.node.textContent).toContain("committed-a");
    expect(h.page.node.textContent).toContain("上次实际提交 ID");
    await click(h, "保存"); await confirmIfShown(h);
    expect(writes(h)).toHaveLength(1);
    expect(h.state.knowledge.map(item => item.knowledgeId)).toContain("committed-a");
    expect(h.state.knowledge.map(item => item.knowledgeId)).not.toContain("different-b");
    expect(h.page.node.querySelector("#provision-knowledge")).not.toBeNull();
    h.dispose();
  });

  for (const outcome of ["conflict", "unknown"] as const) test(`${outcome} recovery action and draft survive a source remount`, async () => {
    let fail = true;
    const h = await harness("supply", (_path, options, state) => {
      if (options?.method === "PUT" && fail) {
        fail = false; state.revision++;
        return Promise.reject(outcome === "conflict" ? Object.assign(new Error("revision conflict"), { status: 409 }) : new Error("network outcome unknown"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    h.input("provision-knowledge-label", "remount 后仍保留的草稿");
    await click(h, "保存"); await click(h, "确认");
    h.input("provision-knowledge-source", "platform", "change"); await flush();
    expect(h.byId("provision-knowledge-label").value).toBe("remount 后仍保留的草稿");
    expect(h.byId("provision-knowledge-source").value).toBe("platform");
    expect(h.page.node.textContent).toContain("读取最新状态");
    await click(h, "读取最新状态");
    expect(h.byId("provision-knowledge-label").value).toBe("remount 后仍保留的草稿");
    expect(h.page.node.textContent).toContain("草稿已保留");
    expect(writes(h)).toHaveLength(1);
    h.dispose();
  });

  test("an old readLatest cannot clear a newer source catalog busy guard or pollute its mount", async () => {
    const latest = deferred<unknown>(), platformCatalog = deferred<unknown>();
    let fail = true, rootReads = 0;
    const h = await harness("supply", (path, options, state) => {
      if (options?.method === "PUT" && fail) { fail = false; return Promise.reject(new Error("network outcome unknown")); }
      if (path === "/provisions" && !options?.method && ++rootReads === 2) return latest.promise;
      if (path === "/knowledge/catalog?source=platform") return platformCatalog.promise;
      return undefined;
    });
    await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    h.input("provision-knowledge-label", "交错请求草稿");
    await click(h, "保存"); await click(h, "确认");
    h.button("读取最新状态").click(); await flush();
    h.input("provision-knowledge-source", "platform", "change"); await flush();
    expect(h.page.isBusy()).toBe(true);
    latest.resolve(root()); await flush();
    expect(h.page.isBusy()).toBe(true);
    expect(await h.page.beforeLeave()).toBe(false);
    platformCatalog.resolve(catalogs.platform); await flush();
    expect(h.byId("provision-knowledge-source").value).toBe("platform");
    expect(h.byId("provision-knowledge-label").value).toBe("交错请求草稿");
    expect(h.byId("provision-knowledge-kb:kb-platform")).toBeTruthy();
    expect(h.page.node.textContent).not.toContain("已读取最新状态（修订");
    expect(h.page.node.textContent).toContain("读取最新状态");
    h.dispose();
  });

  for (const kind of ["platform", "supply"] as const) for (const revision of [0, -1, "9", undefined]) {
    test(`${kind} rejects invalid loaded root revision ${String(revision)} before opening a knowledge editor`, async () => {
      const h = await harness(kind, path => path === "/provisions" ? { ...root(), revision } : undefined);
      await h.page.refresh(); await click(h, "新增知识库供给");
      expect(h.page.node.querySelector("#provision-knowledge")).toBeNull();
      expect(h.page.node.textContent).toContain("有效修订");
      expect(writes(h)).toHaveLength(0);
      h.dispose();
    });
  }

  for (const revision of [0, -1, "9", undefined]) test(`knowledge delete refuses invalid revision ${String(revision)} before any write`, async () => {
    const calls: unknown[] = [];
    const write = async (...args: unknown[]) => { calls.push(args); return {}; };
    await expect(removeKnowledgeProvision(write, revision as number, "k1", 1)).rejects.toThrow("有效修订");
    expect(calls).toHaveLength(0);
  });

  test("invalid source keys are rejected by validation and never fall back to a platform PUT", async () => {
    for (const source of ["account:", "not-a-source", "account:missing"]) {
      const h = await harness("platform"); await h.page.refresh(); await click(h, "新增知识库供给");
      h.input("provision-knowledge-knowledgeId", "invalid-source"); h.input("provision-knowledge-label", "非法来源");
      check(h, "provision-knowledge-kb:kb-platform");
      h.byId("provision-knowledge-source").value = source;
      await click(h, "保存");
      const confirmation = h.document.body.querySelectorAll("button").find((node: any) => node.textContent === "确认" && !node.hidden);
      if (confirmation) { confirmation.click(); await flush(); }
      expect(writes(h)).toHaveLength(0);
      expect(h.page.node.textContent).toContain("有效来源");
      h.dispose();
    }
  });

  test("knowledgeSource strictly prefers canonical source and upgrades only UUID legacy accounts", () => {
    expect(knowledgeSource({ source: { kind: "platform" } })).toEqual({ kind: "platform" });
    expect(knowledgeSource({ source: { kind: "account", accountId: a1 } })).toEqual({ kind: "account", accountId: a1 });
    expect(knowledgeSource({ sourceAccountId: a1 })).toEqual({ kind: "account", accountId: a1 });
    const malformed = [
      {}, { source: undefined }, { source: null }, { source: "" }, { source: "platform" }, { source: [] }, { source: {} },
      { source: null, sourceAccountId: a1 }, { source: "", sourceAccountId: a1 }, { source: undefined, sourceAccountId: a1 },
      { source: { kind: "account" } }, { source: { kind: "account", accountId: "" } },
      { source: { kind: "account", accountId: "   " } }, { source: { kind: "account", accountId: 42 } },
      { source: { kind: "account", accountId: "a1" } }, { sourceAccountId: "a1" },
      { source: { kind: "platform", accountId: a1 } }, { source: { kind: "platform", extra: true } },
      { source: { kind: "account", accountId: a1, extra: true } },
      { source: { kind: "unknown" } }, { sourceAccountId: "" }, { sourceAccountId: "   " }, { sourceAccountId: 42 },
    ];
    for (const item of malformed) expect(() => knowledgeSource(item as any), JSON.stringify(item)).toThrow("来源数据无效");
  });

  test("platform and supply projections never let legacy sourceAccountId mask malformed canonical source", async () => {
    const malformed = [
      { source: { kind: "account" } }, { source: {} }, { source: "account" }, { source: null, sourceAccountId: a1 },
      { source: "", sourceAccountId: a1 }, { source: undefined, sourceAccountId: a1 },
      { source: { kind: "platform", accountId: a1, extra: true } },
      { source: { kind: "account", accountId: a1, extra: true } },
      { source: { kind: "account", accountId: "legacy-non-uuid" }, sourceAccountId: a1 },
    ];
    for (const kind of ["platform", "supply"] as const) for (const dto of malformed) {
      const h = await harness(kind, path => path === "/provisions" ? {
        ...root(), knowledge: [{ ...existing(), ...dto }],
      } : undefined);
      await h.page.refresh();
      await click(h, "编辑知识库供给 k1");
      await click(h, "保存"); await confirmIfShown(h);
      expect(writes(h), `${kind}: ${JSON.stringify(dto)}`).toHaveLength(0);
      expect(h.page.node.textContent).toContain("来源数据无效");
      expect(h.page.node.textContent).toContain("不能按平台来源处理");
      h.dispose();
    }
  });

  test("only the original disabled source may be retained while editing", async () => {
    const disabledState = (path: string) => {
      if (path === "/provisions") return { ...root(), knowledge: [{ ...existing(), source: { kind: "account", accountId: c3 }, kbIds: ["kb-1"] }] };
      if (path === "/users") return [...users, { userId: d4, username: "disabled-other", displayName: "另一停用账号", enabled: false }];
      if (path === `/knowledge/catalog?source=account&accountId=${c3}`) return { ...catalogs[a1] as object, source: { kind: "account", accountId: c3 } };
      return undefined;
    };
    const h = await harness("supply", disabledState); await h.page.refresh(); await click(h, "编辑知识库供给 k1");
    expect(h.byId("provision-knowledge-source").value).toBe(`account:${c3}`);
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1); expect(writes(h)[0].options.body.source).toEqual({ kind: "account", accountId: c3 });
    h.dispose();

    const other = await harness("supply", disabledState); await other.page.refresh(); await click(other, "编辑知识库供给 k1");
    other.byId("provision-knowledge-source").value = `account:${d4}`;
    await click(other, "保存"); await confirmIfShown(other);
    expect(writes(other)).toHaveLength(0); expect(other.page.node.textContent).toContain("停用账号不能作为新来源");
    other.dispose();
  });

  for (const outcome of ["conflict", "unknown"] as const) test(`an existing provision deleted before ${outcome} recovery cannot be recreated from its draft`, async () => {
    let fail = true;
    const h = await harness("supply", (path, options, state) => {
      if (options?.method === "PUT" && fail) {
        fail = false; state.revision = 10; state.knowledge = [];
        return Promise.reject(outcome === "conflict" ? Object.assign(new Error("revision conflict"), { status: 409 }) : new Error("network outcome unknown"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "编辑知识库供给 k1"); h.input("provision-knowledge-label", "删除前草稿");
    await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1);
    await click(h, "读取最新状态");
    expect(h.byId("provision-knowledge-label").value).toBe("删除前草稿");
    await click(h, "保存");
    const confirmation = h.document.body.querySelectorAll("button").find((node: any) => node.textContent === "确认" && !node.hidden);
    if (confirmation) { confirmation.click(); await flush(); }
    expect(writes(h)).toHaveLength(1);
    expect(h.page.node.textContent).toContain("已删除");
    expect(h.page.node.textContent).toContain("关闭");
    expect(h.page.node.textContent).toContain("新建");
    h.dispose();
  });

  test("a new provision whose unknown result is absent after rereading may still be created explicitly", async () => {
    let fail = true;
    const h = await harness("platform", (_path, options, state) => {
      if (options?.method === "PUT" && fail) { fail = false; state.revision = 10; return Promise.reject(new Error("network outcome unknown")); }
      return undefined;
    });
    await h.page.refresh(); await click(h, "新增知识库供给");
    h.input("provision-knowledge-knowledgeId", "new-after-unknown"); h.input("provision-knowledge-label", "新建草稿");
    check(h, "provision-knowledge-kb:kb-platform");
    await click(h, "保存"); await click(h, "确认"); expect(writes(h)).toHaveLength(1);
    await click(h, "读取最新状态"); await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toHaveLength(2); expect(writes(h)[1].options.body.expectedRevision).toBe(10);
    h.dispose();
  });

  test("empty groups do not hide active, revoking or legacy distribution facts", async () => {
    const distribution = (activeAccounts: number, pendingRevokeCount: number) => ({ authorizedAccounts: activeAccounts, activeAccounts, pendingIssueAccounts: 0, pendingRevokeCount });
    const h = await harness("platform", path => path === "/provisions" ? {
      revision: 9, providers: [], channels: [], knowledge: [
        { ...existing(), knowledgeId: "empty-active", groupIds: [], distribution: distribution(2, 0) },
        { ...existing(), knowledgeId: "empty-revoking", groupIds: [], distribution: distribution(0, 1) },
        { ...existing(), knowledgeId: "empty-legacy", groupIds: [], distribution: undefined, distributedAccounts: 3 },
        { ...existing(), knowledgeId: "empty-never", groupIds: [], distribution: distribution(0, 0), distributedAccounts: 0 },
      ],
    } : undefined);
    await h.page.refresh();
    const rows = h.page.node.querySelectorAll("tr");
    const row = (id: string) => rows.find((node: any) => node.textContent.includes(id))!;
    expect(row("empty-active").textContent).toContain("已共享 2");
    expect(row("empty-revoking").textContent).toContain("撤权中 1");
    expect(row("empty-legacy").textContent).toContain("曾下发 3");
    expect(row("empty-never").textContent).toContain("未共享 · 未下发");
    h.dispose();
  });

  for (const fixture of [
    { id: "blocked-active", expected: "已共享 2", activeAccounts: 2, pendingRevokeCount: 0, distributedAccounts: 0 },
    { id: "blocked-revoking", expected: "撤权中 1", activeAccounts: 0, pendingRevokeCount: 1, distributedAccounts: 0 },
    { id: "blocked-legacy", expected: "曾下发 3", activeAccounts: 0, pendingRevokeCount: 0, distributedAccounts: 3 },
  ]) test(`empty groups keep ${fixture.id} facts alongside a blocked source`, async () => {
    const h = await harness("platform", path => path === "/provisions" ? {
      revision: 9, providers: [], channels: [], knowledge: [{
        ...existing(), knowledgeId: fixture.id, groupIds: [], distributedAccounts: fixture.distributedAccounts,
        distribution: {
          authorizedAccounts: fixture.activeAccounts, activeAccounts: fixture.activeAccounts,
          pendingIssueAccounts: 0, pendingRevokeCount: fixture.pendingRevokeCount, blockedReason: "source_disabled",
        },
      }],
    } : undefined);
    await h.page.refresh();
    const row = h.page.node.querySelectorAll("tr").find((node: any) => node.textContent.includes(fixture.id))!;
    expect(row.textContent).toContain(fixture.expected);
    expect(row.textContent).toContain("来源已停用");
    expect(row.textContent).not.toContain("未共享 · 未下发");
    if (!fixture.activeAccounts) expect(row.textContent).not.toContain("已共享");
    h.dispose();
  });

  test("blocked reasons use independent Chinese labels without erasing active or pending facts", async () => {
    const fixtures = [
      ["source_unavailable", "来源不可用"],
      ["legacy_issuer_unverified", "旧版签发未验证"],
      ["revoke_unavailable", "撤权不可用"],
      ["state_unreadable", "共享状态不可读"],
      ["future_backend_reason", "共享受阻"],
    ] as const;
    const h = await harness("platform", path => path === "/provisions" ? {
      revision: 9, providers: [], channels: [], knowledge: fixtures.map(([blockedReason], index) => ({
        ...existing(), knowledgeId: `blocked-${index}`, groupIds: [],
        distribution: { authorizedAccounts: 2, activeAccounts: 1, pendingIssueAccounts: 1, pendingRevokeCount: index === 2 ? 1 : 0, blockedReason },
      })),
    } : undefined);
    await h.page.refresh();
    for (const [index, [reason, label]] of fixtures.entries()) {
      const row = h.page.node.querySelectorAll("tr").find((node: any) => node.textContent.includes(`blocked-${index}`))!;
      expect(row.textContent, reason).toContain(label);
      expect(row.textContent).toContain("已共享 1");
      expect(row.textContent).toContain("签发中 1");
      if (reason !== "source_unavailable") expect(row.textContent).not.toContain("源不可用（");
    }
    h.dispose();
  });

  test("distribution facts and legacy DTOs use conservative, distinct labels", async () => {
    const h = await harness("platform", path => path === "/provisions" ? {
      revision: 9, providers: [], channels: [], knowledge: [
        { ...existing(), knowledgeId: "shared", distribution: { authorizedAccounts: 3, activeAccounts: 3, pendingIssueAccounts: 0, pendingRevokeCount: 0 } },
        { ...existing(), knowledgeId: "issuing", distribution: { authorizedAccounts: 3, activeAccounts: 1, pendingIssueAccounts: 2, pendingRevokeCount: 0 } },
        { ...existing(), knowledgeId: "revoking", distribution: { authorizedAccounts: 3, activeAccounts: 1, pendingIssueAccounts: 0, pendingRevokeCount: 2 } },
        { ...existing(), knowledgeId: "blocked", distribution: { authorizedAccounts: 0, activeAccounts: 0, pendingIssueAccounts: 0, pendingRevokeCount: 0, blockedReason: "source_disabled" } },
        { ...existing(), knowledgeId: "empty", groupIds: [], distribution: { authorizedAccounts: 0, activeAccounts: 0, pendingIssueAccounts: 0, pendingRevokeCount: 0 } },
        { knowledgeId: "legacy", label: "旧记录", sourceAccountId: a1, kbIds: ["kb-1"], groupIds: ["g:1"], distributedAccounts: 4 },
      ],
    } : undefined);
    await h.page.refresh(); const text = h.page.node.textContent;
    for (const part of ["已共享 3", "签发中 2", "撤权中 2", "来源已停用", "未下发", "当前共享状态待核对"]) expect(text).toContain(part);
    expect(text).not.toContain("旧记录 · legacy已共享 4");
    h.dispose();
  });
});
