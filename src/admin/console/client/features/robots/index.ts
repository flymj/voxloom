import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { explain, isRevisionConflict, isStale } from "../installations/messages.ts";
import { button, el, field, note, select } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormField, type FormValues } from "../../ui/feature-form.ts";
import { conflictBar, dataTable, drawer, emptyState, errorBar, masterDetail, pageShell, statusBadge, toast, type Drawer, type MenuItem, type StatusKind } from "../../ui/index.ts";
import { credential, delivery, eligible, impactText, parseBindingMutation, parseRobotMutation, parseRobotRemoval, policy, robotMetadata, type Agent, type Binding, type Robot } from "./model.ts";

/** One status per robot (spec 3): stopped, needs attention, cooling down, never checked, or usable. */
export function robotStatus(r: Pick<Robot, "enabled" | "credentialStatus" | "health" | "blockedUntil">, now = Date.now()): { kind: StatusKind; text: string } {
  if (!r.enabled) return { kind: "neutral", text: "已停用" };
  if (r.credentialStatus !== "ok") return { kind: "warn", text: "凭据需处理" };
  if (r.health === "suspended" || r.blockedUntil > now) return { kind: "error", text: "冷却中" };
  if (r.health === "ready") return { kind: "ok", text: "可用" };
  return { kind: "neutral", text: "未检查" };
}
const CONFIRM_TEXT = { always: "每次二次确认", intent: "明确推送意图即可发送" } as const;
const cancelled = () => new ApiError(400, "cancelled", "已取消，未保存任何更改。");

/** 推送机器人 (spec 6.8): fixed-group DingTalk webhooks and the Agents bound to push through them. */
export function createRobotsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vc-page"); node.dataset.feature = "robots";
  let robots: Robot[] | null = null, bindings: Binding[] = [], agents: Agent[] = [];
  let loading = false, loadFailed = false, disposed = false, busy = false, epoch = 0, updatedAt: number | null = null;
  let search = "", selectedId: string | null = null, conflictId: string | null = null;
  const open: Drawer[] = [];
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const agentName = (id: string) => agents.find(a => a.agentId === id)?.displayName ?? id;
  const robotName = (id: string) => robots?.find(r => r.robotId === id)?.displayName ?? id;
  const bindingsOf = (r: Robot) => bindings.filter(b => b.robotId === r.robotId);
  const selected = () => (robots ?? []).find(r => r.robotId === selectedId) ?? null;

  const shell = pageShell({
    title: "推送机器人", subtitle: "",
    primary: { label: "添加群机器人", onClick: () => openAdd("robot") },
    refresh: { onClick: () => { void load(); }, updatedAt: () => updatedAt },
  });
  const errorHost = el("div", "vc-errors"), emptyBox = el("div");
  const table = dataTable<Robot>({
    columns: [
      { key: "name", label: "名称", render: r => { const w = el("div", "vc-name"); w.append(el("strong", "", r.displayName)); if (r.aliases.length) w.append(el("span", "muted", "别名：" + r.aliases.join("、"))); return w; } },
      { key: "target", label: "目标", render: r => `固定钉钉群 · ${r.securityMode === "sign" ? "加签" : "安全关键词"}` },
      { key: "agents", label: "绑定的 Agent", render: r => { const names = bindingsOf(r).map(b => agentName(b.agentId)); return names.length ? names.join("、") : "—"; } },
      { key: "status", label: "状态", render: r => { const s = robotStatus(r); return statusBadge(s.kind, s.text); } },
    ],
    rows: [], rowId: r => r.robotId, empty: emptyBox,
    onSelect: id => md.select(id),
    rowMenu: r => [
      { label: "测试发送", onClick: () => { void test(r); }, disabled: !writable() || !r.enabled },
      { label: "编辑", onClick: () => openRobot(r, "edit"), disabled: !writable() },
      { label: "删除", onClick: () => { void remove(r); }, danger: true, disabled: !writable() },
    ] satisfies MenuItem[],
    filterBar: { search: { placeholder: "搜索机器人名称或别名", onChange: v => { search = v; paintRows(); } }, counts: "" },
  });
  const detailHost = el("div", "vc-detail-host");
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 460, drawerTitle: "机器人详情" });
  node.append(shell.el, errorHost, md.el);
  md.onSelect(id => { if (id === selectedId) return; selectedId = id; conflictId = null; table.select(id); paintDetail(); });

  function paintEmpty() {
    emptyBox.replaceChildren(
      loading && robots === null ? el("p", "vl-empty-text", "正在读取群机器人…")
        : loadFailed && robots === null ? errorBar({ message: "群机器人列表读取失败，状态未知。", retry: () => { void load(); } })
        : (robots ?? []).length ? el("p", "vl-empty-text", "没有符合条件的机器人。")
        : emptyState({ message: "群机器人是固定钉钉群的 Webhook，让 Agent 单向向群里推送消息。添加后可绑定 Agent，添加不会自动发送测试消息。", action: { label: "添加群机器人", onClick: () => openAdd("robot") } }));
  }
  function paintRows() {
    const all = robots ?? [], q = search.trim().toLowerCase();
    const shown = all.filter(r => !q || (r.displayName + " " + r.aliases.join(" ")).toLowerCase().includes(q));
    paintEmpty(); table.setRows(shown);
    if (selectedId !== null) table.select(selectedId);
    const attention = all.filter(r => r.enabled && robotStatus(r).kind !== "ok" && robotStatus(r).text !== "未检查").length;
    table.setCounts(`${shown.length} 个` + (attention ? ` · ${attention} 需处理` : ""));
    shell.setSubtitle(robots === null ? "" : `${all.length} 个机器人 · ${bindings.length} 个 Agent 绑定` + (attention ? ` · ${attention} 需处理` : ""));
    shell.tick();
  }

  // --- data ------------------------------------------------------------------------------------------------------
  async function load(): Promise<boolean> {
    if (!current()) return false;
    const scope = ++epoch; loading = true; loadFailed = false; errorHost.replaceChildren(); if (robots === null) paintEmpty();
    try {
      const data = await Promise.all([ctx.request("/robots"), ctx.request("/robot-bindings"), ctx.request("/agents")]);
      if (!current() || scope !== epoch) return false;
      robots = data[0] as Robot[]; bindings = data[1] as Binding[]; agents = data[2] as Agent[]; updatedAt = Date.now();
      if (selectedId !== null && !robots.some(r => r.robotId === selectedId)) { selectedId = null; md.select(null); }
      else if (selectedId !== null && md.selected() !== selectedId) { const id = selectedId; selectedId = null; md.select(id); }
    } catch (error) {
      if (!current() || scope !== epoch || isStale(error)) return false;
      loadFailed = true;
      errorHost.replaceChildren(errorBar({ message: "群机器人列表读取失败：" + explain(error), retry: () => { void load(); } }));
      return false;
    } finally { if (scope === epoch) loading = false; }
    if (!current()) return false;
    paintRows(); paintDetail();
    return true;
  }
  /** A CAS write. A stale revision shows the conflict bar for the robot; the caller reports every other failure. */
  async function write(path: string, method: "POST" | "PATCH", body: unknown, parse: (value: unknown) => unknown, robotId: string | null) {
    if (!current() || !writable()) throw new Error("当前会话只读，无法保存。");
    try { const result = await ctx.request(path, { method, body }); if (!current()) throw new DOMException("Stale", "AbortError"); return parse(result); }
    catch (error) { if (current() && robotId && isRevisionConflict(error)) { conflictId = robotId; paintDetail(); } throw error; }
  }
  const fail = (error: unknown) => { if (current() && !isStale(error)) toast("error", explain(error)); };
  const reloadAfter = async (message: string) => { await load(); if (current()) toast("ok", message); };

  // --- detail ----------------------------------------------------------------------------------------------------
  function paintDetail() {
    const r = selected();
    if (!r) { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧的机器人查看详情，并管理哪些 Agent 可以通过它推送。")); return; }
    const root = el("div", "vc-detail"), head = el("div", "vc-detail-head"), titles = el("div", "vc-detail-titles"), badges = el("div", "vc-detail-badges"), actions = el("div", "vc-detail-actions");
    const s = robotStatus(r);
    titles.append(el("h2", "", r.displayName), el("p", "vl-page-subtitle", "本地名称不是可信群名；单向固定群 Webhook，不接收入站消息。"));
    badges.append(statusBadge(s.kind, s.text));
    const act = (label: string, run: () => void, className = "button small", off = false) => { const b = button(label, run, className); b.disabled = !writable() || off; return b; };
    actions.append(act("编辑", () => openRobot(r, "edit")), act("轮换凭据", () => openRobot(r, "rotate")), act(r.enabled ? "停用" : "启用", () => { void toggle(r); }),
      act("测试发送", () => { void test(r); }, "button small", !r.enabled), act("删除", () => { void remove(r); }, "button small danger"));
    head.append(titles, badges, actions); root.append(head);
    if (conflictId === r.robotId) root.append(conflictBar({ onView: () => { void viewDiff(r); }, onReload: () => { conflictId = null; void load(); } }));
    const facts = el("dl", "vc-facts");
    const fact = (k: string, v: string) => { facts.append(el("dt", "", k), el("dd", "", v)); };
    fact("安全模式", r.securityMode === "sign" ? "加签" : "安全关键词");
    fact("发送速率", `每分钟最多 ${r.ratePerMinute} 条 · 最近一分钟 ${r.sendsLastMinute ?? 0} 条`);
    if (r.blockedUntil > Date.now()) fact("冷却至", new Date(r.blockedUntil).toLocaleString("zh-CN", { hour12: false }));
    if (r.credentialStatus !== "ok") fact("凭据", r.credentialStatus === "missing" ? "缺失，请轮换凭据" : "需要处理，请轮换凭据");
    root.append(facts);
    if (r.lastError) root.append(note("存在投递诊断；请核对凭据与安全设置（敏感详情不回显）。"));

    // The old orphan 「Agent 推送绑定」 heading, now a section of the robot it belongs to.
    const section = el("div", "vc-section"), top = el("div", "vc-detail-head");
    top.append(el("h3", "", "Agent 推送绑定"), act("添加推送目标", () => openAdd("binding", r), "button small"));
    section.append(top);
    const mine = bindingsOf(r);
    if (!mine.length) section.append(note("还没有 Agent 通过这个机器人推送。添加推送目标后，Agent 才能向这个群发消息。"));
    const list = el("div", "vc-list");
    for (const b of mine) {
      const line = el("div", "vc-item"), main = el("div", "vc-item-main"), buttons = el("div", "vc-item-actions");
      main.append(el("strong", "", agentName(b.agentId)), el("span", "muted", `${CONFIRM_TEXT[b.confirmMode]} · 每人每小时 ${b.requesterHourlyQuota} 条 · 每日 ${b.dailyCap} 条`));
      buttons.append(statusBadge(b.enabled ? "ok" : "neutral", b.enabled ? "已启用" : "已停用"), act("修改策略", () => openBinding(b)), act(b.enabled ? "停用" : "启用", () => { void bindingAction(b, false); }), act("解绑", () => { void bindingAction(b, true); }, "button small danger"));
      line.append(main, buttons); list.append(line);
    }
    section.append(list); root.append(section);
    detailHost.replaceChildren(root);
  }
  async function viewDiff(r: Robot) {
    try {
      const latest = (await ctx.request("/robots") as Robot[]).find(x => x.robotId === r.robotId);
      if (!current()) return;
      if (!latest) { await ctx.dialogs.ask("查看差异", "这个机器人已在别处被移除。载入最新后列表会更新。", [["ok", "知道了"]] as const, "ok"); return; }
      const view = (x: Robot) => ({ 名称: x.displayName, 别名: x.aliases.join("、") || "无", 状态: robotStatus(x).text, 每分钟上限: String(x.ratePerMinute), 凭据版本: String(x.credentialGeneration) } as Record<string, string>);
      const a = view(r), b = view(latest), lines = Object.keys(a).filter(k => a[k] !== b[k]).map(k => `${k}：${a[k]} → ${b[k]}`);
      await ctx.dialogs.ask("查看差异", lines.length ? lines.join("\n") + "\n载入最新会放弃未保存的修改。" : "可见设置没有差异，只是修订号已更新。载入最新后即可继续修改。", [["ok", "知道了"]] as const, "ok");
    } catch (error) { fail(error); }
  }

  // --- robot actions ---------------------------------------------------------------------------------------------
  async function toggle(start: Robot) {
    if (!current() || busy || !writable()) return;
    const r = robots?.find(x => x.robotId === start.robotId) ?? start;
    const answer = await ctx.dialogs.ask(r.enabled ? "停用机器人" : "启用机器人", `「${r.displayName}」当前有 ${r.bindingCount} 个绑定。${r.enabled ? "停用将立即停止所有绑定的投递；不是删除。" : "启用将恢复按绑定策略投递。"}`, [["no", "取消"], ["yes", r.enabled ? "确认停用" : "确认启用"]] as const, "no");
    if (!current() || answer !== "yes") return;
    busy = true;
    try {
      await write("/robots/" + encodeURIComponent(r.robotId), "PATCH", { expectedRevision: r.revision, enabled: !r.enabled }, v => parseRobotMutation(v, { robotId: r.robotId, revision: r.revision, fields: { enabled: !r.enabled } }), r.robotId);
      busy = false; conflictId = null; await reloadAfter(r.enabled ? "机器人已停用" : "机器人已启用");
    } catch (error) { fail(error); } finally { busy = false; }
  }
  async function remove(start: Robot) {
    if (!current() || busy || !writable()) return;
    const r = robots?.find(x => x.robotId === start.robotId) ?? start;
    busy = true;
    try {
      const detail = await ctx.request("/robots/" + encodeURIComponent(r.robotId)) as { robot: Robot; bindings: Binding[] };
      if (!current()) return;
      if (detail.robot.revision !== r.revision) { conflictId = r.robotId; paintDetail(); return; }
      const answer = await ctx.dialogs.ask("删除机器人", `删除「${r.displayName}」：将删除机器人记录、凭据及 ${detail.bindings.length} 个 Agent 绑定。未发送的投递可能无法继续；这不是暂停。`, [["no", "取消"], ["yes", "确认删除"]] as const, "no");
      if (!current() || answer !== "yes") return;
      await write("/robots/" + encodeURIComponent(r.robotId) + "/remove", "POST", { expectedRevision: r.revision }, v => parseRobotRemoval(v, r.robotId), r.robotId);
      if (selectedId === r.robotId) { selectedId = null; md.select(null); }
      busy = false; await reloadAfter(`已删除「${r.displayName}」`);
    } catch (error) { fail(error); } finally { busy = false; }
  }
  async function test(start: Robot) {
    if (!current() || busy || !writable()) return;
    const r = robots?.find(x => x.robotId === start.robotId) ?? start;
    if (!r.enabled) { toast("warn", "机器人已停用，请先启用再测试发送。"); return; }
    const target = Object.freeze({ robotId: r.robotId, displayName: r.displayName, revision: r.revision, generation: r.credentialGeneration });
    busy = true;
    try {
      const answer = await ctx.dialogs.ask("真实发送授权及重复发送风险", `将向固定钉钉群「${target.displayName}」发送一条真实测试消息（本地名称不是可信群名）。之前结果未知的测试可能已经送达，刷新或重新打开页面也不能排除。请先核对实际群消息，再接受重复发送风险并授权本次发送；会占用发送配额，不触发 Agent。`, [["no", "取消"], ["yes", "确认真实发送并接受重复风险"]] as const, "no");
      if (!current() || answer !== "yes" || !writable()) return;
      try {
        const result = await ctx.request("/robots/" + encodeURIComponent(target.robotId) + "/test", { method: "POST", body: { expectedRevision: target.revision, expectedSecretGeneration: target.generation } }) as { outcome?: string; robot?: Robot };
        if (!current()) return;
        const d = delivery(result.outcome);
        toast(result.outcome === "delivered" ? "ok" : d.uncertain ? "warn" : "error", d.message);
        if (result.robot?.robotId === target.robotId) { const updated = result.robot; robots = (robots ?? []).map(x => x.robotId === target.robotId ? updated : x); paintRows(); paintDetail(); }
      } catch (error) {
        if (!current() || isStale(error)) return;
        if (isRevisionConflict(error)) { conflictId = target.robotId; toast("warn", "机器人的修订或凭据已变化，本次未发送。请载入最新后重新确认发送目标。"); paintDetail(); }
        else toast("warn", delivery(null).message);
      }
    } finally { busy = false; }
  }
  /** The impact of a push policy reaches every conversation using the Agent, so each policy change is confirmed. */
  async function confirmImpact(agentId: string, suffix = "") {
    const value = await ctx.request("/robot-bindings/impact?agentId=" + encodeURIComponent(agentId));
    if (!current()) throw new DOMException("Stale", "AbortError");
    const text = impactText(value, agentId);
    const answer = await ctx.dialogs.ask("推送策略影响", text + suffix, [["no", "取消"], ["yes", "确认 Agent 全部会话影响"]] as const, "no");
    if (!current() || !writable()) throw new DOMException("Stale", "AbortError");
    return answer === "yes";
  }
  async function bindingAction(start: Binding, remove: boolean) {
    if (!current() || busy || !writable()) return;
    const b = bindings.find(x => x.bindingId === start.bindingId) ?? start;
    busy = true;
    try {
      const pair = `${robotName(b.robotId)} → ${agentName(b.agentId)}`;
      if (!(await confirmImpact(b.agentId, remove ? `解绑 ${pair}：将删除该推送目标绑定，未发送请求可能无法继续投递。` : b.enabled ? `停用绑定 ${pair}：该绑定不再投递，机器人本身与其他绑定不受影响。` : `启用绑定 ${pair}：恢复按绑定策略投递。`))) return;
      await write("/robot-bindings/" + encodeURIComponent(b.bindingId) + (remove ? "/unbind" : ""), remove ? "POST" : "PATCH", { expectedRevision: b.revision, ...(!remove ? { enabled: !b.enabled } : {}) },
        v => parseBindingMutation(v, { bindingId: b.bindingId, agentId: b.agentId, robotId: b.robotId, revision: b.revision, removed: remove, fields: remove ? {} : { enabled: !b.enabled } }), b.robotId);
      busy = false; await reloadAfter(remove ? "已解绑推送目标" : b.enabled ? "绑定已停用" : "绑定已启用");
    } catch (error) { fail(error); } finally { busy = false; }
  }

  // --- drawers ---------------------------------------------------------------------------------------------------
  const formContext = (): FeatureContext => ({ ...ctx, isCurrent: () => current() && writable(), guard: () => { ctx.guard(); if (!current()) throw new DOMException("Stale", "AbortError"); } });

  /** Robot create / edit / rotate. `mode` is the webhook security mode being entered; switching it keeps the typed metadata. */
  function robotFormFor(panel: Drawer, host: HTMLElement, kind: "create" | "edit" | "rotate", item: Robot | undefined, mode: "sign" | "keyword", draft?: FormValues, hooks: { onCreated?: (id: string) => void; track?: (form: ReturnType<typeof createFeatureForm>) => void } = {}) {
    host.replaceChildren();
    const fields: FormField[] = [];
    if (kind !== "rotate") fields.push({ key: "displayName", label: "本地显示名称（不是可信群名）", required: true }, { key: "aliases", label: "别名（逗号分隔）" }, { key: "ratePerMinute", label: "每分钟上限", kind: "number", required: true, min: "1", max: "19" });
    let built: ReturnType<typeof createFeatureForm> | null = null;
    if (kind !== "edit") {
      const modeSelect = select("robot-securityMode", [["sign", "加签"], ["keyword", "安全关键词"]], mode);
      modeSelect.addEventListener("change", () => {
        if (!current() || built?.isBusy() || !["sign", "keyword"].includes(modeSelect.value)) return;
        const kept: FormValues = {};
        for (const key of ["displayName", "aliases", "ratePerMinute"]) { const input = built?.node.querySelector('[name="' + key + '"]') as HTMLInputElement | null; if (input) kept[key] = input.value; }
        built?.dispose(); robotFormFor(panel, host, kind, item, modeSelect.value as "sign" | "keyword", kept, hooks);
      });
      host.append(field("安全模式", modeSelect));
      fields.push({ key: "accessToken", label: "Webhook / accessToken", kind: "password", required: true, hint: "只写入；不会回填。" }, { key: mode === "sign" ? "secret" : "keyword", label: mode === "sign" ? "SEC 加签密钥" : "安全关键词", kind: "password", required: true, hint: "轮换必须提交完整新凭据；空白不沿用。" });
    }
    host.append(note("钉钉 Webhook 单向推送到固定群，不接收入站消息，也不能任意私聊。保存、绑定和轮换都不会自动发送。"));
    const body = (v: FormValues) => ({ ...(kind !== "rotate" ? robotMetadata(v) : {}), ...(kind !== "edit" ? credential(v, mode) : {}), ...(item ? { expectedRevision: item.revision } : {}) });
    const definition: FeatureFormDefinition = {
      id: "robot", title: kind === "rotate" ? "轮换完整凭据" : "群机器人设置", fields, initial: { displayName: item?.displayName ?? "", aliases: item?.aliases.join(",") ?? "", ratePerMinute: String(item?.ratePerMinute ?? 15), ...draft },
      saveLabel: kind === "rotate" ? "保存凭据" : "保存机器人", autoScroll: false,
      validate: v => { try { body(v); return null; } catch { return "请检查名称、数值范围与新的完整凭据。"; } },
      submit: async v => {
        const snapshot = body(v);
        // Clear live credential controls before any asynchronous work.
        for (const control of built!.node.querySelectorAll<HTMLInputElement>('input[type="password"]')) control.value = "";
        const expected = { ...(kind !== "rotate" ? robotMetadata(v) : {}), ...(kind !== "edit" ? { securityMode: mode } : {}) };
        try {
          const saved = await write(item ? "/robots/" + encodeURIComponent(item.robotId) + (kind === "rotate" ? "/rotate" : "") : "/robots", kind === "edit" ? "PATCH" : "POST", { ...snapshot },
            value => parseRobotMutation(value, { ...(item ? { robotId: item.robotId, revision: item.revision } : {}), ...(item && kind === "rotate" ? { generation: item.credentialGeneration } : {}), fields: expected }), item?.robotId ?? null) as Robot;
          if (!item) hooks.onCreated?.(saved.robotId);
          return saved;
        } finally { for (const key of ["accessToken", "secret", "keyword"]) { delete (snapshot as Record<string, unknown>)[key]; v[key] = ""; } }
      },
      onSaved: async () => { panel.close(); conflictId = null; await load(); if (current()) toast("ok", kind === "rotate" ? "凭据已更新" : kind === "edit" ? "机器人已保存" : "群机器人已添加"); },
    };
    built = createFeatureForm(formContext(), definition);
    hooks.track?.(built);
    host.append(built.node);
    return built;
  }
  /** Agent 推送策略: create (agent + robot + policy) or edit one binding's policy. Every write is confirmed with its impact first. */
  function bindingFormFor(panel: Drawer, host: HTMLElement, item?: Binding, robot?: Robot, onCreated?: (robotId: string) => void) {
    host.replaceChildren();
    const candidates = agents.filter(a => a.enabled && a.kind === "local");
    const usable = (robots ?? []).filter(eligible);
    const fields: FormField[] = [
      ...(!item ? [{ key: "agentId", label: "Agent", kind: "select" as const, required: true, options: [["", "请选择 Agent"], ...candidates.map(a => [a.agentId, a.displayName])] as Array<[string, string]> }, { key: "robotId", label: "群机器人", kind: "select" as const, required: true, options: [["", "请选择固定群机器人"], ...usable.map(r => [r.robotId, r.displayName])] as Array<[string, string]> }] : []),
      { key: "confirmMode", label: "确认策略", kind: "select", options: [["always", CONFIRM_TEXT.always], ["intent", CONFIRM_TEXT.intent]], hint: "每次二次确认：每次都由发起人二次确认；明确推送意图即可发送：明确推送意图可直接发送。" },
      { key: "requesterHourlyQuota", label: "每人每小时上限", kind: "number", required: true, min: "1", max: "1000" }, { key: "dailyCap", label: "绑定每日上限", kind: "number", required: true, min: "1", max: "10000" },
    ];
    const own = createFeatureForm(formContext(), {
      id: "robot-binding", title: "Agent 推送目标", fields, autoScroll: false, saveLabel: "保存推送策略",
      initial: { confirmMode: item?.confirmMode ?? "always", requesterHourlyQuota: String(item?.requesterHourlyQuota ?? 10), dailyCap: String(item?.dailyCap ?? 100), ...(robot && !item ? { robotId: robot.robotId } : {}) },
      validate: v => {
        if (!item && (!candidates.some(a => a.agentId === v.agentId) || !usable.some(r => r.robotId === v.robotId) || bindings.some(b => b.agentId === v.agentId && b.robotId === v.robotId))) return "请选择已启用的本地 Agent 和尚未绑定的可用机器人。";
        try { policy(v); return null; } catch { return "请检查策略及配额范围。"; }
      },
      submit: async v => {
        const agentId = item?.agentId ?? String(v.agentId), robotId = item?.robotId ?? String(v.robotId);
        const body = { ...policy(v), ...(item ? { expectedRevision: item.revision } : { agentId, robotId }) };
        if (!(await confirmImpact(agentId))) throw cancelled();
        const saved = await write(item ? "/robot-bindings/" + encodeURIComponent(item.bindingId) : "/robot-bindings", item ? "PATCH" : "POST", body,
          value => parseBindingMutation(value, { agentId, robotId, ...(item ? { bindingId: item.bindingId, revision: item.revision } : { created: true }), fields: policy(v) }), robotId);
        if (!item) onCreated?.(robotId);
        return saved;
      },
      onSaved: async () => { panel.close(); await load(); if (current()) toast("ok", item ? "推送策略已保存" : "推送目标已添加"); },
    });
    if (!item) {
      const agent = own.node.querySelector('[name="agentId"]') as HTMLSelectElement;
      agent.addEventListener("change", () => { if (current() && !own.isBusy()) (own.node.querySelector('[name="robotId"]') as HTMLSelectElement).value = ""; });
    }
    host.append(own.node);
    return own;
  }
  /** One drawer for both additions: a switch between 群机器人 and 推送目标 (spec 6.8). */
  function openAdd(kind: "robot" | "binding", robot?: Robot) {
    if (!current() || !writable() || robots === null) return;
    let inner: { dispose(): void; isBusy(): boolean } | null = null;
    const panel = drawer({ title: kind === "robot" ? "添加群机器人" : "添加推送目标", onClose: () => { inner?.dispose(); inner = null; } });
    open.push(panel);
    const host = el("div", "vc-form");
    const choice = select("robot-add-kind", [["robot", "群机器人（新的固定群 Webhook）"], ["binding", "推送目标（让 Agent 通过已有机器人推送）"]], kind);
    const created = (id: string) => { selectedId = id; };
    const mount = (next: "robot" | "binding") => {
      inner?.dispose();
      inner = next === "robot" ? robotFormFor(panel, host, "create", undefined, "sign", undefined, { onCreated: created, track: f => { inner = f; } }) : bindingFormFor(panel, host, undefined, robot, created);
    };
    choice.addEventListener("change", () => { if (!inner?.isBusy() && (choice.value === "robot" || choice.value === "binding")) mount(choice.value); });
    const picker = el("div", "vc-switch"); picker.append(field("要添加的内容", choice));
    panel.body.append(picker, host);
    mount(kind);
    panel.footer.append(button("取消", () => panel.close(), "button"));
  }
  function openRobot(start: Robot, kind: "edit" | "rotate") {
    if (!current() || !writable()) return;
    void (async () => {
      let r = start;
      try {
        const detail = await ctx.request("/robots/" + encodeURIComponent(start.robotId)) as { robot: Robot; bindings: Binding[] };
        if (!current()) return;
        if (detail.robot.robotId !== start.robotId) throw new Error("读取到的机器人与所选不一致，请刷新后重试。");
        r = detail.robot;
      } catch (error) { fail(error); return; }
      let inner: ReturnType<typeof createFeatureForm> | null = null;
      const panel = drawer({ title: kind === "rotate" ? "轮换凭据" : "编辑群机器人", onClose: () => { inner?.dispose(); } });
      open.push(panel);
      const host = el("div", "vc-form"); panel.body.append(host);
      inner = robotFormFor(panel, host, kind, r, r.securityMode, undefined, { track: f => { inner = f; } });
      panel.footer.append(button("取消", () => panel.close(), "button"));
    })();
  }
  function openBinding(b: Binding) {
    if (!current() || !writable()) return;
    const latest = bindings.find(x => x.bindingId === b.bindingId); if (!latest) return;
    let inner: ReturnType<typeof createFeatureForm> | null = null;
    const panel = drawer({ title: "修改推送策略", onClose: () => { inner?.dispose(); } });
    open.push(panel);
    const host = el("div", "vc-form"); panel.body.append(host);
    inner = bindingFormFor(panel, host, latest);
    panel.footer.append(button("取消", () => panel.close(), "button"));
  }

  paintRows(); paintDetail();
  return {
    node, refresh: async () => { await load(); },
    isDirty: () => false, isBusy: () => busy || loading,
    beforeLeave: async () => !(current() && busy),
    dispose() { disposed = true; epoch++; shell.dispose(); md.dispose(); for (const d of open) d.close(); open.length = 0; node.replaceChildren(); },
  };
}
