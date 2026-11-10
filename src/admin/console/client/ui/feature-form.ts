import type { FeatureContext } from "../features/types.ts";
import { ApiError } from "../core/errors.ts";
import { button, check, el, field, input, note, select, status } from "./dom.ts";

import { foldSection } from "./fold-section.ts";
import type { FormValues, FormField, FormSection, FormFold } from "./form-types.ts";
export type { FormValues, FormField, FormSection, FormFold } from "./form-types.ts";
export interface FeatureFormDefinition {
  id: string; title: string; fields: FormField[]; initial?: FormValues; saveLabel?: string;
  sections?: Record<string, FormSection>;
  /** Collapsed groups that `FormField.fold` refers to (rendered in place of their first field). */
  folds?: Record<string, FormFold>;
  /** Host-owned control (e.g. the KB picker) rendered above the submit button; it reports its own dirtiness and discard. */
  extra?: HTMLElement; extraDirty?(): boolean; onDiscard?(): void;
  leaveBehavior?: "save_or_discard" | "discard_only";
  /** Defaults to true; auto-mounted forms can preserve the page's viewport. */
  autoScroll?: boolean;
  /** Called when a save or validation error is shown, so a collapsed host section can open. */
  onError?(): void;
  validate?(values: FormValues): string | null;
  submit(values: FormValues, context: FeatureContext): Promise<unknown>;
  onSaved?(): void | Promise<void>;
}
export function createFeatureForm(context: FeatureContext, definition: FeatureFormDefinition) {
  const node = el("form", "panel form-panel"); node.id = definition.id;
  const fields = el("fieldset", "config-section"), message = status();
  fields.append(el("h2", "", definition.title));
  const controls = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
  const multiViews = new Map<string, () => void>();
  let disposed = false, busy = false, revision = 0;
  const values = (): FormValues => Object.fromEntries(definition.fields.map(spec => {
    const control = controls.get(spec.key)!;
    return [spec.key, spec.kind === "checkbox" ? (control as HTMLInputElement).checked : control.value];
  }));
  /* A section renders its options as one dense block: a single explanation, one
     line per option and a live count. Stacking one labelled field per option
     would turn a 20-entry catalog into 60 lines of chrome. Checkbox sections
     additionally get a filter and select-all/clear; tri-state selects such as
     repository grants only get the count, because "select all" has no honest
     meaning for a choice between three access modes. */
  interface Section { head: HTMLElement; grid: HTMLElement; count: HTMLElement | null; empty: HTMLElement; filter: HTMLInputElement | null; specs: FormField[]; cells: Map<string, HTMLElement>; countLabel: string }
  const sections = new Map<string, Section>();
  // Folds: a collapsed group created at the position of its first field; later fields and sections join its body.
  const foldViews = new Map<string, ReturnType<typeof foldSection>>();
  const foldFor = (name: string | undefined) => {
    if (!name || !definition.folds?.[name]) return null;
    let view = foldViews.get(name);
    if (!view) {
      const spec = definition.folds[name]!;
      view = foldSection({ title: spec.title, summary: () => controls.size < definition.fields.length ? "" : spec.summary?.(values()) ?? "" });
      view.el.dataset.fold = name; foldViews.set(name, view); fields.append(view.el);
    }
    return view;
  };
  const hostFor = (name: string | undefined): HTMLElement => foldFor(name)?.body ?? fields;
  const isSelected = (spec: FormField) => {
    const control = controls.get(spec.key)!;
    return spec.kind === "checkbox" ? (control as HTMLInputElement).checked : (spec.selectedValues ?? []).includes(control.value);
  };
  const visibleSpecs = (section: Section) => section.specs.filter(spec => spec.kind === "checkbox" && !section.cells.get(spec.key)!.hidden);
  function applyFilter(name: string) {
    const section = sections.get(name);
    if (!section || !section.filter) return;
    const query = section.filter.value.trim().toLowerCase();
    let shown = 0;
    for (const spec of section.specs) {
      const cell = section.cells.get(spec.key)!;
      const match = !query || (cell.textContent ?? "").toLowerCase().includes(query);
      cell.hidden = !match;
      if (match) shown++;
    }
    section.empty.hidden = shown !== 0;
  }
  function syncSections() {
    for (const [name, section] of sections) {
      if (section.count) section.count.textContent = `${section.countLabel} ${section.specs.filter(isSelected).length} / ${section.specs.length}`;
      applyFilter(name);
    }
    for (const view of foldViews.values()) view.refresh();
  }
  // Select-all follows the filter so a matching family can be picked in one
  // click; clearing is total, so a filtered view can never hide a selection.
  function setAll(name: string, value: boolean) {
    const section = sections.get(name);
    if (!section || disposed || busy || !context.isCurrent()) return;
    for (const spec of value ? visibleSpecs(section) : section.specs) (controls.get(spec.key) as HTMLInputElement).checked = value;
    revision++; message.textContent = ""; syncSections();
  }
  function openSection(name: string, foldName?: string): Section | null {
    const spec = definition.sections?.[name];
    if (!spec) return null;
    const existing = sections.get(name);
    if (existing) return existing;
    const block = el("div", "form-section"); block.setAttribute("data-section", name);
    const head = el("div", "section-heading"); head.append(el("h3", "", spec.title));
    block.append(head);
    if (spec.hint) block.append(note(spec.hint));
    const empty = note("没有匹配项。", "hint section-empty"); empty.hidden = true;
    const grid = el("div", spec.wide ? "check-grid wide" : "check-grid");
    block.append(empty, grid); hostFor(foldName).append(block);
    const section: Section = { head, grid, count: null, empty, filter: null, specs: [], cells: new Map(), countLabel: spec.countLabel ?? "已选" };
    sections.set(name, section);
    return section;
  }
  // The toolbar depends on what the section holds — yes/no boxes or tri-state
  // choices — so it is built once every field has been placed.
  function finishSections() {
    for (const [name, section] of sections) {
      const spec = definition.sections?.[name];
      const checks = section.specs.filter(item => item.kind === "checkbox");
      if (!checks.length && !section.specs.some(item => item.selectedValues?.length)) continue;
      const tools = el("div", "section-tools");
      if (checks.length && spec?.filterable) {
        const filter = input(definition.id + "-" + name + "-filter", "", "search");
        filter.placeholder = "筛选" + spec.title; filter.setAttribute("aria-label", "筛选" + spec.title);
        filter.addEventListener("input", () => { if (!disposed) applyFilter(name); });
        section.filter = filter; tools.append(filter);
      }
      const count = el("span", "section-count"); count.setAttribute("role", "status"); count.setAttribute("aria-live", "polite");
      section.count = count; tools.append(count);
      if (checks.length) tools.append(button("全选", () => setAll(name, true), "button small"), button("清空", () => setAll(name, false), "button small"));
      section.head.append(tools);
    }
    syncSections();
  }
  for (const spec of definition.fields) {
    const id = definition.id + "-" + spec.key;
    const initial = spec.kind === "password" ? "" : String(definition.initial?.[spec.key] ?? "");
    const control = spec.kind === "textarea" ? el("textarea") : spec.kind === "select" ? select(id, spec.options ?? [], initial) : input(id, initial, spec.kind === "multiselect" ? "hidden" : spec.kind === "checkbox" ? "checkbox" : spec.kind ?? "text");
    control.id = id; control.name = spec.key; control.value = initial; control.required = spec.required ?? false; control.disabled = spec.disabled ?? false;
    if (spec.kind === "checkbox") (control as HTMLInputElement).checked = definition.initial?.[spec.key] === true;
    if (spec.kind === "password") control.setAttribute("autocomplete", "new-password");
    if (spec.min !== undefined) control.setAttribute("min", spec.min);
    if (spec.max !== undefined) control.setAttribute("max", spec.max);
    if (spec.step !== undefined) control.setAttribute("step", spec.step);
    const changed = () => { if (disposed || busy || !context.isCurrent()) return; revision++; message.textContent = ""; if (spec.section) syncSections(); for (const view of foldViews.values()) view.refresh(); };
    control.addEventListener(spec.kind === "checkbox" || spec.kind === "select" ? "change" : "input", changed);
    controls.set(spec.key, control);
    const section = spec.section ? openSection(spec.section, spec.fold) : null;
    if (spec.kind === "multiselect") {
      const dropdown = el("details", "capability-select"), summary = el("summary"), menu = el("div", "capability-options");
      menu.setAttribute("role", "group"); menu.setAttribute("aria-label", spec.label);
      const options = spec.options ?? [], boxes = new Map<string, HTMLInputElement>();
      const selected = (): string[] => { try { return JSON.parse(control.value || "[]") as string[]; } catch { return []; } };
      const sync = () => {
        const values = selected();
        summary.textContent = values.length ? options.filter(([key]) => values.includes(key)).map(([, label]) => label).join("、") : "请选择能力";
        for (const [key, box] of boxes) box.checked = values.includes(key);
      };
      for (const [key, label] of options) {
        const item = check(id + "-" + key, label, selected().includes(key), () => {
          if (disposed || busy || !context.isCurrent()) return;
          control.value = JSON.stringify(options.filter(([value]) => boxes.get(value)!.checked).map(([value]) => value));
          sync(); changed();
        });
        const box = item.querySelector("input")!; box.disabled = spec.disabled ?? false;
        boxes.set(key, box); menu.append(item);
      }
      dropdown.append(summary, control, menu); sync(); multiViews.set(spec.key, sync);
      const row = el("div", "field"), caption = el("span", "field-label", spec.label);
      caption.id = id + "-label"; summary.setAttribute("aria-labelledby", caption.id);
      row.append(caption, dropdown); if (spec.hint) row.append(note(spec.hint)); hostFor(spec.fold).append(row); continue;
    }
    if (!section) { hostFor(spec.fold).append(field(spec.label, control, spec.hint ?? "")); continue; }
    // Checkbox cells are labels so the whole dense line stays clickable; other
    // controls keep an explicit label on the same line. Names and identifiers
    // ellipsize at narrow widths; the title keeps the full value one hover away.
    const checkbox = spec.kind === "checkbox";
    const cell = el(checkbox ? "label" : "div", "check-cell");
    const name = el(checkbox ? "span" : "label", "check-name", spec.label); name.title = spec.label;
    if (!checkbox) name.setAttribute("for", control.id);
    if (checkbox) cell.append(control, name); else cell.append(name, control);
    if (spec.meta) { const meta = el("span", "check-meta", spec.meta); meta.title = spec.meta; cell.append(meta); }
    if (spec.tag) cell.append(el("span", "tag", spec.tag));
    section.specs.push(spec); section.cells.set(spec.key, cell); section.grid.append(cell);
  }
  finishSections();
  let clean = JSON.stringify(values());
  const current = () => !disposed && context.isCurrent();
  const isDirty = () => !disposed && (JSON.stringify(values()) !== clean || definition.extraDirty?.() === true);
  function clearSecrets() { for (const spec of definition.fields) if (spec.kind === "password") controls.get(spec.key)!.value = ""; }
  const submit = button(definition.saveLabel ?? "保存", () => { void save(); }, "button primary");
  if (definition.extra) fields.append(definition.extra);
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
    if (error) { clearSecrets(); message.textContent = error; for (const view of foldViews.values()) view.toggle(true); definition.onError?.(); return false; }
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
      for (const view of foldViews.values()) view.toggle(true);
      definition.onError?.();
      return false;
    } finally { busy = false; if (current()) fields.disabled = false; }
  }
  // Pages mount the editor after their list, so on a long page a freshly
  // opened form lands entirely below the fold and reads as a dead button.
  // Reveal it once attached: the microtask runs after the caller appends the
  // node, and scrolling a detached node would be a silent no-op.
  queueMicrotask(() => {
    if (definition.autoScroll === false || disposed || !node.isConnected) return;
    const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView?.({ block: "start", behavior: reduce ? "auto" : "smooth" });
  });
  return {
    // Pages that reseed section options programmatically (for example when the
    // chosen Agent changes) must call syncSections so counts stay truthful.
    node, isDirty, isBusy: () => busy, save, syncSections,
    setFeedback(text: string) { if (current()) message.textContent = text; },
    acceptSavedDraft(draft: FormValues) { if (current()) clean = JSON.stringify(draft); },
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
        for (const sync of multiViews.values()) sync();
        definition.onDiscard?.(); clearSecrets(); revision++; syncSections(); return true;
      }
      return !discardOnly && decision === "save" ? save() : false;
    },
    dispose() { disposed = true; busy = false; revision++; clearSecrets(); for (const control of controls.values()) { control.value = ""; const box = control as HTMLInputElement; if (box.type === "checkbox") box.checked = false; } for (const sync of multiViews.values()) sync(); fields.disabled = false; message.textContent = ""; },
  };
}
