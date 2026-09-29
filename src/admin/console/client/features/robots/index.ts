import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, note, sectionHeading, select, status } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormField, type FormValues } from "../../ui/feature-form.ts";
import { credential, delivery, eligible, impactText, parseBindingMutation, parseRobotMutation, parseRobotRemoval, policy, robotMetadata, type Agent, type Binding, type Robot } from "./model.ts";

export function createRobotsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), headActions = el("div", "buttons"), list = el("div", "object-list"), editor = el("div"), details = el("div", "panel"), message = status(); node.dataset.feature = "robots"; node.dataset.design = "v2"; details.hidden = true;
  let robots: Robot[] = [], bindings: Binding[] = [], agents: Agent[] = [], form: ReturnType<typeof createFeatureForm> | undefined;
  let disposed = false, busy = false, epoch = 0, readEpoch = 0, navigation = 0, blocked = false, acceptedRead = false;
  let completion: symbol | null = null, lastSaved: { form: NonNullable<typeof form>; epoch: number } | undefined;
  const current = () => !disposed && ctx.isCurrent();
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const isBusy = () => busy || completion !== null || !!form?.isBusy();
  const isDirty = () => blocked || !!form?.isDirty();
  function guard(e: number) { ctx.guard(); if (!current() || e !== epoch) throw new Error("Stale page"); }
  function close() { epoch++; form?.dispose(); form = undefined; lastSaved = undefined; editor.replaceChildren(); }
  /** A fenced write may already have completed server-side. Leaving must stay
   * possible, but only as an explicit choice that neither retries nor accepts. */
  async function leaveWithBlocked(): Promise<boolean> {
    const answer = await ctx.dialogs.ask("离开此页", "上一次操作结果未知，可能已在服务端完成。离开不会自动重发，也不会接受最新状态；请先核对目标修订与凭据版本。", [["stay", "留在此页核对"], ["leave", "离开此页"]] as const, "stay");
    return answer === "leave";
  }
  async function beforeLeave() {
    // A page that is no longer current holds nothing it can protect; refusing
    // from there strands navigation and logout with no recovery short of reload.
    if (!current()) return true;
    if (isBusy()) return false;
    const generation = ++navigation, own = form, e = epoch;
    if (!own) return blocked ? await leaveWithBlocked() : true;
    if (!(await own.beforeLeave())) return false;
    return current() && generation === navigation && !isBusy() && ((form === own && e === epoch) || (!form && lastSaved?.form === own && lastSaved.epoch === epoch));
  }
  async function complete(own: NonNullable<typeof form>, e: number) {
    guard(e); const token = Symbol(); completion = token;
    try {
      if (!(await load())) { if (current() && e === epoch) { fail(); message.textContent = "已保存，但重新读取未完成；请先重新读取并接受最新状态。"; } throw new Error("Reload incomplete"); }
      guard(e); if (form !== own) throw new Error("Editor superseded");
      close(); lastSaved = { form: own, epoch };
    } finally { if (completion === token) completion = null; }
  }
  function control(label: string, action: () => void, mutate = true, className = "button") {
    const b = button(label, () => { if (!current() || !b.isConnected || isBusy() || (mutate && (!writable() || blocked))) return; action(); }, className); b.disabled = mutate && (!writable() || blocked); return b;
  }
  async function choose(action: () => void | Promise<void>) {
    if (!writable() || blocked || isBusy()) return;
    if (form && !(await beforeLeave())) return;
    if (!current() || blocked || isBusy()) return; close(); await action();
  }
  function fail() { readEpoch++; blocked = true; acceptedRead = false; message.textContent = "操作未完成；未自动重发。请重新读取并接受最新状态。凭据已清空，其他草稿保留。"; }
  async function write(path: string, method: "POST" | "PATCH", body: unknown, e: number, parse: (value: unknown) => unknown) {
    guard(e); if (!writable() || blocked) throw new Error("Readonly");
    try { const result = await ctx.request(path, { method, body }); guard(e); return parse(result); }
    catch { if (current() && e === epoch) fail(); throw new Error("请重新读取并接受最新状态。"); }
  }
  async function load() {
    if (!current()) return; const r = ++readEpoch;
    try {
      ctx.guard(); const data = await Promise.all([ctx.request("/robots"), ctx.request("/robot-bindings"), ctx.request("/agents")]);
      if (!current() || r !== readEpoch) return; ctx.guard(); robots = data[0] as Robot[]; bindings = data[1] as Binding[]; agents = data[2] as Agent[]; if (blocked) acceptedRead = true;
      if (message.textContent === "读取失败；请重新读取。") message.textContent = "";
      render(); return true;
    } catch { if (current() && r === readEpoch) message.textContent = "读取失败；请重新读取。"; }
  }
  async function refresh() {
    if (!current() || isBusy()) return;
    if (!blocked && form?.isDirty()) { if (!(await beforeLeave()) || !current()) return; close(); }
    await load();
  }
  function mount(definition: FeatureFormDefinition) {
    const e = epoch;
    const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => guard(e) }, { ...definition,
      validate: v => blocked ? "请重新读取并接受最新状态。" : definition.validate?.(v) ?? null,
      onSaved: () => complete(own, e),
    }); form = own; editor.append(own.node);
  }
  function robotForm(kind: "create" | "edit" | "rotate", item?: Robot, mode = item?.securityMode ?? "sign", draft?: FormValues) {
    const e = epoch; const fields: FormField[] = [];
    if (kind !== "rotate") fields.push({ key: "displayName", label: "本地显示名称（不是可信群名）", required: true }, { key: "aliases", label: "别名（逗号分隔）" }, { key: "ratePerMinute", label: "每分钟上限", kind: "number", required: true, min: "1", max: "19" });
    if (kind !== "edit") {
      const modeSelect = select("robot-securityMode", [["sign", "加签"], ["keyword", "安全关键词"]], mode);
      modeSelect.addEventListener("change", () => {
        if (!current() || e !== epoch || isBusy() || blocked || !["sign", "keyword"].includes(modeSelect.value)) return;
        const draft: FormValues = {};
        for (const key of ["displayName", "aliases", "ratePerMinute"]) { const input = form?.node.querySelector('[name="' + key + '"]') as HTMLInputElement | null; if (input) draft[key] = input.value; }
        close(); robotForm(kind, item, modeSelect.value as "sign" | "keyword", draft);
      }); editor.append(field("安全模式", modeSelect));
      fields.push({ key: "accessToken", label: "Webhook / accessToken", kind: "password", required: true, hint: "只写入；不会回填。" }, { key: mode === "sign" ? "secret" : "keyword", label: mode === "sign" ? "SEC 加签密钥" : "安全关键词", kind: "password", required: true, hint: "轮换必须提交完整新凭据；空白不沿用。" });
    }
    editor.append(note("钉钉 Webhook 单向推送到固定群，不接收入站消息，也不能任意私聊。保存、绑定和轮换都不会自动发送。"));
    const body = (v: FormValues) => ({ ...(kind !== "rotate" ? robotMetadata(v) : {}), ...(kind !== "edit" ? credential(v, mode) : {}), ...(item ? { expectedRevision: item.revision } : {}) });
    mount({ id: "robot", title: kind === "rotate" ? "轮换完整凭据" : "群机器人设置", fields, initial: { displayName: item?.displayName ?? "", aliases: item?.aliases.join(",") ?? "", ratePerMinute: String(item?.ratePerMinute ?? 15), ...draft }, saveLabel: kind === "rotate" ? "保存凭据" : "保存机器人",
      validate: v => { try { body(v); return null; } catch { return "请检查名称、数值范围与新的完整凭据。"; } },
      submit: async v => {
        const snapshot = body(v);
        // Clear live credential controls before any asynchronous work.
        for (const control of form!.node.querySelectorAll<HTMLInputElement>('input[type="password"]')) control.value = "";
        const fields = { ...(kind !== "rotate" ? robotMetadata(v) : {}), ...(kind !== "edit" ? { securityMode: mode } : {}) };
        try { return await write(item ? "/robots/" + encodeURIComponent(item.robotId) + (kind === "rotate" ? "/rotate" : "") : "/robots", kind === "edit" ? "PATCH" : "POST", { ...snapshot }, e, value => parseRobotMutation(value, { ...(item ? { robotId: item.robotId, revision: item.revision } : {}), ...(item && kind === "rotate" ? { generation: item.credentialGeneration } : {}), fields })); }
        finally { for (const key of ["accessToken", "secret", "keyword"]) { delete (snapshot as Record<string, unknown>)[key]; v[key] = ""; } }
      },
    });
  }
  async function openRobot(item: Robot, kind: "edit" | "rotate") {
    const e = epoch; busy = true;
    try { ctx.guard(); const detail = await ctx.request("/robots/" + encodeURIComponent(item.robotId)) as { robot: Robot; bindings: Binding[] }; guard(e); if (detail.robot.robotId !== item.robotId) throw new Error("Invalid detail"); robotForm(kind, detail.robot); }
    catch { if (current() && e === epoch) message.textContent = "群机器人读取失败。"; } finally { busy = false; }
  }
  async function confirmImpact(agentId: string, e: number, suffix = "") {
    guard(e); const value = await ctx.request("/robot-bindings/impact?agentId=" + encodeURIComponent(agentId)); guard(e);
    const text = impactText(value, agentId); details.hidden = false; details.replaceChildren(el("h2", "", "Agent 影响范围"), note(text));
    const answer = await ctx.dialogs.ask("推送策略影响", text + suffix, [["no", "取消"], ["yes", "确认 Agent 全部会话影响"]], "no"); guard(e);
    if (!writable()) throw new Error("Readonly"); return answer === "yes";
  }
  function bindingForm(item?: Binding) {
    if (item) { const id = item.bindingId; item = bindings.find(binding => binding.bindingId === id); if (!item) return; }
    const e = epoch; const candidates = agents.filter(a => a.enabled && a.kind === "local");
    const fields: FormField[] = [
      ...(!item ? [{ key: "agentId", label: "Agent", kind: "select" as const, required: true, options: [["", "请选择 Agent"], ...candidates.map(a => [a.agentId, a.displayName])] as Array<[string, string]> }, { key: "robotId", label: "群机器人", kind: "select" as const, required: true, options: [["", "请选择固定群机器人"], ...robots.filter(eligible).map(r => [r.robotId, r.displayName])] as Array<[string, string]> }] : []),
      { key: "confirmMode", label: "确认策略", kind: "select", options: [["always", "每次二次确认"], ["intent", "明确推送意图即可发送"]], hint: "always：每次都由发起人二次确认；intent：明确推送意图可直接发送。" },
      { key: "requesterHourlyQuota", label: "每人每小时上限", kind: "number", required: true, min: "1", max: "1000" }, { key: "dailyCap", label: "绑定每日上限", kind: "number", required: true, min: "1", max: "10000" },
    ];
    mount({ id: "robot-binding", title: "Agent 推送目标", fields, initial: { confirmMode: item?.confirmMode ?? "always", requesterHourlyQuota: String(item?.requesterHourlyQuota ?? 10), dailyCap: String(item?.dailyCap ?? 100) }, saveLabel: "保存推送策略",
      validate: v => {
        if (!item && (!candidates.some(a => a.agentId === v.agentId) || !robots.some(r => r.robotId === v.robotId && eligible(r)) || bindings.some(b => b.agentId === v.agentId && b.robotId === v.robotId))) return "请选择已启用本地 Agent 和尚未绑定的可用机器人。";
        try { policy(v); return null; } catch { return "请检查策略及配额范围。"; }
      },
      submit: async v => {
        const agentId = item?.agentId ?? String(v.agentId), body = { ...policy(v), ...(item ? { expectedRevision: item.revision } : { agentId, robotId: v.robotId }) };
        if (!(await confirmImpact(agentId, e))) throw new Error("Cancelled");
        return write(item ? "/robot-bindings/" + encodeURIComponent(item.bindingId) : "/robot-bindings", item ? "PATCH" : "POST", body, e, value => parseBindingMutation(value, { agentId, robotId: item?.robotId ?? String(v.robotId), ...(item ? { bindingId: item.bindingId, revision: item.revision } : { created: true }), fields: policy(v) }));
      },
    });
    if (!item) {
      const agent = form!.node.querySelector('[name="agentId"]') as HTMLSelectElement;
      agent.addEventListener("change", () => { if (current() && e === epoch && !isBusy()) (form!.node.querySelector('[name="robotId"]') as HTMLSelectElement).value = ""; });
    }
  }
  async function bindingAction(item: Binding, remove: boolean) {
    if (form && !(await beforeLeave())) return; if (!writable() || isBusy() || blocked) return;
    const latest = bindings.find(binding => binding.bindingId === item.bindingId); if (!latest) return; item = latest;
    const e = epoch; busy = true;
    try {
      const robotName = robots.find(robot => robot.robotId === item.robotId)?.displayName ?? item.robotId;
      const agentName = agents.find(agent => agent.agentId === item.agentId)?.displayName ?? item.agentId;
      const pair = `${robotName} → ${agentName}`;
      if (!(await confirmImpact(item.agentId, e, remove ? `解绑 ${pair}：将删除该推送目标绑定，未发送请求可能无法继续投递。` : item.enabled ? `停用绑定 ${pair}：该绑定不再投递，机器人本身与其他绑定不受影响。` : `启用绑定 ${pair}：恢复按绑定策略投递。`))) return;
      await write("/robot-bindings/" + encodeURIComponent(item.bindingId) + (remove ? "/unbind" : ""), remove ? "POST" : "PATCH", { expectedRevision: item.revision, ...(!remove ? { enabled: !item.enabled } : {}) }, e, value => parseBindingMutation(value, { bindingId: item.bindingId, agentId: item.agentId, robotId: item.robotId, revision: item.revision, removed: remove, fields: remove ? {} : { enabled: !item.enabled } })); close(); await load();
    } catch { if (current() && e === epoch && !blocked) message.textContent = "影响范围读取或操作未完成；未发送任何自动重试。"; } finally { busy = false; }
  }
  async function robotAction(item: Robot, kind: "toggle" | "remove" | "test") {
    if (form && !(await beforeLeave())) return; if (!writable() || isBusy() || blocked) return;
    const latest = robots.find(robot => robot.robotId === item.robotId); if (!latest) return; item = latest;
    const e = epoch; busy = true;
    try {
      if (kind === "test") {
        if (!item.enabled) return;
        const target = Object.freeze({ robotId: item.robotId, displayName: item.displayName, revision: item.revision, generation: item.credentialGeneration });
        const answer = await ctx.dialogs.ask("真实发送授权及重复发送风险", `本地名称不是可信群名或群 ID：${target.displayName}。固定钉钉群 Webhook，机器人 ID ${target.robotId}，修订 ${target.revision}，凭据版本 ${target.generation}。可能存在之前结果未知但已送达的测试；刷新或重新打开页面也不能排除。请先核对实际群消息，再接受重复发送风险并授权本次真实发送；占用配额，不触发 Agent。`, [["no", "取消"], ["yes", "确认真实发送并接受重复风险"]], "no");
        guard(e); if (answer !== "yes" || !writable()) return;
        try {
          const result = await ctx.request("/robots/" + encodeURIComponent(target.robotId) + "/test", { method: "POST", body: { expectedRevision: target.revision, expectedSecretGeneration: target.generation } }) as { outcome?: string; robot?: Robot };
          guard(e); message.textContent = delivery(result.outcome).message;
          if (result.robot?.robotId === target.robotId) { const updated = result.robot; robots = robots.map(robot => robot.robotId === target.robotId ? updated : robot); render(); }
        } catch (error) {
          if (!current() || e !== epoch) return;
          if (error !== null && typeof error === "object" && "status" in error && error.status === 409) {
            fail(); message.textContent = "目标修订或凭据已变化，本次未发送。请重新读取并接受最新状态，再重新确认固定群目标。";
          } else message.textContent = delivery(null).message;
        }
        return;
      }
      if (kind === "toggle") {
        const answer = await ctx.dialogs.ask(item.enabled ? "停用机器人" : "启用机器人", `${item.displayName}（${item.robotId}）当前 ${item.bindingCount} 个绑定。${item.enabled ? "停用将立即停止所有绑定的投递；不是删除。" : "启用将恢复按绑定策略投递。"}`, [["no", "取消"], ["yes", item.enabled ? "确认停用" : "确认启用"]], "no");
        guard(e); if (answer !== "yes" || !writable()) return;
      }
      if (kind === "remove") {
        const detail = await ctx.request("/robots/" + encodeURIComponent(item.robotId)) as { robot: Robot; bindings: Binding[] }; guard(e);
        if (detail.robot.revision !== item.revision) { fail(); return; }
        const answer = await ctx.dialogs.ask("移除机器人", `移除 ${item.displayName}：将删除机器人记录、凭据及 ${detail.bindings.length} 个 Agent 绑定。未发送的投递可能无法继续；不是暂停。`, [["no", "取消"], ["yes", "确认移除"]], "no"); guard(e); if (answer !== "yes") return;
      }
      await write("/robots/" + encodeURIComponent(item.robotId) + (kind === "remove" ? "/remove" : ""), kind === "remove" ? "POST" : "PATCH", { expectedRevision: item.revision, ...(kind === "toggle" ? { enabled: !item.enabled } : {}) }, e, value => kind === "remove" ? parseRobotRemoval(value, item.robotId) : parseRobotMutation(value, { robotId: item.robotId, revision: item.revision, fields: { enabled: !item.enabled } })); close(); await load();
    } catch { if (current() && e === epoch && !blocked) message.textContent = "操作未完成；请重新读取。"; } finally { busy = false; }
  }
  function renderHeadActions() {
    headActions.replaceChildren(reload, accept, control("添加群机器人", () => { void choose(() => robotForm("create")); }, true, "button primary"), control("添加推送目标", () => { void choose(() => bindingForm()); }));
  }
  function render() {
    list.replaceChildren(); renderHeadActions();
    if (!robots.length) list.append(note("还没有群机器人；添加配置不会自动发送测试消息。"));
    for (const robot of robots) {
      const row = el("article", "panel"); row.append(el("h2", "", robot.displayName), note(`本地别名：${robot.aliases.join("、") || "无"} · ${robot.robotId} · 修订 ${robot.revision}`), note(`${robot.enabled ? "启用" : "停用"} · ${robot.securityMode} · 凭据 ${robot.credentialStatus} / ${robot.credentialGeneration} · 健康 ${robot.health}`), note(`每分钟 ${robot.ratePerMinute} 条 · 最近一分钟 ${robot.sendsLastMinute ?? 0} 条 · 冷却至 ${robot.blockedUntil || "无"} · ${robot.bindingCount} 个绑定`));
      if (robot.lastError) row.append(note("存在投递诊断；请核对凭据与安全设置（敏感详情不回显）。"));
      row.append(control("编辑名称 / 速率", () => { void choose(() => openRobot(robot, "edit")); }), control("轮换凭据", () => { void choose(() => openRobot(robot, "rotate")); }), control(robot.enabled ? "停用机器人" : "启用机器人", () => { void robotAction(robot, "toggle"); }), control("发送测试", () => { void robotAction(robot, "test"); }), control("移除机器人", () => { void robotAction(robot, "remove"); })); list.append(row);
    }
    list.append(sectionHeading("Agent 推送绑定"));
    for (const item of bindings) {
      const row = el("article", "panel"); row.append(el("h3", "", (agents.find(a => a.agentId === item.agentId)?.displayName ?? item.agentId) + " → " + (robots.find(r => r.robotId === item.robotId)?.displayName ?? item.robotId)), note(`${item.enabled ? "启用" : "停用"} · ${item.confirmMode === "always" ? "每次二次确认" : "明确推送意图即可发送"} · 每人每小时 ${item.requesterHourlyQuota} · 每日 ${item.dailyCap} · 修订 ${item.revision}`), control("修改策略", () => { void choose(() => bindingForm(item)); }), control(item.enabled ? "停用绑定" : "启用绑定", () => { void bindingAction(item, false); }), control("解绑推送目标", () => { void bindingAction(item, true); })); list.append(row);
    }
  }
  const reload = button("重新读取", () => { void refresh(); });
  const accept = button("接受最新状态", () => { void (async () => {
    if (!current() || isBusy() || !blocked || !acceptedRead) return; const e = epoch;
    const answer = await ctx.dialogs.ask("接受最新状态", "放弃当前草稿并使用刚读取的修订；不会自动重发。", [["no", "继续编辑"], ["yes", "放弃草稿并接受"]], "no");
    if (!current() || e !== epoch || answer !== "yes") return; close(); blocked = false; acceptedRead = false; message.textContent = "已接受最新状态。"; render();
  })(); });
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "群机器人"));
  titleWrap.append(titleLine, note("本地名称不是可信群名。单向固定群 Webhook，不是入站连接，不支持任意私聊。"));
  // Populate once at creation so a failed first read still leaves the reload
  // and accept controls reachable; render() re-creates them with fresh state.
  renderHeadActions();
  header.append(titleWrap, headActions);
  node.append(header, message, list, editor, details);
  return { node, isDirty, isBusy, beforeLeave, refresh, dispose() { disposed = true; busy = false; epoch++; readEpoch++; navigation++; completion = null; lastSaved = undefined; form?.dispose(); form = undefined; robots = []; bindings = []; agents = []; list.replaceChildren(); details.replaceChildren(); message.textContent = ""; } };
}
