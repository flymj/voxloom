import type { FeatureContext } from "../features/types.ts";
import { ApiError } from "../core/errors.ts";
import { button, el, field, input, note, select, status } from "./dom.ts";

import type { FormValues, FormField, FormSection } from "./form-types.ts";
export type { FormValues, FormField, FormSection } from "./form-types.ts";
export interface FeatureFormDefinition {
  id: string; title: string; fields: FormField[]; initial?: FormValues; saveLabel?: string;
  sections?: Record<string, FormSection>;
  leaveBehavior?: "save_or_discard" | "discard_only";
  validate?(values: FormValues): string | null;
  submit(values: FormValues, context: FeatureContext): Promise<unknown>;
  onSaved?(): void | Promise<void>;
}
export function createFeatureForm(context: FeatureContext, definition: FeatureFormDefinition) {
  const node = el("form", "panel form-panel"); node.id = definition.id;
  const fields = el("fieldset", "config-section"), message = status();
  fields.append(el("h2", "", definition.title));
  const controls = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
  let disposed = false, busy = false, revision = 0;
  const values = (): FormValues => Object.fromEntries(definition.fields.map(spec => {
    const control = controls.get(spec.key)!;
    return [spec.key, spec.kind === "checkbox" ? (control as HTMLInputElement).checked : control.value];
  }));
  /* A section renders its options as one dense block: a single explanation, one
     line per option, a filter and a live count. Stacking one labelled field per
     option would turn a 20-entry catalog into 60 lines of chrome. */
  interface Section { grid: HTMLElement; count: HTMLElement; empty: HTMLElement; filter: HTMLInputElement | null; keys: string[]; cells: Map<string, HTMLElement> }
  const sections = new Map<string, Section>();
  const visibleKeys = (section: Section) => section.keys.filter(key => !section.cells.get(key)!.hidden);
  function applyFilter(name: string) {
    const section = sections.get(name);
    if (!section || !section.filter) return;
    const query = section.filter.value.trim().toLowerCase();
    let shown = 0;
    for (const key of section.keys) {
      const cell = section.cells.get(key)!;
      const match = !query || (cell.textContent ?? "").toLowerCase().includes(query);
      cell.hidden = !match;
      if (match) shown++;
    }
    section.empty.hidden = shown !== 0;
  }
  function syncSections() {
    for (const [name, section] of sections) {
      const chosen = section.keys.filter(key => (controls.get(key) as HTMLInputElement).checked).length;
      section.count.textContent = `已选 ${chosen} / ${section.keys.length}`;
      applyFilter(name);
    }
  }
  // Select-all follows the filter so a matching family can be picked in one
  // click; clearing is total, so a filtered view can never hide a selection.
  function setAll(name: string, value: boolean) {
    const section = sections.get(name);
    if (!section || disposed || busy || !context.isCurrent()) return;
    for (const key of value ? visibleKeys(section) : section.keys) (controls.get(key) as HTMLInputElement).checked = value;
    revision++; message.textContent = ""; syncSections();
  }
  function openSection(name: string): Section | null {
    const spec = definition.sections?.[name];
    if (!spec) return null;
    const existing = sections.get(name);
    if (existing) return existing;
    const block = el("div", "form-section"); block.dataset.section = name;
    const head = el("div", "section-heading"); head.append(el("h3", "", spec.title));
    const tools = el("div", "section-tools");
    const count = el("span", "section-count"); count.setAttribute("role", "status"); count.setAttribute("aria-live", "polite");
    const filter = spec.filterable ? input(definition.id + "-" + name + "-filter", "", "search") : null;
    if (filter) { filter.placeholder = "筛选" + spec.title; filter.setAttribute("aria-label", "筛选" + spec.title); tools.append(filter); }
    tools.append(count, button("全选", () => setAll(name, true), "button small"), button("清空", () => setAll(name, false), "button small"));
    head.append(tools); block.append(head);
    if (spec.hint) block.append(note(spec.hint));
    const empty = note("没有匹配项。", "hint section-empty"); empty.hidden = true;
    const grid = el("div", "check-grid");
    block.append(empty, grid); fields.append(block);
    const section: Section = { grid, count, empty, filter, keys: [], cells: new Map() };
    sections.set(name, section);
    if (filter) filter.addEventListener("input", () => { if (!disposed) applyFilter(name); });
    return section;
  }
  for (const spec of definition.fields) {
    const id = definition.id + "-" + spec.key;
    const initial = spec.kind === "password" ? "" : String(definition.initial?.[spec.key] ?? "");
    const control = spec.kind === "textarea" ? el("textarea") : spec.kind === "select" ? select(id, spec.options ?? [], initial) : input(id, initial, spec.kind === "checkbox" ? "checkbox" : spec.kind ?? "text");
    control.id = id; control.name = spec.key; control.value = initial; control.required = spec.required ?? false; control.disabled = spec.disabled ?? false;
    if (spec.kind === "checkbox") (control as HTMLInputElement).checked = definition.initial?.[spec.key] === true;
    if (spec.kind === "password") control.setAttribute("autocomplete", "new-password");
    if (spec.min !== undefined) control.setAttribute("min", spec.min);
    if (spec.max !== undefined) control.setAttribute("max", spec.max);
    if (spec.step !== undefined) control.setAttribute("step", spec.step);
    const changed = () => { if (disposed || busy || !context.isCurrent()) return; revision++; message.textContent = ""; if (spec.section) syncSections(); };
    control.addEventListener(spec.kind === "checkbox" || spec.kind === "select" ? "change" : "input", changed);
    controls.set(spec.key, control);
    const section = spec.section ? openSection(spec.section) : null;
    if (!section) { fields.append(field(spec.label, control, spec.hint ?? "")); continue; }
    // The label wraps its checkbox, so the whole dense line stays clickable.
    // Names and identifiers ellipsize at narrow widths; the title keeps the
    // full value one hover away.
    const cell = el("label", "check-cell");
    const name = el("span", "check-name", spec.label); name.title = spec.label;
    cell.append(control, name);
    if (spec.meta) { const meta = el("span", "check-meta", spec.meta); meta.title = spec.meta; cell.append(meta); }
    if (spec.tag) cell.append(el("span", "tag", spec.tag));
    section.keys.push(spec.key); section.cells.set(spec.key, cell); section.grid.append(cell);
  }
  syncSections();
  let clean = JSON.stringify(values());
  const current = () => !disposed && context.isCurrent();
  const isDirty = () => !disposed && JSON.stringify(values()) !== clean;
  function clearSecrets() { for (const spec of definition.fields) if (spec.kind === "password") controls.get(spec.key)!.value = ""; }
  const submit = button(definition.saveLabel ?? "保存", () => { void save(); }, "button primary");
  fields.append(submit, message); node.append(fields);
  node.addEventListener("submit", event => { event.preventDefault(); void save(); });
  // Native validation can block submit entirely; invalid only reaches the form in capture phase.
  node.addEventListener("invalid", clearSecrets, true);
  async function save(): Promise<boolean> {
    if (!current() || busy) return false;
    if (!node.reportValidity()) { clearSecrets(); return false; }
    const draft = values();
    const missing = definition.fields.find(spec => spec.required && typeof draft[spec.key] === "string" && !String(draft[spec.key]).trim());
    const error = missing ? "请填写" + missing.label + "。" : definition.validate?.(draft);
    if (error) { clearSecrets(); message.textContent = error; return false; }
    const captured = revision;
    busy = true; fields.disabled = true; message.textContent = "正在保存…";
    try {
      context.guard();
      await definition.submit(draft, context);
      if (!current() || captured !== revision) return false;
      context.guard(); clearSecrets(); clean = JSON.stringify(values());
      try { await definition.onSaved?.(); }
      catch {
        if (!context.isCurrent()) return false;
        if (!disposed) message.textContent = "已保存，但更新页面失败，请重新加载。";
        return true;
      }
      if (!context.isCurrent()) return false;
      if (!disposed) message.textContent = "已保存。";
      return true;
    } catch (error) {
      if (!current() || captured !== revision) return false;
      clearSecrets();
      message.textContent = error instanceof ApiError ? error.message : "保存未完成，请重新读取状态后重试。";
      return false;
    } finally { busy = false; if (current()) fields.disabled = false; }
  }
  // Pages mount the editor after their list, so on a long page a freshly
  // opened form lands entirely below the fold and reads as a dead button.
  // Reveal it once attached: the microtask runs after the caller appends the
  // node, and scrolling a detached node would be a silent no-op.
  queueMicrotask(() => {
    if (disposed || !node.isConnected) return;
    const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView?.({ block: "start", behavior: reduce ? "auto" : "smooth" });
  });
  return {
    // Pages that reseed section options programmatically (for example when the
    // chosen Agent changes) must call syncSections so counts stay truthful.
    node, isDirty, isBusy: () => busy, save, syncSections,
    async beforeLeave(): Promise<boolean> {
      if (!current()) return true;
      if (busy) return false;
      if (!isDirty()) return true;
      const captured = revision;
      const discardOnly = definition.leaveBehavior === "discard_only";
      const decision = await context.dialogs.ask("有未保存的更改", discardOnly ? "请选择继续编辑或放弃更改后离开。" : "请选择保留草稿、放弃更改或保存后离开。", discardOnly ? [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const : [["stay", "继续编辑"], ["discard", "放弃并离开"], ["save", "保存并离开"]] as const, "stay");
      if (!current() || captured !== revision) return false;
      if (decision === "discard") {
        const baseline = JSON.parse(clean) as FormValues;
        for (const spec of definition.fields) {
          const control = controls.get(spec.key)!;
          if (spec.kind === "checkbox") (control as HTMLInputElement).checked = baseline[spec.key] === true;
          else control.value = String(baseline[spec.key] ?? "");
        }
        clearSecrets(); revision++; syncSections(); return true;
      }
      return !discardOnly && decision === "save" ? save() : false;
    },
    dispose() { disposed = true; busy = false; revision++; clearSecrets(); for (const control of controls.values()) { control.value = ""; const box = control as HTMLInputElement; if (box.type === "checkbox") box.checked = false; } fields.disabled = false; message.textContent = ""; },
  };
}
