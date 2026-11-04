import { button, el, input, note } from "./dom.ts";

/** One row of GET /knowledge/visible. `ref` is exactly what an Agent binds. */
export interface VisibleKb {
  ref: string; source: "self" | "provisioned" | "user" | "shared"; sourceId: string; label: string;
  kbId: string; name: string; queryable: boolean; docs: number;
}
export const MAX_KB_BINDINGS = 16;
export const BARE_KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const GROUPS: ReadonlyArray<readonly [VisibleKb["source"], string]> = [["self", "本账号"], ["provisioned", "平台共享"], ["user", "我的来源"], ["shared", "他人共享"]];

/** Returns null when the payload is not a usable listing (callers fall back). */
export function parseVisibleKbs(value: unknown): VisibleKb[] | null {
  const raw = (value as { kbs?: unknown } | null)?.kbs;
  if (!Array.isArray(raw)) return null;
  const rows: VisibleKb[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown> | null;
    if (!r || typeof r.ref !== "string" || !r.ref) return null;
    if (r.source !== "self" && r.source !== "provisioned" && r.source !== "user" && r.source !== "shared") return null;
    rows.push({
      ref: r.ref, source: r.source, sourceId: String(r.sourceId ?? ""), label: String(r.label ?? ""), kbId: String(r.kbId ?? r.ref),
      name: typeof r.name === "string" && r.name ? r.name : String(r.kbId ?? r.ref), queryable: r.queryable !== false,
      docs: typeof r.docs === "number" && Number.isFinite(r.docs) ? r.docs : 0,
    });
  }
  return rows;
}

export interface KbPicker {
  node: HTMLElement;
  selected(): string[];
  setSelected(refs: readonly string[]): void;
  setBusy(busy: boolean): void;
}

/** Checkbox list of visible KBs. Output order is stable: listing order, then
 * refs the listing does not know (manual or revoked) in their prior order. */
export function createKbPicker(kbs: readonly VisibleKb[], initial: readonly string[], onChange: (refs: string[]) => void): KbPicker {
  const node = el("div", "kb-picker"); node.id = "field-knowloomKbs-picker";
  const known = new Set(kbs.map(kb => kb.ref));
  let selected = [...initial], busy = false;
  const list = el("div", "kb-picker-list"), count = note("", "hint"), message = note("", "hint warning");
  const manual = input("kb-picker-manual", ""); manual.placeholder = "手动添加本账号知识库标识";
  const add = button("手动添加", addManual, "button small");
  function order(set: Set<string>, prior: readonly string[]): string[] {
    return [...kbs.filter(kb => set.has(kb.ref)).map(kb => kb.ref), ...prior.filter(ref => !known.has(ref) && set.has(ref))];
  }
  function emit(next: string[]) { selected = next; render(); onChange([...next]); }
  function toggle(ref: string, on: boolean) {
    if (busy) return;
    const set = new Set(selected);
    if (on) { if (set.size >= MAX_KB_BINDINGS) { message.textContent = "最多绑定 " + MAX_KB_BINDINGS + " 个知识库。"; render(); return; } set.add(ref); } else set.delete(ref);
    message.textContent = ""; emit(order(set, [...selected, ref]));
  }
  function addManual() {
    if (busy) return;
    const value = manual.value.trim();
    if (!value) return;
    if (!BARE_KB_ID.test(value)) { message.textContent = "知识库标识只能包含字母、数字、下划线和连字符，且以字母或数字开头。"; return; }
    if (selected.includes(value)) { message.textContent = "该知识库已绑定。"; return; }
    if (selected.length >= MAX_KB_BINDINGS) { message.textContent = "最多绑定 " + MAX_KB_BINDINGS + " 个知识库。"; return; }
    manual.value = ""; message.textContent = ""; emit([...selected, value]);
  }
  function row(ref: string, name: string, extra: ReadonlyArray<[string, string]>) {
    const label = el("label", "kb-chip"), box = el("input"); box.type = "checkbox"; box.name = "kb-ref"; box.value = ref;
    box.checked = selected.includes(ref); box.disabled = busy || (!box.checked && selected.length >= MAX_KB_BINDINGS);
    box.addEventListener("change", () => toggle(ref, box.checked));
    label.append(box, el("span", "", name));
    label.title = [name, ...extra.map(([, text]) => text)].join(" · ");
    return label;
  }
  function render() {
    list.replaceChildren();
    for (const [source, title] of GROUPS) {
      const rows = kbs.filter(kb => kb.source === source);
      if (!rows.length) continue;
      const group = el("div", "kb-group"); group.setAttribute("data-source", source); group.append(el("h4", "", title));
      for (const kb of rows) {
        const extra: Array<[string, string]> = [["tag muted", kb.docs + " 篇"]];
        if (source !== "self") extra.push(["tag scope", "共享 · " + kb.label]);
        if (!kb.queryable) extra.push(["tag warn", "不可检索"]);
        group.append(row(kb.ref, kb.name, extra));
      }
      list.append(group);
    }
    const missing = selected.filter(ref => !known.has(ref));
    if (missing.length) {
      const group = el("div", "kb-group"); group.setAttribute("data-source", "unavailable"); group.append(el("h4", "", "未列出"));
      for (const [index, ref] of missing.entries()) group.append(row(ref, "已绑定知识库 " + (index + 1), [["tag warn", "不可用（来源已撤销或未列出）"]]));
      list.append(group);
    }
    if (!list.children.length) list.append(note("没有可绑定的知识库。可在下方手动添加本账号知识库标识。"));
    count.textContent = "已选 " + selected.length + " / " + MAX_KB_BINDINGS;
    manual.disabled = busy; add.disabled = busy;
  }
  manual.addEventListener("keydown", event => { if ((event as KeyboardEvent).key === "Enter") { event.preventDefault(); addManual(); } });
  const adder = el("details"); adder.append(el("summary", "", "高级：手动添加"), manual, add);
  node.append(list, count, adder, message, note("点击选择或取消，保存配置后生效。"));
  render();
  return {
    node, selected: () => [...selected],
    setSelected(refs) { selected = [...refs]; message.textContent = ""; render(); },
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
