import type { FeatureContext } from "../features/types.ts";
import { ApiError } from "../core/errors.ts";
import { button, el, field, input, select, status } from "./dom.ts";

import type { FormValues, FormField } from "./form-types.ts";
export type { FormValues, FormField } from "./form-types.ts";
export interface FeatureFormDefinition {
  id: string; title: string; fields: FormField[]; initial?: FormValues; saveLabel?: string;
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
    const changed = () => { if (disposed || busy || !context.isCurrent()) return; revision++; message.textContent = ""; };
    control.addEventListener(spec.kind === "checkbox" || spec.kind === "select" ? "change" : "input", changed);
    controls.set(spec.key, control); fields.append(field(spec.label, control, spec.hint ?? ""));
  }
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
    node, isDirty, isBusy: () => busy, save,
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
        clearSecrets(); revision++; return true;
      }
      return !discardOnly && decision === "save" ? save() : false;
    },
    dispose() { disposed = true; busy = false; revision++; clearSecrets(); for (const control of controls.values()) { control.value = ""; const box = control as HTMLInputElement; if (box.type === "checkbox") box.checked = false; } fields.disabled = false; message.textContent = ""; },
  };
}
