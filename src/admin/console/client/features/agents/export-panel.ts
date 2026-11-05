import type { FeatureContext } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { statusBadge } from "../../ui/index.ts";
import {
  AUTH_LABEL, exportError, LIMIT_LABEL, MISSING_LABEL, parseExport, parsePreview, type ExportMissing, type ExportPreview, type ExportView,
} from "./export-model.ts";

const API = "/api/auth/v1/agent-exports";
const NOTE_LIMIT = 1000;

/**
 * 「导出给 operator」 drawer content: lists exactly what the snapshot will carry (nothing is written until 导出), marks what
 * will NOT travel (credentials, private model routes) and offers the account's own knowledge bases, all unchecked.
 */
export function createAgentExportPanel(ctx: FeatureContext, agentId: string, hooks: { onExported?(view: ExportView): void } = {}) {
  const node = el("section", "export-panel"); node.dataset.design = "v2";
  const message = status(), body = el("div", "export-body");
  const noteBox = el("textarea"); noteBox.id = "agent-export-note"; noteBox.name = "agent-export-note"; noteBox.rows = 3; noteBox.maxLength = NOTE_LIMIT;
  noteBox.placeholder = "给 operator 的说明（可选）";
  const exportButton = button("导出给 operator", () => { void submit(); }, "button primary");
  const footer = el("div", "buttons"); footer.append(exportButton);
  node.append(el("p", "hint", "导出的是当下的快照：不含任何凭证，之后对 Agent 的修改不会同步，需要再次导出。"), message, body);
  let disposed = false, busy = false, epoch = 0, preview: ExportPreview | null = null;
  const selected = new Set<string>();
  const live = () => !disposed && ctx.isCurrent();
  const say = (text: string) => { message.textContent = text; };

  function section(title: string, ...children: Array<HTMLElement | string>): HTMLElement {
    const box = el("section", "panel"); box.append(el("h3", "", title));
    for (const child of children) box.append(typeof child === "string" ? note(child) : child);
    return box;
  }
  function lines(items: string[]): HTMLElement { const ul = el("ul", "export-list"); for (const item of items) ul.append(el("li", "", item)); return ul; }
  function modelLine(p: ExportPreview): HTMLElement {
    const row = el("p"), resolved = p.model.resolved;
    row.append(`${p.model.modelId} `);
    if (p.backupModel) row.append(`备用模型：${p.backupModel.modelId}（${p.backupModel.resolved.kind === "model_missing" ? "需另选平台模型" : "随快照导出"}） `);
    row.append(resolved.kind === "model_missing" ? statusBadge("warn", "私有模型，不随导出") : resolved.kind === "platform-default" ? statusBadge("ok", "平台默认模型") : statusBadge("ok", `平台模型 ${resolved.modelId}`));
    return row;
  }
  function render() {
    body.replaceChildren();
    if (preview === null) return;
    const p = preview;
    const profile = Object.entries({ 擅长: p.serviceProfile.specialty, 一句话: p.serviceProfile.tagline, 介绍: p.serviceProfile.intro, 示例: p.serviceProfile.example }).filter(([, v]) => v).map(([k, v]) => `${k}：${v}`);
    const instructions = el("textarea"); instructions.readOnly = true; instructions.rows = 6; instructions.value = p.instructions; instructions.setAttribute("aria-label", "将导出的指令");
    const limits = Object.entries(p.limits).filter(([, v]) => v !== null).map(([k, v]) => `${LIMIT_LABEL[k] ?? k}：${v}`);
    body.append(
      section("指令", instructions, `共 ${p.instructions.length} 字`),
      section("服务简介", profile.length ? lines(profile) : "（未填写）"),
      section("模型", modelLine(p), ...(p.model.resolved.kind === "model_missing" ? ["私有模型的路由与密钥不会离开你的账号；operator 导入时需要另选一个平台模型。"] : [])),
      section("思考强度与额度", lines([`思考强度：${p.thinkingEffort ?? "默认"}`, ...(limits.length ? limits : ["额度：不限"])])),
      section(`技能（${p.skills.length}）`, p.skills.length ? lines(p.skills.map(s => `${s.name} · ${s.digest.slice(0, 8)}${s.available ? "" : " · 技能包不可用"}`)) : "（无）", ...(p.skills.length ? ["技能会打成归档随包导出，导入时校验摘要。"] : [])),
      mcpSection(p),
      kbSection(p),
      section("给 operator 的说明", noteBox),
    );
    exportButton.disabled = busy;
  }
  function mcpSection(p: ExportPreview): HTMLElement {
    const box = section(`MCP 服务（${p.mcp.length}）`);
    if (p.mcp.length === 0) { box.append(note("（无）")); return box; }
    const ul = el("ul", "export-list");
    for (const s of p.mcp) {
      const li = el("li"); li.append(`${s.label} · ${s.url} · ${AUTH_LABEL[s.authKind] ?? s.authKind} · ${s.readOnly ? "只读" : "可写"} `);
      li.append(statusBadge("neutral", "凭证不随导出"));
      if (s.credentialState === "credential_missing") li.append(" ", statusBadge("warn", "缺凭据"));
      ul.append(li);
    }
    box.append(ul, note("只导出服务配置；operator 导入后需要在 MCP 页自行认证，认证前这些服务不可用。"));
    return box;
  }
  function kbSection(p: ExportPreview): HTMLElement {
    const box = section("知识库（默认不带）");
    if (!p.knowledgeAvailable) { box.append(note("暂时无法读取你的知识库列表，将不带知识库导出。")); return box; }
    if (p.knowledgeBases.length === 0) { box.append(note("你没有可共享的知识库。")); return box; }
    for (const kb of p.knowledgeBases) {
      const row = el("label", "check-row"), control = el("input"); control.type = "checkbox"; control.id = `export-kb-${kb.kbId}`; control.name = control.id; control.checked = selected.has(kb.kbId);
      control.addEventListener("change", () => { if (control.checked) selected.add(kb.kbId); else selected.delete(kb.kbId); });
      row.append(control, el("span", "", `${kb.name}（${kb.kbId}）`)); box.append(row);
    }
    box.append(note("勾选的知识库会向平台开放只读检索（不能修改、不能再分享）。你可以随时在「共享给群」撤回，撤回后平台 Agent 立即无法检索。"));
    return box;
  }
  function renderDone(view: ExportView) {
    body.replaceChildren(section("已提交给 operator",
      lines([`导出号：${view.exportId}`, `知识库：${view.knowledge.length === 0 ? "未带" : view.knowledge.map(k => k.kbId).join("、")}`]),
      ...(view.missing.length ? [note("导入时 operator 还需要补充：" + view.missing.map(missingText).join("；") + "。")] : []),
      "你可以在「我的账号」页的「我的导出」里查看状态或撤回。"));
    footer.replaceChildren();
  }
  const missingText = (m: ExportMissing) => `${MISSING_LABEL[m.kind]}（${m.id}）`;

  async function load() {
    const ticket = ++epoch;
    say("正在读取要导出的内容…");
    try {
      const value = await ctx.request(`${API}/preview/${encodeURIComponent(agentId)}`);
      if (!live() || ticket !== epoch) return;
      preview = parsePreview(value);
      if (preview === null) { say("读取失败，请重试。"); return; }
      say(""); render();
    } catch (error) { if (live() && ticket === epoch) say(exportError(error)); }
  }
  async function submit() {
    if (!live() || busy || preview === null) return;
    const kbIds = [...selected];
    if (kbIds.length > 0) {
      const answer = await ctx.dialogs.ask("向平台开放知识库？", `将向平台开放 ${kbIds.length} 个知识库的只读检索。你可以随时在「共享给群」撤回。`, [["cancel", "取消"], ["confirm", "确认导出"]], "cancel");
      if (answer !== "confirm" || !live()) return;
    }
    busy = true; exportButton.disabled = true; say("正在导出…");
    try {
      const value = await ctx.request(API, { method: "POST", body: { agentId, knowledgeKbIds: kbIds, ...(noteBox.value.trim() ? { note: noteBox.value.trim() } : {}) } });
      if (!live()) return;
      const view = parseExport((value as { export?: unknown } | null)?.export);
      if (view === null) { say("导出结果无法识别，请到「我的导出」确认。"); return; }
      say(""); renderDone(view); hooks.onExported?.(view);
    } catch (error) { if (live()) say(exportError(error)); }
    finally { busy = false; exportButton.disabled = false; }
  }
  node.append(footer);
  return {
    node, load, isDirty: () => !busy && (selected.size > 0 || noteBox.value.trim() !== "") && footer.childElementCount > 0,
    dispose() { disposed = true; epoch++; preview = null; selected.clear(); node.replaceChildren(); },
  };
}
