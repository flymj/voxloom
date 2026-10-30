import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { boolean, integer, oneOf, record, scrub, text, uuid } from "./metadata.ts";
import { ApiError } from "../../core/errors.ts";

const base = "/api/auth/v1/personal-digital-twin";
type Config = { agentId: string; enabled: boolean; revision: number };
type Level = "read" | "write" | "high";
type Selection = { skills: string[]; plugins: Array<{ id: string; level: Level }>; mcp: Array<{ serverId: string; tools: Array<{ name: string; level: Level }> }> };
type Group = { id: string; name: string; enabled: boolean; replyMode: "approval" | "automatic"; hostExecutionAuthorized: boolean; triggerAliases: string[]; revision: number; share: Selection };
type Candidate = { id: string; name: string; hint: string; expiresAt: number };
type Draft = { id: string; taskId: string | null; kind: "task" | "resource_notice"; groupName: string; text: string; digest: string; revision: number; status: string };
const statusLabels: Record<string,string> = { pending: "等待发送；帐号忙时将在空闲后自动继续", awaiting_approval: "等待确认", sending: "发送中或状态待确认", accepted: "已提交发送，送达未确认", sent: "已送达", rejected: "已拒绝", cancelled: "已取消", expired: "已过期", failed: "发送失败", unknown: "发送结果未知" };
function configOf(value: unknown): Config | null { if (value === null) return null; const r = record(value); return { agentId: text(r.agentId, 128), enabled: boolean(r.enabled), revision: integer(r.revision) }; }
function groupsOf(value: unknown): Group[] { if (!Array.isArray(value) || value.length > 500) throw Error("invalid groups"); return value.map(item => { const r = record(item), share = record(r.share); if (!Array.isArray(share.skills) || !Array.isArray(share.plugins) || !Array.isArray(share.mcp) || !Array.isArray(r.triggerAliases) || r.triggerAliases.length > 8) throw Error("invalid share"); return { id: uuid(r.id), name: text(r.name, 512), enabled: boolean(r.enabled), replyMode: oneOf(r.replyMode, ["approval", "automatic"] as const), hostExecutionAuthorized: boolean(r.hostExecutionAuthorized), triggerAliases: r.triggerAliases.map(item => text(item, 32)), revision: integer(r.revision), share: { skills: share.skills.map(item => text(item, 128)), plugins: share.plugins.map(item => { const p = record(item); return { id: text(p.id, 128), level: oneOf(p.level, ["read", "write", "high"] as const) }; }), mcp: share.mcp.map(item => { const m = record(item); if (!Array.isArray(m.tools)) throw Error("invalid tools"); return { serverId: text(m.serverId, 128), tools: m.tools.map(tool => { const t = record(tool); return { name: text(t.name, 256), level: oneOf(t.level, ["read", "write", "high"] as const) }; }) }; }) } }; }); }
function draftsOf(value: unknown): Draft[] { if (!Array.isArray(value) || value.length > 200) throw Error("invalid drafts"); return value.map(item => { const r = record(item), digest = text(r.digest, 64), state = text(r.status, 32), kind = oneOf(r.kind, ["task", "resource_notice"] as const), taskId = r.taskId === null ? null : uuid(r.taskId); if (!/^[a-f0-9]{64}$/.test(digest) || !Object.hasOwn(statusLabels, state) || (kind === "resource_notice") !== (taskId === null)) throw Error("invalid draft"); return { id: uuid(r.id), taskId, kind, groupName: text(r.groupName, 512), text: text(r.text, 40000), digest, revision: integer(r.revision), status: state }; }); }

export function createDigitalTwin(ctx: FeatureContext): FeaturePage {
  const node = el("section", "acct-section personal-panel"), body = el("div"), message = status();
  node.id = "personal-digital-twin"; node.append(el("h2", "", "钉钉数字分身"), note("先选择本人启用的 Agent 并保存配置，再搜索群；新配置和新群默认关闭。"), message, body);
  const owner = ctx.session.user?.userId;
  let disposed = false, busy = false, epoch = 0, config: Config | null = null, groups: Group[] = [], drafts: Draft[] = [], candidates: Candidate[] = [], complete = true, searched = false, queryText = "", searchError = "";
  let agents: Array<{ id: string; name: string }> = [];
  let editor: { groupId: string; selection: Selection; catalog: { skills: Array<{ name: string; level: Level }>; plugins: Array<{ id: string; name: string }>; mcp: Array<{ id: string; name: string; available: boolean; tools: Array<{ name: string; level: Level; share: "read" | "write"; readOnly: boolean }> }> }; plan: { token: string; preview: string[] } | null } | null = null;
  let listener: { state: string; reason: string | null; coverage: string | null; history: Array<{ reason: string; recordedAt: number }>; resourceIssues: Array<{ groupName: string; reason: "changed" | "unavailable" }> } | null = null;
  const chosen = new Set<string>();
  function dispose() { if (disposed) return; disposed = true; epoch++; chosen.clear(); candidates = []; agents = []; drafts = []; editor = null; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || !owner || ctx.session.operator || ctx.session.user?.userId !== owner) { dispose(); return false; } return true; }
  function failureText(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.status === 401) return "授权已失效，请重新连接钉钉 DWS。";
      if (error.code.startsWith("twin_") || error.code === "conflict" || error.code === "not_found" || error.code === "unavailable") return error.message;
    }
    return "操作未确认，请重新读取并检查账号授权后再试。";
  }
  async function action(fn: () => Promise<void>, sink: "page" | "search" = "page") { if (!current() || busy) return; busy = true; const ticket = ++epoch; try { await fn(); if (!current() || ticket !== epoch) return; if (sink === "search") searchError = ""; else message.textContent = ""; } catch (error) { if (current() && ticket === epoch) { const text = failureText(error); if (sink === "search") searchError = text; else message.textContent = text; } } finally { if (current() && ticket === epoch) { busy = false; render(); } } }
  async function read() {
    if (!current()) return;
    const [rawAgents, rawConfig, rawGroups, rawDrafts, rawStatus] = await Promise.all([ctx.request("/api/auth/v1/agents"), ctx.request(base + "/config"), ctx.request(base + "/groups"), ctx.request(base + "/drafts"), ctx.request(base + "/status")]);
    if (!current()) return;
    if (!Array.isArray(rawAgents) || rawAgents.length > 200) throw Error("invalid agents");
    agents = rawAgents.flatMap(item => { const r = record(item); return r.ownerAccountId === owner && r.kind === "local" ? [{ id: text(r.agentId, 128), name: text(r.name, 120) }] : []; });
    config = configOf(rawConfig); groups = groupsOf(rawGroups); drafts = draftsOf(rawDrafts);
    const s = record(rawStatus); if (!Array.isArray(s.history) || s.history.length > 50 || !Array.isArray(s.resourceIssues) || s.resourceIssues.length > 500) throw Error("invalid status");
    listener = { state: oneOf(s.state, ["stopped", "connecting", "ready", "degraded", "held"] as const), reason: s.reason === null ? null : text(s.reason, 128), coverage: s.coverage === null ? null : oneOf(s.coverage, ["uncertain"] as const), history: s.history.map(item => { const r = record(item); return { reason: text(r.reason, 128), recordedAt: integer(r.recordedAt) }; }), resourceIssues: s.resourceIssues.map(item => { const r = record(item); uuid(r.groupId); return { groupName: text(r.groupName, 512), reason: oneOf(r.reason, ["changed", "unavailable"] as const) }; }) };
  }
  async function refresh() { await action(read); }
  function render() {
    scrub(body); body.replaceChildren(); if (!current()) return;
    if (listener) {
      const labels: Record<string,string> = { stopped: "已停止", connecting: "正在连接", ready: "监听就绪", degraded: "监听不可用", held: "监听等待恢复" };
      const reasons: Record<string,string> = { cleanup_pending: "监听清理未完成，请联系管理员检查后恢复。", self_identity_unverified: "无法确认本人身份，请检查钉钉联系人查询权限。", no_enabled_groups: "请先启用所选群。", listener_error: "监听失败，请检查钉钉授权与群支持情况。" };
      body.append(note(labels[listener.state] ?? "监听状态不可用"));
      if (listener.reason) body.append(note(reasons[listener.reason] ?? "监听暂不可用，请检查钉钉授权与群支持情况。"));
      if (listener.coverage) body.append(note("覆盖范围不确定，断线期间可能遗漏消息。"));
      for (const item of listener.history) if (item.reason !== "settled") body.append(note(item.reason === "expired" ? "有排队消息已过期。" : item.reason === "resource_unavailable" ? "共享资源暂时无法验证，请恢复连接后在群里重新 @。" : item.reason === "resource_changed" ? "共享资源已变化，请重新确认后在群里重新 @。" : "有排队消息因配置或授权变化而取消。"));
      for (const item of listener.resourceIssues) body.append(note(item.groupName + (item.reason === "changed" ? "：共享资源已变化，请重新选择并确认。" : "：暂时无法验证共享资源，请检查连接及权限后重试。")));
    }
    const picker = select("twin-agent", [["", "请选择 Agent"], ...agents.map(agent => [agent.id, agent.name] as const)], config?.agentId ?? "");
    body.append(field("个人 Agent", picker), button("创建 Agent", () => ctx.navigate("#agents/new")), button("管理所选 Agent", () => { if (picker.value) ctx.navigate("#agents/" + encodeURIComponent(picker.value)); }));
    const enabled = check("twin-enabled", "启用数字分身", config?.enabled ?? false, () => {}); body.append(enabled);
    body.append(button("保存分身配置", () => void action(async () => { if (!picker.value) throw Error("missing agent"); const box = enabled.querySelector("input") as HTMLInputElement; await ctx.request(base + "/config", { method: "PATCH", body: { agentId: picker.value, enabled: box.checked, expectedRevision: config?.revision ?? 0 } }); await read(); })));
    body.append(button("连接钉钉 DWS", () => ctx.navigate("#personal/accounts/plugins/dws")));
    if (config) {
      const query = input("twin-search", queryText); query.addEventListener("input", () => { queryText = query.value; }); body.append(field("群名称", query));
      body.append(button("搜索群", () => void action(async () => {
        const r = record(await ctx.request(base + "/group-search", { method: "POST", body: { query: query.value } }));
        if (!Array.isArray(r.candidates) || r.candidates.length > 500) throw Error("invalid candidates");
        candidates = r.candidates.map(item => { const c = record(item); return { id: uuid(c.id), name: text(c.name, 512), hint: text(c.hint, 32), expiresAt: integer(c.expiresAt) }; });
        complete = boolean(r.complete); searched = true; chosen.clear(); searchError = "";
      }, "search")));
      const searchMessage = status(); searchMessage.id = "twin-search-message"; searchMessage.textContent = searchError; body.append(searchMessage);
      if (searched && !candidates.length) body.append(note("没有找到可选择的群。"));
      if (candidates.length || !complete) {
        if (!complete) body.append(note("搜索结果可能不完整，请检查钉钉权限或缩小搜索范围。"));
        for (const candidate of candidates) body.append(check("twin-candidate-" + candidate.id, candidate.name + (candidate.hint && candidates.filter(item => item.name === candidate.name).length > 1 ? " · " + candidate.hint : ""), chosen.has(candidate.id), yes => { if (yes) chosen.add(candidate.id); else chosen.delete(candidate.id); }));
        body.append(button("添加所选群", () => void action(async () => { if (!chosen.size) throw Error("select groups"); await ctx.request(base + "/groups", { method: "POST", body: { candidateIds: [...chosen] } }); chosen.clear(); candidates = []; complete = true; searched = false; await read(); })));
      }
    }
    body.append(el("h3", "", "已选择的群"));
    for (const group of groups) {
      const row = el("div", "twin-group"), enabledGroup = check("twin-group-" + group.id, group.name + " · 启用", group.enabled, () => {}), mode = select("twin-mode-" + group.id, [["approval", "确认后发送"], ["automatic", "自动发送"]], group.replyMode);
      const hostAccess = check("twin-host-access-" + group.id, "允许此群以本人可访问的工作环境执行", group.hostExecutionAuthorized, () => {});
      const aliases = input("twin-aliases-" + group.id, group.triggerAliases.join(", "));
      row.append(enabledGroup, mode, hostAccess, note("执行时可访问本人能访问的本地文件、工作目录和工具，可能访问其中的凭据。请只为信任的群开启；发回群里的内容仍受共享设置约束。"), field("群触发名（不含 @，用逗号或空格分隔）", aliases), note("最多 8 个，每个 1–32 位，只用英文字母、数字、下划线或连字符；留空时仅本人被真实 @ 触发；本人发出的消息及已知代答仍会忽略。"), button("保存群设置", () => void action(async () => { const box = enabledGroup.querySelector("input") as HTMLInputElement, access = hostAccess.querySelector("input") as HTMLInputElement; await ctx.request(base + "/groups/" + group.id, { method: "PATCH", body: { expectedRevision: group.revision, enabled: box.checked, replyMode: mode.value, hostExecutionAuthorized: access.checked, triggerAliases: aliases.value.split(/[,\s]+/u).filter(Boolean) } }); editor = null; await read(); })));
      row.append(button("配置共享资源", () => void action(async () => {
        const raw = record(await ctx.request(base + "/resources")); if (!Array.isArray(raw.skills) || !Array.isArray(raw.plugins) || !Array.isArray(raw.mcp)) throw Error("invalid catalog");
        const catalog = { skills: raw.skills.map(item => { const v = record(item); return { name: text(v.name, 128), level: oneOf(v.level, ["read", "write", "high"] as const) }; }), plugins: raw.plugins.map(item => { const v = record(item); return { id: text(v.id, 128), name: text(v.name, 256) }; }), mcp: raw.mcp.map(item => { const v = record(item); if (!Array.isArray(v.tools)) throw Error("invalid tools"); return { id: text(v.id, 128), name: text(v.name, 256), available: boolean(v.available), tools: v.tools.map(item => { const t = record(item); return { name: text(t.name, 256), level: oneOf(t.level, ["read", "write", "high"] as const), share: oneOf(t.share, ["read", "write"] as const), readOnly: boolean(t.readOnly) }; }) }; }) };
        editor = { groupId: group.id, selection: structuredClone(group.share), catalog, plan: null };
      })));
      if (editor?.groupId === group.id) {
        const edit = editor, selection = edit.selection;
        row.append(note("共享后群成员可使用所选能力；MCP 写工具仍需独立审批。"));
        for (const skill of edit.catalog.skills) row.append(check("twin-share-skill-" + skill.name, "技能 " + skill.name + " · " + skill.level, selection.skills.includes(skill.name), yes => { selection.skills = selection.skills.filter(name => name !== skill.name); if (yes) selection.skills.push(skill.name); edit.plan = null; render(); }));
        for (const plugin of edit.catalog.plugins) {
          const levels = select("twin-share-plugin-" + plugin.id, [["", "不共享"], ["read", "读"], ["write", "写"], ["high", "高风险"]], selection.plugins.find(item => item.id === plugin.id)?.level ?? "");
          levels.addEventListener("change", () => { selection.plugins = selection.plugins.filter(item => item.id !== plugin.id); if (levels.value) selection.plugins.push({ id: plugin.id, level: levels.value as Level }); edit.plan = null; render(); });
          row.append(field("插件 " + plugin.name, levels));
        }
        edit.catalog.mcp.forEach((server, serverIndex) => {
          if (!server.available) { row.append(note(server.name + "：无法读取工具，请检查连接与权限。")); return; }
          server.tools.forEach((tool, toolIndex) => {
            const choices: Array<readonly [string,string]> = [["", "不共享"]];
            if (tool.share === "read") choices.push(["read", "读"]);
            if (tool.share === "write" && !tool.readOnly) { if (tool.level !== "high") choices.push(["write", "写"]); choices.push(["high", "高风险"]); }
            const control = select("twin-share-mcp-" + serverIndex + "-" + toolIndex, choices, selection.mcp.find(item => item.serverId === server.id)?.tools.find(item => item.name === tool.name)?.level ?? "");
            control.addEventListener("change", () => { let item = selection.mcp.find(value => value.serverId === server.id); if (!item) { item = { serverId: server.id, tools: [] }; selection.mcp.push(item); } item.tools = item.tools.filter(value => value.name !== tool.name); if (control.value) item.tools.push({ name: tool.name, level: control.value as Level }); selection.mcp = selection.mcp.filter(value => value.tools.length); edit.plan = null; render(); });
            row.append(field("MCP " + server.name + " / " + tool.name, control));
          });
        });
        row.append(button("预览共享", () => void action(async () => { const p = record(await ctx.request(base + "/groups/" + group.id + "/share-plan", { method: "POST", body: { expectedRevision: group.revision, ...selection } })); if (!Array.isArray(p.preview) || p.preview.length > 512) throw Error("invalid preview"); edit.plan = { token: uuid(p.token), preview: p.preview.map(item => text(item, 512)) }; })));
        if (edit.plan) { row.append(note("确认后以下能力可在本群使用：")); for (const line of edit.plan.preview) row.append(note(line)); row.append(button("确认共享", () => void action(async () => { await ctx.request(base + "/groups/" + group.id + "/share-confirm", { method: "POST", body: { token: edit.plan!.token, expectedRevision: group.revision } }); editor = null; await read(); }))); }
      }
      body.append(row);
    }
    body.append(el("h3", "", "回复草稿"));
    for (const draft of drafts) {
      const row = el("div", "twin-draft"); row.append(el("strong", "", draft.groupName), ...(draft.kind === "resource_notice" ? [note("共享权限提示")] : []), note(statusLabels[draft.status]!), el("p", "", draft.text));
      if (draft.status === "awaiting_approval") for (const [label, decision] of [["批准发送", "approve"], ["拒绝发送", "reject"]] as const) row.append(button(label, () => void action(async () => { await ctx.request(base + "/drafts/" + draft.id + "/decision", { method: "POST", body: { revision: draft.revision, digest: draft.digest, decision } }); await read(); })));
      body.append(row);
    }
    for (const control of body.querySelectorAll("button, input, select")) (control as HTMLButtonElement).disabled = busy;
  }
  render();
  return { node, refresh, dispose, isBusy: () => busy, isDirty: () => false, beforeLeave: async () => !current() || !busy };
}
