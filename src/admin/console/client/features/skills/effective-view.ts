import { button, el, note } from "../../ui/dom.ts";
import { levelBadge } from "../../ui/index.ts";
import type { RetainedSkillSelection, SkillSelectionDraft } from "../extensions/picker-model.ts";
import type { SkillRef } from "../extensions/model.ts";
import { parseOverview, type Overview, type SkillRow } from "./model.ts";

/**
 * Read-only 「Skill · 本 Agent 运行可见 N 个」 view for the Agent editor (spec §4.3). It replaces the technical
 * source picker: what the Agent sees comes from the overview (Agent-level enabled, installed-but-not-enabled, the
 * automatic account library); the only edit is 「启用…」, which ticks installed Skills into the editor draft.
 */
export interface SkillEffectiveViewOptions {
  request(path: string): Promise<unknown>;
  guard(): void;
  isCurrent(): boolean;
  agentId: string;
  /** Draft selection (what a save would apply) and the saved one. */
  draft(): readonly SkillRef[];
  baseline(): readonly SkillRef[];
  onChange(skills: SkillRef[], selection: SkillSelectionDraft): void;
  manage(): void;
}
export interface SkillEffectiveView { node: HTMLElement; load(): Promise<void>; render(): void; setBusy(busy: boolean): void; dispose(): void }

export function createSkillEffectiveView(options: SkillEffectiveViewOptions): SkillEffectiveView {
  const node = el("div", "vs-effective");
  let overview: Overview | null = null, failed = false, loading = true, disposed = false, busy = false, listOpen = false, epoch = 0;
  const installed = (): SkillRow[] => overview?.rows.filter(row => row.kind === "agent" && row.agentId === options.agentId) ?? [];
  const library = (): SkillRow[] => overview?.rows.filter(row => row.kind === "library") ?? [];
  const has = (refs: readonly SkillRef[], name: string) => refs.some(ref => ref.name === name);

  function chip(name: string, level: SkillRow["level"] | null, suffix = ""): HTMLElement {
    const span = el("span", "vs-chip", name + suffix);
    if (level === "write" || level === "high") { span.append(" "); span.append(levelBadge(level)); }
    return span;
  }
  function line(label: string, items: HTMLElement[], empty: string): HTMLElement {
    const row = el("p", "vs-eff-line"); row.append(el("span", "vs-eff-label", label));
    if (!items.length) row.append(el("span", "muted", empty));
    items.forEach((item, index) => { if (index) row.append("、"); row.append(item); });
    return row;
  }
  function emit(refs: SkillRef[]) {
    const known = installed();
    const retained: RetainedSkillSelection[] = refs.map(ref => ({ kind: "retained", name: ref.name, digest: ref.digest, description: known.find(row => row.name === ref.name && row.digest === ref.digest)?.description ?? "" }));
    options.onChange(refs, { retained, sources: [] });
  }

  function render() {
    if (disposed) return;
    node.replaceChildren();
    const draft = options.draft(), base = options.baseline();
    if (loading) { node.append(note("正在读取 Skill…")); return; }
    if (failed || overview === null) {
      node.append(note("Skill 读取失败；已选的 Skill 仍保留在草稿中。", "hint warning"));
      node.append(line("已启用：", draft.map(ref => chip(ref.name, null)), "无"));
      const refresh = button("重新读取", () => { void load(); }, "button small"); node.append(refresh);
      return;
    }
    const mine = installed(), auto = library();
    const enabled = draft.map(ref => ({ ref, row: mine.find(row => row.name === ref.name && row.digest === ref.digest) ?? null }));
    const visible = enabled.length + auto.filter(row => !has(draft, row.name)).length;
    const head = el("p", "vs-eff-head");
    head.append(el("strong", "", `Skill · 本 Agent 运行可见 ${visible} 个`), " ", button("去管理", () => options.manage(), "button small"));
    node.append(head);
    node.append(line("Agent 专属（已启用）：", enabled.map(({ ref, row }) => chip(ref.name, row?.level ?? null)), "无"));

    const idle = mine.filter(row => !has(draft, row.name));
    if (mine.length) {
      const row = el("p", "vs-eff-line"); row.append(el("span", "vs-eff-label", "已安装未启用："));
      if (!idle.length) row.append(el("span", "muted", "无"));
      idle.forEach((skill, index) => { if (index) row.append("、"); row.append(chip(skill.name, skill.level)); });
      const candidates = mine.filter(skill => !has(base, skill.name));
      if (candidates.length) { const toggle = button(listOpen ? "收起" : "启用…", () => { listOpen = !listOpen; render(); }, "button small"); toggle.disabled = busy; row.append(" ", toggle); }
      node.append(row);
      if (listOpen && candidates.length) {
        const list = el("ul", "vs-enable-list");
        for (const skill of candidates) {
          const item = el("li"), label = el("label", "check-row"), box = el("input");
          box.type = "checkbox"; box.checked = has(draft, skill.name); box.disabled = busy; box.setAttribute("aria-label", "启用 " + skill.name);
          box.addEventListener("change", () => {
            if (busy) { box.checked = !box.checked; return; }
            const current = options.draft().filter(ref => ref.name !== skill.name);
            emit(box.checked ? [...current, { name: skill.name, digest: skill.digest }] : [...current]);
            render();
          });
          label.append(box, el("span", "", skill.name));
          if (skill.level !== "read") label.append(" ", levelBadge(skill.level));
          item.append(label);
          if (skill.description) item.append(el("div", "muted", skill.description));
          list.append(item);
        }
        node.append(list, note("勾选只修改草稿，点击顶部「保存配置」后下一次运行生效。"));
      }
    }
    const shadow = (row: SkillRow) => has(draft, row.name);
    node.append(line("账号库（自动）：", auto.map(row => chip(row.name, row.level, shadow(row) ? "*（被遮蔽）" : "")), "无"));
    if (overview.agentsUnavailable) node.append(note("暂时无法读取各 Agent 的详情，此处按已知信息显示。"));
  }

  async function load(): Promise<void> {
    if (disposed) return;
    const mine = ++epoch; loading = true; failed = false; render();
    try {
      options.guard();
      const value = await options.request("/skill-library/overview");
      if (disposed || mine !== epoch || !options.isCurrent()) return;
      overview = parseOverview(value);
    } catch {
      if (disposed || mine !== epoch || !options.isCurrent()) return;
      failed = true;
    }
    loading = false; render();
  }
  return {
    node, load, render,
    setBusy(value) { if (busy === value) return; busy = value; render(); },
    dispose() { disposed = true; epoch++; node.replaceChildren(); },
  };
}
