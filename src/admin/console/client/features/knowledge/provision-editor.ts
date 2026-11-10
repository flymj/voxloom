import type { FeatureContext } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button, el, note, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";

export type KnowledgeSource = { kind: "platform" } | { kind: "account"; accountId: string };
export type KnowledgeDistribution = {
  authorizedAccounts: number;
  activeAccounts: number;
  pendingIssueAccounts: number;
  pendingRevokeCount: number;
  blockedReason?: string;
};
export type KnowledgeProvision = {
  knowledgeId: string;
  label: string;
  source?: KnowledgeSource;
  /** Legacy read DTO; writes always use source. */
  sourceAccountId?: string;
  kbIds: string[];
  groupIds: string[];
  distributedAccounts: number;
  distribution?: KnowledgeDistribution;
};
export type KnowledgeUser = { userId: string; username: string; displayName?: string; enabled: boolean };
export type KnowledgeGroup = { groupId: string; name: string };
type CatalogKb = { kbId: string; name: string; queryable: boolean; docs: number };
type KnowledgeForm = ReturnType<typeof createFeatureForm>;
type Draft = { knowledgeId: string; label: string; source: KnowledgeSource; kbIds: string[]; groupIds: string[] };

export interface KnowledgeProvisionEditorHost {
  readonly epoch: number;
  readonly users: KnowledgeUser[];
  readonly groups: KnowledgeGroup[];
  revision(): number;
  find(knowledgeId: string): KnowledgeProvision | undefined;
  guard(epoch: number): void;
  clear(): void;
  setLoading(loading: boolean): void;
  open(definition: FeatureFormDefinition): KnowledgeForm;
  reload(): Promise<void>;
  write(path: string, body: object, impact: string, epoch: number, method: "PUT"): Promise<unknown>;
}

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;
const text = (values: FormValues, key: string) => String(values[key] ?? "").trim();
const uniqueSorted = (values: string[]) => [...new Set(values)].sort();
const INVALID_SOURCE_MESSAGE = "知识来源数据无效；不能按平台来源处理，请重新读取或修复数据。";
const INVALID_REVISION_MESSAGE = "知识库供给缺少有效修订；请重新读取后再写入，不能省略并发校验。";
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

export function requireKnowledgeRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new ApiError(0, "invalid_revision", INVALID_REVISION_MESSAGE);
  return value as number;
}

export function knowledgeSource(item: Pick<KnowledgeProvision, "source" | "sourceAccountId">): KnowledgeSource {
  if (own(item, "source")) {
    const source = item.source as unknown;
    if (typeof source === "object" && source !== null && !Array.isArray(source)) {
      const candidate = source as { kind?: unknown; accountId?: unknown };
      const keys = Object.keys(source);
      if (candidate.kind === "platform" && keys.length === 1 && keys[0] === "kind") return { kind: "platform" };
      if (candidate.kind === "account" && keys.length === 2 && keys.includes("kind") && keys.includes("accountId")
        && typeof candidate.accountId === "string" && ACCOUNT_ID.test(candidate.accountId)) {
        return { kind: "account", accountId: candidate.accountId };
      }
    }
    throw new ApiError(0, "invalid_source", INVALID_SOURCE_MESSAGE);
  }
  if (typeof item.sourceAccountId === "string" && ACCOUNT_ID.test(item.sourceAccountId)) {
    return { kind: "account", accountId: item.sourceAccountId };
  }
  throw new ApiError(0, "invalid_source", INVALID_SOURCE_MESSAGE);
}

function knowledgeItemSourceLabel(item: Pick<KnowledgeProvision, "source" | "sourceAccountId">, users: KnowledgeUser[]): string {
  try { return knowledgeSourceLabel(knowledgeSource(item), users); }
  catch { return "来源数据无效（禁止保存）"; }
}

export function knowledgeSourceKey(source: KnowledgeSource): string {
  return source.kind === "platform" ? "platform" : "account:" + source.accountId;
}

function sourceFromKey(value: string): KnowledgeSource | null {
  if (value === "platform") return { kind: "platform" };
  if (value.startsWith("account:") && ACCOUNT_ID.test(value.slice(8))) return { kind: "account", accountId: value.slice(8) };
  return null;
}

function sourceValidationError(source: KnowledgeSource | null, original: KnowledgeSource, editing: boolean, users: KnowledgeUser[]): string | null {
  if (!source) return "请选择有效来源。";
  if (source.kind === "account") {
    const account = users.find(user => user.userId === source.accountId);
    if (!account) return "请选择有效来源账号。";
    if (!account.enabled && (!editing || knowledgeSourceKey(source) !== knowledgeSourceKey(original))) return "停用账号不能作为新来源。";
  }
  return null;
}

export function knowledgeSourceLabel(source: KnowledgeSource, users: KnowledgeUser[]): string {
  if (source.kind === "platform") return "平台自身";
  const user = users.find(item => item.userId === source.accountId);
  return user ? (user.displayName || user.username) : source.accountId;
}

export function knowledgeDistributionLabel(item: KnowledgeProvision): string {
  const state = item.distribution;
  if (!state) {
    if (item.distributedAccounts > 0) return `曾下发 ${item.distributedAccounts} 个账号；当前共享状态待核对`;
    return item.groupIds.length ? "当前共享状态待核对" : "未共享 · 未下发";
  }
  const blockedLabels: Record<string, string> = {
    source_disabled: "来源已停用",
    source_unavailable: "来源不可用",
    legacy_issuer_unverified: "旧版签发未验证",
    revoke_unavailable: "撤权不可用",
    state_unreadable: "共享状态不可读",
  };
  const blocked = state.blockedReason ? (blockedLabels[state.blockedReason] ?? "共享受阻") + "（" + state.blockedReason + "）" : "";
  const withBlocked = (label: string) => blocked ? label + " · " + blocked : label;
  const parts: string[] = [];
  if (state.activeAccounts > 0) parts.push("已共享 " + state.activeAccounts);
  if (state.pendingIssueAccounts > 0) parts.push("签发中 " + state.pendingIssueAccounts);
  if (state.pendingRevokeCount > 0) parts.push("撤权中 " + state.pendingRevokeCount);
  if (parts.length) return withBlocked(parts.join(" · "));
  if (item.distributedAccounts > 0) return withBlocked(`曾下发 ${item.distributedAccounts} 个账号；当前未共享`);
  if (state.authorizedAccounts > 0) return withBlocked(`已授权 ${state.authorizedAccounts} 个账号；当前共享状态待核对`);
  return blocked || "未共享 · 未下发";
}

export function renderKnowledgeProvisions(args: {
  knowledge: KnowledgeProvision[];
  users: KnowledgeUser[];
  groups: KnowledgeGroup[];
  edit(id: string): void;
  remove(id: string): void;
}): HTMLElement {
  const panel = el("section", "panel"), title = el("div", "panel-title");
  title.append(el("h2", "", "知识库"), el("span", "", "从平台或账号的只读目录选择知识库，按用户组共享；保存配置不代表签发完成。"));
  panel.append(title);
  const table = el("table", "agents-table fluid"), head = el("tr");
  for (const label of ["供给", "来源", "知识库", "用户组", "共享状态", "操作"]) head.append(el("th", "", label));
  table.append(head);
  const groupLabel = (id: string) => args.groups.find(group => group.groupId === id)?.name ?? id;
  for (const item of args.knowledge) {
    const id = item.knowledgeId, row = el("tr"), actions = el("td");
    actions.append(button("编辑知识库供给 " + id, () => args.edit(id)), button("删除知识库供给 " + id, () => args.remove(id)));
    row.append(
      el("td", "", item.label + " · " + id),
      el("td", "", knowledgeItemSourceLabel(item, args.users)),
      el("td", "", item.kbIds.length + " 个"),
      el("td", "", item.groupIds.map(groupLabel).join("、") || "未下发"),
      el("td", "", knowledgeDistributionLabel(item)),
      actions,
    );
    table.append(row);
  }
  panel.append(tableScroll(table));
  if (!args.knowledge.length) panel.append(note("尚无知识库供给。"));
  return panel;
}

export async function removeKnowledgeProvision(
  write: (path: string, body: object, impact: string, epoch: number, method?: "POST" | "PUT") => Promise<unknown>,
  revision: number, id: string, epoch: number,
): Promise<void> {
  const expectedRevision = requireKnowledgeRevision(revision);
  await write("/provisions/knowledge/" + encodeURIComponent(id) + "/delete", { expectedRevision },
    `删除知识库供给 ${id}？已下发给成员的受限令牌将被撤销，相关 Agent 将失去该知识库。`, epoch, "POST");
}

function comparableDraft(draft: Omit<Draft, "source"> & { source: KnowledgeSource | null }): string | null {
  if (!draft.source) return null;
  return JSON.stringify({
    knowledgeId: draft.knowledgeId,
    label: draft.label.trim(),
    source: knowledgeSourceKey(draft.source),
    kbIds: uniqueSorted(draft.kbIds),
    groupIds: uniqueSorted(draft.groupIds),
  });
}

function comparableProvision(item: KnowledgeProvision): string | null {
  try {
    return comparableDraft({
      knowledgeId: item.knowledgeId,
      label: item.label,
      source: knowledgeSource(item),
      kbIds: item.kbIds,
      groupIds: item.groupIds,
    });
  } catch {
    return null;
  }
}

function describeLatest(item: KnowledgeProvision | undefined, users: KnowledgeUser[], groups: KnowledgeGroup[]): string {
  if (!item) return "该供给已不存在；请关闭草稿后重新核对。";
  const names = item.groupIds.map(id => groups.find(group => group.groupId === id)?.name ?? id).join("、") || "未下发";
  return `${item.label} · ${knowledgeItemSourceLabel(item, users)} · ${item.kbIds.length} 个知识库 · ${names} · ${knowledgeDistributionLabel(item)}`;
}

/** Opens the one knowledge-sharing editor used by both the platform and supply pages. */
export async function openKnowledgeProvisionEditor(ctx: FeatureContext, host: KnowledgeProvisionEditorHost, item?: KnowledgeProvision): Promise<void> {
  let itemSource: KnowledgeSource | undefined;
  if (item) {
    try { itemSource = knowledgeSource(item); }
    catch {
      host.open({
        id: "provision-knowledge", title: "编辑知识库供给 · " + item.knowledgeId,
        fields: [
          { key: "knowledgeId", label: "供给 ID", disabled: true },
          { key: "label", label: "名称", disabled: true },
        ],
        initial: { knowledgeId: item.knowledgeId, label: item.label },
        extra: note(INVALID_SOURCE_MESSAGE), leaveBehavior: "discard_only",
        validate: () => INVALID_SOURCE_MESSAGE,
        async submit() { throw new ApiError(0, "invalid_source", INVALID_SOURCE_MESSAGE); },
      });
      return;
    }
  }
  const original: Draft = item ? {
    knowledgeId: item.knowledgeId, label: item.label, source: itemSource!, kbIds: [...item.kbIds], groupIds: [...item.groupIds],
  } : { knowledgeId: "", label: "", source: { kind: "platform" }, kbIds: [], groupIds: [] };
  const baseline = JSON.stringify({ ...original, kbIds: uniqueSorted(original.kbIds), groupIds: uniqueSorted(original.groupIds) });
  let form: KnowledgeForm, generation = 0, needsReview = false, deleted = false;
  let confirmedDraft: string | null = null, recoveryMessage = "", loadingOperations = 0, pendingKnowledgeId: string | null = null;
  let kbFields: Array<{ key: string }> = [], groupFields: Array<{ key: string }> = [];
  let recovery = el("div");

  function beginLoading(): () => void {
    loadingOperations++;
    if (loadingOperations === 1) host.setLoading(true);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      loadingOperations--;
      if (loadingOperations === 0) host.setLoading(false);
    };
  }

  function control(key: string): HTMLInputElement | HTMLSelectElement {
    const id = "provision-knowledge-" + key;
    const node = Array.from(form.node.querySelectorAll("*")).find((candidate: any) => candidate.id === id);
    if (!node) throw new Error("Missing knowledge editor control " + key);
    return node as HTMLInputElement | HTMLSelectElement;
  }
  function readDraft(): Omit<Draft, "source"> & { source: KnowledgeSource | null } {
    return {
      knowledgeId: item?.knowledgeId ?? control("knowledgeId").value.trim(),
      label: control("label").value,
      source: sourceFromKey(control("source").value),
      kbIds: kbFields.filter(field => (control(field.key) as HTMLInputElement).checked).map(field => field.key.slice(3)),
      groupIds: groupFields.filter(field => (control(field.key) as HTMLInputElement).checked).map(field => field.key.slice(6)),
    };
  }
  function dirtyBeyondFormBaseline(): boolean {
    const draft = readDraft();
    return JSON.stringify({ ...draft, kbIds: uniqueSorted(draft.kbIds), groupIds: uniqueSorted(draft.groupIds) }) !== baseline;
  }
  async function catalog(source: KnowledgeSource, epoch: number): Promise<{ kbs: CatalogKb[]; error: string }> {
    const path = source.kind === "platform" ? "/knowledge/catalog?source=platform" : "/knowledge/catalog?source=account&accountId=" + encodeURIComponent(source.accountId);
    try {
      host.guard(epoch);
      const value = await ctx.request(path) as { kbs?: CatalogKb[]; sharing?: { available: boolean; reason?: string } };
      host.guard(epoch);
      if (!value || !Array.isArray(value.kbs)) return { kbs: [], error: "知识库目录响应无效；不能视为空目录。" };
      if (value.sharing?.available === false) return { kbs: value.kbs, error: value.sharing.reason || "知识共享暂不可用。" };
      return { kbs: value.kbs, error: "" };
    } catch (error) {
      host.guard(epoch);
      const status = statusOf(error);
      if (status === 503) return { kbs: [], error: "知识服务不可用；目录读取失败，不能视为空目录。" };
      if (status === 404) return { kbs: [], error: "来源不存在或已停用；目录读取失败。" };
      return { kbs: [], error: "知识库目录读取失败；不能视为空目录。" };
    }
  }

  async function mount(draft: Draft, sourceHint = ""): Promise<void> {
    const epoch = host.epoch, ticket = ++generation, finishLoading = beginLoading();
    try {
      const result = await catalog(draft.source, epoch);
      host.guard(epoch);
      if (ticket !== generation) return;
      const listed = new Set(result.kbs.map(kb => kb.kbId));
      const kbSpecs = [
        ...result.kbs.map(kb => ({ key: "kb:" + kb.kbId, label: kb.name, kind: "checkbox" as const, section: "kbs", meta: kb.kbId + " · " + kb.docs + " 篇", ...(kb.queryable ? {} : { tag: "暂不可查询" }) })),
        ...draft.kbIds.filter(id => !listed.has(id)).map(id => ({ key: "kb:" + id, label: id, kind: "checkbox" as const, section: "kbs", meta: id, tag: "未在目录中" })),
      ];
      const availableGroups = new Set(host.groups.map(group => group.groupId));
      const groupSpecs = [
        ...host.groups.map(group => ({ key: "group:" + group.groupId, label: group.name, kind: "checkbox" as const, section: "groups", meta: group.groupId })),
        ...draft.groupIds.filter(id => !availableGroups.has(id)).map(id => ({ key: "group:" + id, label: id, kind: "checkbox" as const, section: "groups", meta: id, tag: "未在用户组中" })),
      ];
      kbFields = kbSpecs; groupFields = groupSpecs;
      const initial: FormValues = { knowledgeId: draft.knowledgeId, label: draft.label, source: knowledgeSourceKey(draft.source) };
      for (const field of kbSpecs) initial[field.key] = draft.kbIds.includes(field.key.slice(3));
      for (const field of groupSpecs) initial[field.key] = draft.groupIds.includes(field.key.slice(6));
      const sourceOptions: Array<[string, string]> = [["platform", "平台自身"], ...host.users.map(user => [
        knowledgeSourceKey({ kind: "account", accountId: user.userId }),
        (user.displayName || user.username) + " · " + user.username + (user.enabled ? "" : "（已停用）"),
      ] as [string, string])];
      recovery = el("div");
      const extra = el("div");
      if (sourceHint) extra.append(note(sourceHint));
      if (result.error) extra.append(note(result.error + " 已选择的知识库保留，可取消勾选移除。"));
      else if (!result.kbs.length) extra.append(note("该来源尚无知识库。"));
      if (!groupSpecs.length) extra.append(note("尚无用户组；保存后未下发。"));
      extra.append(recovery);

      const showRecovery = (message: string) => {
        recoveryMessage = message;
        const read = button("读取最新状态", () => { void readLatest(epoch, read); }, "button small");
        recovery.replaceChildren(note(message), read);
      };
      const readLatest = async (readEpoch: number, read: HTMLButtonElement) => {
        if (read.disabled) return;
        read.disabled = true;
        const finishLoading = beginLoading();
        try {
          await host.reload(); host.guard(readEpoch);
          const latestRevision = requireKnowledgeRevision(host.revision());
          const current = readDraft(), currentKey = comparableDraft(current), recoveryId = pendingKnowledgeId ?? current.knowledgeId;
          const latest = host.find(recoveryId), idChanged = current.knowledgeId !== recoveryId;
          if (latest && currentKey !== null && comparableProvision(latest) === currentKey) {
            confirmedDraft = currentKey; pendingKnowledgeId = null;
            deleted = false; needsReview = false; recoveryMessage = "";
            recovery.replaceChildren(note(`已读取最新状态（修订 ${latestRevision}）：草稿与真实状态一致，确认已生效，不再重复保存。`));
            await form.save();
            return;
          }
          confirmedDraft = null;
          deleted = !!item && !latest;
          needsReview = false; recoveryMessage = "";
          recovery.replaceChildren(note(deleted
            ? `已读取最新状态（修订 ${latestRevision}）：原供给已删除；草稿已保留供查看。请关闭后显式新建，不能继续保存。`
            : `已读取最新状态（修订 ${latestRevision}）：${describeLatest(latest, host.users, host.groups)} ${idChanged
              ? `上次实际提交 ID 为 ${recoveryId}；当前草稿 ID 已改变。请改回该 ID 继续核对，或关闭后显式新建。`
              : "草稿已保留；请审阅最新状态后再决定是否保存。"}`));
        } catch {
          try { host.guard(readEpoch); } catch { return; }
          needsReview = true;
          showRecovery("最新状态读取失败，草稿已保留；请重试读取，不会自动重发。");
        } finally { finishLoading(); }
      };

      form = host.open({
        id: "provision-knowledge", title: item ? "编辑知识库供给 · " + item.knowledgeId : "新增知识库供给",
        sections: {
          kbs: { title: "知识库", hint: "仅来自所选来源的只读目录；勾选后才会按用户组共享。", filterable: true },
          groups: { title: "接收用户组", hint: "直接选择接收成员的用户组，沿用平台组授权机制；不选择则未下发。", filterable: true },
        },
        fields: [
          { key: "knowledgeId", label: "供给 ID", required: true, disabled: !!item, hint: "小写字母、数字或连字符，创建后不可修改。" },
          { key: "label", label: "名称", required: true },
          { key: "source", label: "知识来源", kind: "select", options: sourceOptions, required: true, hint: "平台自身或启用账号；个人知识库只读，不填写 URL 或令牌。" },
          ...kbSpecs, ...groupSpecs,
        ],
        initial, extra, extraDirty: dirtyBeyondFormBaseline,
        validate(values) {
          if (deleted) return "原供给已删除；草稿仅供查看，请关闭后显式新建，不能继续保存。";
          if (needsReview) return "请先读取最新状态并审阅；草稿已保留，不会自动重发。";
          if (pendingKnowledgeId !== null && text(values, "knowledgeId") !== pendingKnowledgeId) return `上次实际提交 ID 为 ${pendingKnowledgeId}；请改回该 ID 继续核对，或关闭后显式新建。`;
          if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(text(values, "knowledgeId"))) return "供给 ID 须为 1–64 位小写字母、数字或连字符。";
          if (text(values, "label").length > 200) return "名称过长。";
          const sourceError = sourceValidationError(sourceFromKey(text(values, "source")), original.source, !!item, host.users);
          if (sourceError) return sourceError;
          const count = kbSpecs.filter(field => values[field.key] === true).length;
          if (count < 1 || count > 64) return "请勾选 1–64 个知识库。";
          return null;
        },
        async submit(values) {
          if (deleted) throw new ApiError(0, "deleted", "原供给已删除；草稿仅供查看，请关闭后显式新建，不能继续保存。");
          if (needsReview) throw new ApiError(0, "review_required", "请先读取最新状态并审阅；草稿已保留，不会自动重发。");
          const id = item?.knowledgeId ?? text(values, "knowledgeId");
          const source = sourceFromKey(text(values, "source"));
          const sourceError = sourceValidationError(source, original.source, !!item, host.users);
          if (sourceError || !source) throw new ApiError(0, "invalid_source", sourceError ?? "请选择有效来源。");
          const kbIds = kbSpecs.filter(field => values[field.key] === true).map(field => field.key.slice(3));
          const groupIds = groupSpecs.filter(field => values[field.key] === true).map(field => field.key.slice(6));
          const candidate = comparableDraft({ knowledgeId: id, label: text(values, "label"), source, kbIds, groupIds });
          if (candidate !== null && candidate === confirmedDraft) return;
          confirmedDraft = null;
          const expectedRevision = requireKnowledgeRevision(host.revision());
          const audience = groupIds.length ? `${groupIds.length} 个用户组` : "未下发";
          try {
            await host.write("/provisions/knowledge/" + encodeURIComponent(id), { expectedRevision, label: text(values, "label"), source, kbIds, groupIds },
              `保存知识库供给 ${id}？来源为${knowledgeSourceLabel(source, host.users)}，选择 ${kbIds.length} 个知识库，接收范围为${audience}。保存配置不代表已共享，签发状态请在列表核对。`, epoch, "PUT");
            pendingKnowledgeId = null;
          } catch (error) {
            if (error instanceof ApiError && error.code === "cancelled") throw error;
            const status = statusOf(error);
            if (typeof status === "number" && status >= 400 && status < 500 && status !== 409) throw error;
            pendingKnowledgeId = id;
            needsReview = true;
            const conflict = status === 409;
            showRecovery(conflict ? "版本冲突；草稿已保留。请先读取并审阅最新状态，再决定是否重试。" : "操作结果未确认；草稿已保留。请先读取真实状态，不会自动重发。");
            throw new ApiError(conflict ? 409 : 0, conflict ? "revision_conflict" : "review_required", conflict ? "版本冲突；草稿已保留，请读取最新状态。" : "操作结果未确认，请先读取真实状态；不会自动重发。");
          }
        },
      });
      if (needsReview && recoveryMessage) showRecovery(recoveryMessage);
      const sourceControl = control("source") as HTMLSelectElement;
      for (const option of Array.from(sourceControl.options) as any[]) {
        if (option.value.startsWith("account:")) {
          const account = host.users.find(user => user.userId === option.value.slice(8));
          option.disabled = !account?.enabled;
        }
      }
      form.node.addEventListener("change", (event: Event) => {
        const target = event.target as HTMLSelectElement | null;
        if (!target || target.id !== "provision-knowledge-source" || target.value === knowledgeSourceKey(draft.source)) return;
        try {
          host.guard(epoch);
          const current = readDraft(), nextSource = sourceFromKey(target.value);
          if (!nextSource) return;
          host.clear();
          void mount({ ...current, source: nextSource, kbIds: [] }, "已切换来源；原来源的知识库选择已清除，请重新勾选。草稿的其余内容和用户组选择已保留。");
        } catch { /* A stale source event cannot reopen a disposed editor. */ }
      });
    } finally {
      finishLoading();
    }
  }

  await mount(original);
}
