import { button, el } from "./dom.ts";

/** drawer({title,width=560,onClose}): right-side panel over a backdrop.
 *  Mounted on document.body; ESC, the backdrop and the x button close it.
 *  Returns {root, body, footer, close, setBusy}. setBusy(true) disables every
 *  footer button and marks aria-busy. `onClose` fires exactly once. The optional
 *  `confirmClose` can veto the x / backdrop / ESC closes (e.g. unsaved input). */
export interface Drawer {
  readonly root: HTMLElement; readonly body: HTMLElement; readonly footer: HTMLElement;
  close(): void; setBusy(busy: boolean): void;
}
export function drawer(options: { title: string; width?: number | undefined; onClose?: () => void; host?: HTMLElement; confirmClose?: () => boolean | Promise<boolean> }): Drawer {
  const root = el("div", "vl-drawer");
  const backdrop = el("div", "vl-drawer-backdrop");
  const panel = el("section", "vl-drawer-panel");
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-modal", "true"); panel.setAttribute("aria-label", options.title);
  panel.style.width = `${options.width ?? 560}px`;
  const head = el("header", "vl-drawer-head");
  const closeButton = button("×", () => { void requestClose(); }, "vl-icon-button"); closeButton.setAttribute("aria-label", "关闭");
  head.append(el("h2", "", options.title), closeButton);
  const body = el("div", "vl-drawer-body vl-scroll");
  const footer = el("footer", "vl-drawer-foot");
  panel.append(head, body, footer);
  root.append(backdrop, panel);
  let closed = false;
  const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") void requestClose(); };
  // User-initiated closes (x, backdrop, ESC) may be vetoed by `confirmClose`; the returned close() never is.
  let asking = false;
  async function requestClose() {
    if (closed || asking) return;
    if (options.confirmClose) {
      asking = true;
      try { if (!(await options.confirmClose())) return; } finally { asking = false; }
    }
    close();
  }
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener?.("keydown", onKey as EventListener);
    root.remove();
    options.onClose?.();
  }
  backdrop.addEventListener("click", () => { void requestClose(); });
  root.addEventListener("keydown", onKey as EventListener);
  document.addEventListener?.("keydown", onKey as EventListener);
  (options.host ?? document.body).append(root);
  return { root, body, footer, close, setBusy(busy) {
    if (busy) panel.setAttribute("aria-busy", "true"); else panel.removeAttribute("aria-busy");
    for (const node of footer.querySelectorAll("button")) node.disabled = busy;
  } };
}

/** stepper(steps): progress row inside a drawer, e.g. 填写 → 验证 → 确认 → 保存.
 *  `set(index)` marks earlier steps done and the index current (aria-current="step"). */
export function stepper(steps: string[]): { el: HTMLElement; set(index: number): void } {
  const root = el("ol", "vl-stepper");
  const items = steps.map((label, index) => { const item = el("li", "vl-step", label); item.dataset.index = String(index); root.append(item); return item; });
  function set(current: number) {
    items.forEach((item, index) => {
      item.className = "vl-step" + (index < current ? " done" : index === current ? " current" : "");
      if (index === current) item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
    });
  }
  set(0);
  return { el: root, set };
}

/** fieldError(input, message): inline error beside a field. Inserts (or
 *  updates) a `.vl-field-error` after the input and flags it aria-invalid;
 *  an empty message clears both. Returns the error node (or null). */
export function fieldError(input: HTMLElement, message: string): HTMLElement | null {
  const parent = input.parentNode as HTMLElement | null;
  const existing = ([...(parent?.querySelectorAll(".vl-field-error") ?? [])] as HTMLElement[]).find(node => node.dataset.for === (input.id || ""));
  if (!message) { existing?.remove(); input.removeAttribute("aria-invalid"); return null; }
  input.setAttribute("aria-invalid", "true");
  const node = existing ?? el("p", "vl-field-error");
  node.dataset.for = input.id || "";
  node.setAttribute("role", "alert");
  node.textContent = message;
  if (!existing) parent?.append(node);
  return node;
}

/** confirmCheckbox(label): labelled checkbox row for "I confirm…" gates.
 *  Returns {el, checked()}; callers disable the save button until checked(). */
export function confirmCheckbox(label: string, onChange?: (checked: boolean) => void): { el: HTMLElement; checked(): boolean } {
  const row = el("label", "vl-confirm");
  const box = el("input"); box.type = "checkbox";
  box.addEventListener("change", () => onChange?.(box.checked));
  row.append(box, el("span", "", label));
  return { el: row, checked: () => box.checked };
}
