import { button, el, input, note } from "./dom.ts";

/** One row of GET /knowledge/visible. `ref` is exactly what an Agent binds. */
export interface VisibleKb {
  ref: string; source: "self" | "provisioned" | "user" | "shared"; sourceId: string; label: string;
  kbId: string; name: string; queryable: boolean; docs: number;
  /** Last-known row retained after its source or the whole catalog failed to refresh. */
  stale?: boolean;
}
export interface VisibleSource {
  sourceId: string; kind: VisibleKb["source"]; label: string; available: boolean;
  /** Availability and authorization are unconfirmed; `available` is only the last-known probe result. */
  stale?: boolean;
}
export interface VisibleCatalog { kbs: VisibleKb[]; sources: VisibleSource[] }
export const MAX_KB_BINDINGS = 16;
export const BARE_KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const SOURCE_REF = /^([pus]):([a-z0-9][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_-]{0,255})$/;
const GROUPS: ReadonlyArray<readonly [VisibleKb["source"], string]> = [["self", "本账号"], ["provisioned", "平台共享"], ["user", "我的来源"], ["shared", "他人共享"]];
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const validLabel = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 200;
function sourceKind(sourceId: string): VisibleKb["source"] | null {
  if (sourceId === "self") return "self";
  if (sourceId.startsWith("p:")) return "provisioned";
  if (sourceId.startsWith("u:")) return "user";
  if (sourceId.startsWith("s:")) return "shared";
  return null;
}

/** Atomic parser shared by every visible-KB consumer. A partial or coercive DTO is not a catalog. */
export function parseVisibleCatalog(value: unknown): VisibleCatalog | null {
  if (!object(value) || !Array.isArray(value.kbs) || !Array.isArray(value.sources) || value.sources.length === 0) return null;
  const sources: VisibleSource[] = [], byId = new Map<string, VisibleSource>();
  for (const item of value.sources) {
    if (!object(item) || typeof item.sourceId !== "string" || !validLabel(item.label) || typeof item.available !== "boolean") return null;
    const kind = sourceKind(item.sourceId);
    if (kind === null || item.kind !== kind || byId.has(item.sourceId)) return null;
    if (kind !== "self" && !new RegExp("^[pus]:[a-z0-9][a-z0-9-]{0,63}$").test(item.sourceId)) return null;
    const source = { sourceId: item.sourceId, kind, label: item.label, available: item.available };
    sources.push(source); byId.set(source.sourceId, source);
  }
  const kbs: VisibleKb[] = [], seen = new Set<string>();
  for (const item of value.kbs) {
    const r = item;
    if (!object(r) || typeof r.ref !== "string" || typeof r.sourceId !== "string" || !validLabel(r.label)
      || typeof r.kbId !== "string" || !BARE_KB_ID.test(r.kbId) || typeof r.name !== "string" || typeof r.queryable !== "boolean"
      || typeof r.docs !== "number" || !Number.isSafeInteger(r.docs) || r.docs < 0 || seen.has(r.ref)) return null;
    const source = byId.get(r.sourceId);
    if (!source || source.kind !== r.source || source.label !== r.label || !source.available) return null;
    if (r.source === "self") {
      if (r.sourceId !== "self" || r.ref !== r.kbId) return null;
    } else {
      const match = SOURCE_REF.exec(r.ref), prefix = r.source === "provisioned" ? "p" : r.source === "user" ? "u" : "s";
      if (!match || match[1] !== prefix || r.sourceId !== prefix + ":" + match[2] || r.kbId !== match[3]) return null;
    }
    seen.add(r.ref);
    kbs.push({ ref: r.ref, source: source.kind, sourceId: r.sourceId, label: r.label, kbId: r.kbId, name: r.name, queryable: r.queryable, docs: r.docs });
  }
  return { kbs, sources };
}
/** Strict personal/read authorization semantics: legacy empty sources are never inferred here. */
export function parseVisibleKbs(value: unknown): VisibleKb[] | null {
  return parseVisibleCatalog(value)?.kbs ?? null;
}

/** Legacy read-only DTO compatibility exclusively for operator and installation listings, never personal confirmation. */
export function parseOperatorInstallationVisibleKbs(value: unknown): VisibleKb[] | null {
  const parsed = parseVisibleCatalog(value);
  if (parsed) return parsed.kbs;
  if (object(value) && Array.isArray(value.kbs) && Array.isArray(value.sources) && value.sources.length === 0) {
    if (value.kbs.length === 0) return [];
    const inferred = new Map<string, { sourceId: string; kind: unknown; label: unknown; available: true }>();
    for (const row of value.kbs) {
      if (!object(row) || typeof row.sourceId !== "string") return null;
      const prior = inferred.get(row.sourceId);
      if (prior && (prior.kind !== row.source || prior.label !== row.label)) return null;
      inferred.set(row.sourceId, { sourceId: row.sourceId, kind: row.source, label: row.label, available: true });
    }
    return parseVisibleCatalog({ kbs: value.kbs, sources: [...inferred.values()] })?.kbs ?? null;
  }
  return null;
}

/** Merge only sources that answered. Failed sources keep their old rows and never become a confirmed revocation. */
export function mergeVisibleCatalog(previous: VisibleCatalog | null, next: VisibleCatalog): VisibleCatalog {
  const kbs: VisibleKb[] = [];
  for (const source of next.sources) {
    if (source.available) kbs.push(...next.kbs.filter(row => row.sourceId === source.sourceId));
    else kbs.push(...(previous?.kbs ?? []).filter(row => row.sourceId === source.sourceId).map(row => ({ ...row, stale: true })));
  }
  return { kbs, sources: next.sources.map(source => ({ ...source, ...(source.available ? {} : { stale: true }) })) };
}
export function staleVisibleCatalog(previous: VisibleCatalog): VisibleCatalog {
  return { kbs: previous.kbs.map(row => ({ ...row, stale: true })), sources: previous.sources.map(source => ({ ...source, stale: true })) };
}

export interface KbPicker {
  node: HTMLElement;
  selected(): string[];
  setSelected(refs: readonly string[]): void;
  setCatalog(kbs: readonly VisibleKb[]): void;
  setStale(stale: boolean): void;
  setBusy(busy: boolean): void;
}

/** Checkbox list of visible KBs. Stale rows are history: existing selections can be removed, never added. */
export function createKbPicker(kbs: readonly VisibleKb[], initial: readonly string[], onChange: (refs: string[]) => void, options: { stale?: boolean; allowManual?: boolean } = {}): KbPicker {
  const node = el("div", "kb-picker"); node.id = "field-knowloomKbs-picker";
  let catalog = [...kbs], known = new Set(catalog.map(kb => kb.ref));
  let selected = [...initial], busy = false, stale = options.stale === true;
  const allowManual = options.allowManual !== false;
  const list = el("div", "kb-picker-list"), count = note("", "hint"), message = note("", "hint warning");
  const manual = input("kb-picker-manual", ""); manual.placeholder = "手动添加本账号知识库标识";
  const add = button("手动添加", addManual, "button small");
  function order(set: Set<string>, prior: readonly string[]): string[] {
    return [...catalog.filter(kb => set.has(kb.ref)).map(kb => kb.ref), ...prior.filter(ref => !known.has(ref) && set.has(ref))];
  }
  function emit(next: string[]) { selected = next; render(); onChange([...next]); }
  function toggle(ref: string, on: boolean) {
    const current = catalog.find(kb => kb.ref === ref);
    if (busy || (on && (!current || current.stale))) return;
    const set = new Set(selected);
    if (on) { if (set.size >= MAX_KB_BINDINGS) { message.textContent = "最多绑定 " + MAX_KB_BINDINGS + " 个知识库。"; render(); return; } set.add(ref); } else set.delete(ref);
    message.textContent = ""; emit(order(set, [...selected, ref]));
  }
  function addManual() {
    if (!allowManual || busy || stale) return;
    const value = manual.value.trim();
    if (!value) return;
    if (!BARE_KB_ID.test(value)) { message.textContent = "知识库标识只能包含字母、数字、下划线和连字符，且以字母或数字开头。"; return; }
    if (selected.includes(value)) { message.textContent = "该知识库已绑定。"; return; }
    if (selected.length >= MAX_KB_BINDINGS) { message.textContent = "最多绑定 " + MAX_KB_BINDINGS + " 个知识库。"; return; }
    manual.value = ""; message.textContent = ""; emit([...selected, value]);
  }
  function row(ref: string, name: string, extra: ReadonlyArray<[string, string]>, historical = false) {
    const label = el("label", "kb-chip"), box = el("input"); box.type = "checkbox"; box.name = "kb-ref"; box.value = ref;
    box.checked = selected.includes(ref); box.disabled = busy || (!box.checked && (historical || selected.length >= MAX_KB_BINDINGS));
    box.addEventListener("change", () => toggle(ref, box.checked));
    label.append(box, el("span", "", name));
    label.title = [name, ...extra.map(([, text]) => text)].join(" · ");
    return label;
  }
  function render() {
    list.replaceChildren();
    for (const [source, title] of GROUPS) {
      const rows = catalog.filter(kb => kb.source === source);
      if (!rows.length) continue;
      const group = el("div", "kb-group"); group.setAttribute("data-source", source); group.append(el("h4", "", title));
      for (const kb of rows) {
        const extra: Array<[string, string]> = [["tag muted", kb.docs + " 篇"]];
        if (source === "provisioned") extra.push(["tag scope", "平台共享 · " + kb.label]);
        else if (source === "user") extra.push(["tag scope", "我的来源 · " + kb.label]);
        else if (source === "shared") extra.push(["tag scope", "他人共享 · " + kb.label]);
        if (!kb.queryable) extra.push(["tag warn", "不可检索"]);
        if (kb.stale) extra.push(["tag warn", "历史快照 · 当前可用性与授权未确认"]);
        group.append(row(kb.ref, kb.name, extra, kb.stale === true));
      }
      list.append(group);
    }
    const missing = selected.filter(ref => !known.has(ref));
    if (missing.length) {
      const group = el("div", "kb-group"); group.setAttribute("data-source", "unavailable"); group.append(el("h4", "", "未列出"));
      for (const [index, ref] of missing.entries()) group.append(row(ref, "已绑定知识库 " + (index + 1), [["tag warn", stale ? "历史绑定 · 当前可用性与授权未确认" : "不可用（来源已撤销或未列出）"]]));
      list.append(group);
    }
    if (!list.children.length) list.append(note(stale ? "当前目录未确认；不会提供新的知识库绑定。" : allowManual ? "没有可绑定的知识库。可在下方手动添加本账号知识库标识。" : "当前目录没有可绑定的知识库。"));
    count.textContent = "已选 " + selected.length + " / " + MAX_KB_BINDINGS;
    manual.disabled = busy || stale; add.disabled = busy || stale;
  }
  manual.addEventListener("keydown", event => { if ((event as KeyboardEvent).key === "Enter") { event.preventDefault(); addManual(); } });
  const adder = el("details"); adder.append(el("summary", "", "高级：手动添加"), manual, add);
  node.append(list, count, ...(allowManual ? [adder] : []), message, note("点击选择或取消，保存配置后生效。"));
  render();
  return {
    node, selected: () => [...selected],
    setSelected(refs) { selected = [...refs]; message.textContent = ""; render(); },
    setCatalog(rows) { catalog = [...rows]; known = new Set(catalog.map(kb => kb.ref)); render(); },
    setStale(next) { stale = next; render(); },
    setBusy(next) { if (busy === next) return; busy = next; render(); },
  };
}

/** Resolve labels without displaying opaque refs or letting a late read reach another view. */
export function renderKbNames(node: HTMLElement, refs: readonly string[], request: (path: string) => Promise<unknown>, current: () => boolean): void {
  node.textContent = refs.length ? "正在读取知识库名称…" : "未关联";
  if (!refs.length) return;
  void request("/knowledge/visible").then(value => {
    if (!current() || !node.isConnected) return;
    const rows = parseVisibleKbs(value);
    if (!rows) throw new Error("invalid catalog");
    const names = new Map(rows.map(row => [row.ref, row.name]));
    node.textContent = refs.map((ref, index) => names.get(ref) ?? "未列出知识库 " + (index + 1)).join("、");
  }).catch(() => {
    if (current() && node.isConnected) node.textContent = "已绑定 " + refs.length + " 个知识库（名称暂不可用）";
  });
}
