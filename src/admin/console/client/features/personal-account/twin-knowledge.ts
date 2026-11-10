import { boolean, integer, oneOf, record, text } from "./metadata.ts";
import { button, el, note } from "../../ui/dom.ts";
import { createKbPicker, type VisibleKb } from "../../ui/kb-picker.ts";

export type TwinKnowledgeSelection = { mode: "inherit" } | { mode: "custom"; kbRefs: string[] };
export type TwinKnowledgeGrant = { items: string[]; mode: "subset" | "follow_twin" };
export type TwinKnowledgeContext = {
  agentRevision: number;
  agentRefs: string[];
  selection: TwinKnowledgeSelection;
  selectedRefs: string[];
  catalog: { status: "ready" | "partial" | "unavailable"; kbs: VisibleKb[]; sourceVersions?: Record<string, string> };
};

const BARE_KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const SOURCE_REF = /^([pus]):([a-z0-9][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_-]{0,255})$/;
function validRef(ref: string): boolean { return BARE_KB_ID.test(ref) || SOURCE_REF.test(ref); }
function onlyKeys(value:Record<string,unknown>,allowed:readonly string[]):void{if(Object.keys(value).some(key=>!allowed.includes(key)))throw Error("unknown knowledge field");}
export function twinKnowledgeRefs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16) throw Error("invalid knowledge refs");
  const refs = value.map(item => text(item, 512));
  if (refs.some(ref => !validRef(ref)) || new Set(refs).size !== refs.length) throw Error("invalid knowledge refs");
  return refs;
}
export function twinKnowledgeSelection(value: unknown, defaultInherit = false): TwinKnowledgeSelection {
  if (value === undefined && defaultInherit) return { mode: "inherit" };
  const r = record(value), mode = oneOf(r.mode, ["inherit", "custom"] as const);
  if (mode === "inherit") { onlyKeys(r,["mode"]); return { mode }; }
  onlyKeys(r,["mode","kbRefs"]);return { mode, kbRefs: twinKnowledgeRefs(r.kbRefs) };
}
export function cloneTwinKnowledge(selection: TwinKnowledgeSelection): TwinKnowledgeSelection {
  return selection.mode === "inherit" ? { mode: "inherit" } : { mode: "custom", kbRefs: [...selection.kbRefs] };
}
export function sameTwinKnowledge(a: TwinKnowledgeSelection, b: TwinKnowledgeSelection): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
export function twinKnowledgeGrant(value: unknown): TwinKnowledgeGrant {
  if (value === undefined) return { items: [], mode: "subset" };
  if (Array.isArray(value)) return { items: twinKnowledgeRefs(value), mode: "subset" };
  const r = record(value);onlyKeys(r,["items","mode"]);const items = twinKnowledgeRefs(r.items), mode = r.mode === undefined ? "subset" : oneOf(r.mode, ["subset", "follow_twin"] as const);
  if (mode === "follow_twin" && items.length) throw Error("follow_twin grant must not contain items");
  return { items, mode };
}
function visibleKb(value: unknown): VisibleKb {
  const r = record(value), ref = text(r.ref, 512), source = oneOf(r.source, ["self", "provisioned", "user", "shared"] as const);
  const sourceId = text(r.sourceId, 128), kbId = text(r.kbId, 256), name = text(r.name, 512), label = text(r.label, 512);
  if (!validRef(ref) || !BARE_KB_ID.test(kbId)) throw Error("invalid visible knowledge base");
  if (source === "self") {
    if (sourceId !== "self" || ref !== kbId) throw Error("invalid self knowledge base");
  } else {
    const prefix = source === "provisioned" ? "p" : source === "user" ? "u" : "s";
    if (!new RegExp("^" + prefix + ":[a-z0-9][a-z0-9-]{0,63}$").test(sourceId) || ref !== sourceId + "/" + kbId) throw Error("invalid sourced knowledge base");
  }
  return { ref, source, sourceId, label, kbId, name, queryable: boolean(r.queryable), docs: integer(r.docs) };
}
export function twinKnowledgeContext(value: unknown): TwinKnowledgeContext {
  const r = record(value), agentRefs = twinKnowledgeRefs(r.agentRefs), selection = twinKnowledgeSelection(r.selection), selectedRefs = twinKnowledgeRefs(r.selectedRefs);
  const expected = selection.mode === "inherit" ? agentRefs : selection.kbRefs;
  if (JSON.stringify(selectedRefs) !== JSON.stringify(expected)) throw Error("inconsistent knowledge context");
  const rawCatalog = record(r.catalog), status = oneOf(rawCatalog.status, ["ready", "partial", "unavailable"] as const);
  if (!Array.isArray(rawCatalog.kbs) || rawCatalog.kbs.length > 500) throw Error("invalid knowledge catalog");
  const kbs = rawCatalog.kbs.map(visibleKb);
  if (new Set(kbs.map(kb => kb.ref)).size !== kbs.length) throw Error("duplicate knowledge catalog row");
  let sourceVersions: Record<string, string> | undefined;
  if (rawCatalog.sourceVersions !== undefined) {
    const versions = record(rawCatalog.sourceVersions); sourceVersions = {};
    for (const [key, value] of Object.entries(versions)) sourceVersions[text(key, 128)] = text(value, 512);
  }
  return { agentRevision: integer(r.agentRevision, 1), agentRefs, selection, selectedRefs, catalog: { status, kbs, ...(sourceVersions ? { sourceVersions } : {}) } };
}
export function selectedTwinKnowledgeRefs(selection: TwinKnowledgeSelection, agentRefs: readonly string[] | null): string[] | null {
  return selection.mode === "custom" ? [...selection.kbRefs] : agentRefs === null ? null : [...agentRefs];
}
export function effectiveTwinKnowledgeRefs(selectedRefs: readonly string[] | null, grant: TwinKnowledgeGrant): string[] | null {
  if (selectedRefs === null) return null;
  if (grant.mode === "follow_twin") return [...selectedRefs];
  const allowed = new Set(grant.items);
  return selectedRefs.filter(ref => allowed.has(ref));
}

export function renderTwinKnowledgeEditor(options: {
  selection: TwinKnowledgeSelection;
  context: TwinKnowledgeContext | null;
  contextAgentId: string;
  draftAgentId: string;
  disabled: boolean;
  onChange: (selection: TwinKnowledgeSelection) => void;
}): HTMLElement {
  const { selection, context, disabled } = options, section = el("section", "twin-instance-knowledge");
  section.id = "twin-instance-knowledge";
  section.append(el("h3", "", "实例知识库"));
  const sameAgent = options.contextAgentId === options.draftAgentId;
  const stale = !context || context.catalog.status !== "ready";
  if (selection.mode === "inherit") {
    section.append(el("strong", "", "跟随 Agent"), note("使用 Agent 当前默认知识库；仅当前分身的跟随方式可在此修改。"));
    if (!sameAgent) section.append(note("保存 Agent 切换后读取新默认；当前草稿尚未生效。"));
    else if (context) {
      const names = new Map(context.catalog.kbs.map(kb => [kb.ref, kb.name]));
      section.append(note("当前默认：" + (context.agentRefs.length ? context.agentRefs.map(ref => names.get(ref) ?? ref + "（名称未列出）").join("、") : "未关联知识库")));
    }
    if (!context) section.append(note("知识库上下文暂不可用；保留已保存选择，不能初始化自定义。"));
    else if (context.catalog.status === "partial") section.append(note("目录不完整：可以按 Agent 默认初始化，但禁止新增其他知识库。"));
    else if (context.catalog.status === "unavailable") section.append(note("知识目录不可用：可以按 Agent 默认初始化，但禁止新增其他知识库。"));
    const customize = button("自定义知识库", () => {
      if (!context || !sameAgent || disabled) return;
      options.onChange({ mode: "custom", kbRefs: [...context.agentRefs] });
    });
    customize.disabled = disabled || !context || !sameAgent;
    section.append(customize);
    return section;
  }
  section.append(note("自定义知识库仅作用于当前分身，不修改 Agent 或其他分身。"));
  if (!selection.kbRefs.length) section.append(note("此分身不使用知识库"));
  if (!context) section.append(note("知识库上下文暂不可用；禁止新增，已选项目仍可移除。"));
  else if (context.catalog.status === "partial") section.append(note("目录不完整或已过期：禁止新增，旧失效引用可删除。"));
  else if (context.catalog.status === "unavailable") section.append(note("知识目录不可用：禁止新增，旧失效引用可删除。"));
  const catalog = context?.catalog.kbs.map(kb => stale ? { ...kb, stale: true } : kb) ?? [];
  const picker = createKbPicker(catalog, selection.kbRefs, refs => options.onChange({ mode: "custom", kbRefs: refs }), { stale });
  picker.node.id = "twin-instance-knowledge-picker";
  picker.setBusy(disabled);
  section.append(picker.node, button("恢复跟随 Agent", () => options.onChange({ mode: "inherit" })));
  return section;
}
