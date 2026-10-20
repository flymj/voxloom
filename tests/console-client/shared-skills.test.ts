import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const installation = { installationId: "i1", workspaceId: "workspace-i1", provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "active", enabled: true, revision: 7, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [], codingWorkspaceId: null, dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccess: "inherit", sharedMcp: [], groupShareMode: "none" };
const candidates = [{ accountId: "acc1", displayName: "Alice", plugins: [], mcpServers: [] }, { accountId: "acc2", displayName: "Bob", plugins: [], mcpServers: [] }];
const grant = (extra: Record<string, unknown> = {}) => ({ grantId: "g-1", family: "skill", status: "active", revision: 3, principal: { kind: "account", accountId: "acc1" }, items: [{ kind: "skill", name: "alpha" }], ...extra });
interface Opts { kind?: string; grants?: any[]; operator?: boolean; library?: string[]; write?: (path: string, options: any) => unknown }
async function open(opts: Opts = {}) {
  let grants = opts.grants ?? [];
  const h = await featureHarness("./features/installations/index.ts", "createInstallationsPage", async (path, options) => {
    if (path.startsWith("/grants") && options?.method) { const r = opts.write?.(path, options); if (r instanceof Error) throw r; if (options.method === "DELETE") grants = []; return r ?? { grant: grant() }; }
    if (path.startsWith("/grants")) return { grants };
    if (path.startsWith("/skill-library")) return { owner: "account:acc1", entries: (opts.library ?? ["alpha", "beta", "gamma"]).map(name => ({ name })), audit: [] };
    if (path.endsWith("/group-sharing/candidates")) return { candidates };
    if (options?.method) return installation;
    if (path === "/installations") return [installation];
    if (path === "/conversations/discovered") return [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing", ...(opts.kind ? { conversationKind: opts.kind } : {}) }];
    if (path === "/agents") return [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: [] }];
    return [];
  }, opts.operator ?? true);
  await h.page.refresh();
  (h.page.node.querySelectorAll("tr") as any[]).find(r => r.dataset.rowId === JSON.stringify(["c1", "g1"]))!.click(); await flush();
  // The sharing section lives in the 群共享 fold of the session detail.
  const head = (h.page.node.querySelectorAll(".vl-fold-head") as any[]).find(n => n.textContent.includes("群共享"));
  if (head && !head.parentNode.className.includes("open")) { head.click(); await flush(); await flush(); }
  return h;
}
const apiError = (code: string, extra: Record<string, unknown> = {}, status = 409) => Object.assign(new Error(code), { status, code, extra });
const tick = (h: Awaited<ReturnType<typeof open>>, id: string, on = true) => { const box = h.byId(id); box.checked = on; box.dispatch("change"); };
const grantCalls = (h: Awaited<ReturnType<typeof open>>) => h.calls.filter((c: any) => c.options?.method && c.path.startsWith("/grants"));

test("the subsection shows for operators on group installations only", async () => {
  for (const [opts, shown] of [[{}, true], [{ kind: "direct" }, false], [{ operator: false }, false]] as const) {
    const h = await open(opts as Opts);
    // A participant still reads a 共享 Skill summary line (R9); only the editable subsection is operator-only.
    expect(h.page.node.querySelectorAll("*").some((n: any) => n.dataset?.section === "shared-skills")).toBe(shown); h.dispose();
  }
});

test("lists the current grant with its status and queries it by audience", async () => {
  const h = await open({ grants: [grant({ status: "suspended", items: [{ kind: "skill_library", all: true }] })] });
  expect(h.calls.some((c: any) => c.path === "/grants?family=skill&audience=installation%3Ai1")).toBe(true);
  const text = h.page.node.textContent;
  for (const part of ["Alice：整个 Skill 库", "已暂停"]) expect(text).toContain(part);
  h.dispose();
  const active = await open({ grants: [grant()] });
  expect(active.page.node.textContent).toContain("Alice：指定 Skill：alpha"); expect(active.page.node.textContent).toContain("生效"); active.dispose();
});

test("create a subset: preview comes first, 我已了解 gates the save, then POST carries the acknowledgement", async () => {
  let first = true;
  const h = await open({ write: (path, options) => { if (first && !options.body.acknowledged) { first = false; return apiError("confirmation_required", { preview: "本群所有成员将可以使用 Alice 的以下 Skill：beta", changes: ["beta"] }); } } });
  h.input("shared-skills-source", "acc1", "change"); await flush();
  tick(h, "shared-skills-mode-pick"); await flush();
  expect(h.button("保存共享 Skill").disabled).toBe(true);
  tick(h, "shared-skills-name-beta"); tick(h, "shared-skills-name-gamma");
  h.button("保存共享 Skill").click(); await flush();
  expect(grantCalls(h)).toHaveLength(1);
  expect(grantCalls(h)[0]!.options.body).toEqual({ family: "skill", principal: "account:acc1", audience: { kind: "installation_members", installationId: "i1" }, items: [{ kind: "skill", name: "beta" }, { kind: "skill", name: "gamma" }] });
  expect(h.page.node.textContent).toContain("以下 Skill：beta"); expect(h.button("保存共享 Skill").disabled).toBe(true);
  tick(h, "shared-skills-ack"); expect(h.button("保存共享 Skill").disabled).toBe(false);
  h.button("保存共享 Skill").click(); await flush();
  expect(grantCalls(h)).toHaveLength(2);
  expect(grantCalls(h)[1]!.options.body.acknowledged).toEqual(["grant:skill"]);
  expect(h.page.node.textContent).toContain("Skill 共享已保存"); h.dispose();
});

test("whole-library mode sends a skill_library item; an existing grant is updated with its revision", async () => {
  const h = await open({ grants: [grant()] });
  h.input("shared-skills-source", "acc1", "change"); await flush();
  expect(h.byId("shared-skills-mode-pick").checked).toBe(true); expect(h.byId("shared-skills-name-alpha").checked).toBe(true);
  tick(h, "shared-skills-mode-all"); await flush();
  h.button("保存共享 Skill").click(); await flush();
  const call = grantCalls(h)[0]!;
  expect([call.path, call.options.method]).toEqual(["/grants/g-1", "PUT"]);
  expect(call.options.body).toEqual({ items: [{ kind: "skill_library", all: true }], expectedRevision: 3 }); h.dispose();
});

test("a revision conflict reloads; a server error is explained", async () => {
  const h = await open({ grants: [grant()], write: () => apiError("grant_revision_conflict") });
  h.input("shared-skills-source", "acc1", "change"); await flush(); tick(h, "shared-skills-mode-all"); await flush();
  h.button("保存共享 Skill").click(); await flush();
  expect(h.page.node.textContent).toContain("已被修改"); h.dispose();
  const bad = await open({ write: () => apiError("grant_audience_invalid", {}, 400) });
  bad.input("shared-skills-source", "acc2", "change"); await flush(); tick(bad, "shared-skills-mode-all"); await flush();
  bad.button("保存共享 Skill").click(); await flush();
  expect(bad.page.node.textContent).toContain("grant_audience_invalid"); bad.dispose();
});

test("revoke sends DELETE with expectedRevision and clears the row", async () => {
  const h = await open({ grants: [grant()] });
  h.button("撤销").click(); await flush();
  const call = grantCalls(h)[0]!;
  expect([call.path, call.options.method]).toEqual(["/grants/g-1?expectedRevision=3", "DELETE"]);
  expect(h.page.node.textContent).toContain("已撤销"); expect(h.page.node.textContent).toContain("目前没有来自账号的 Skill 共享"); h.dispose();
});
