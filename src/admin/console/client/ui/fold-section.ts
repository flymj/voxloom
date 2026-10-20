import { el } from "./dom.ts";

/** foldSection({title,summary,open=false}): collapsible group for low-frequency,
 *  safe-default content only (spec §3). The closed header shows summary()
 *  (e.g. 「高级 · 已改 2 项」); call `refresh()` after the content changes.
 *  Core fields must not be folded. */
export function foldSection(options: { title: string; summary: () => string; open?: boolean }): { el: HTMLElement; body: HTMLElement; toggle(open?: boolean): void; refresh(): void; isOpen(): boolean } {
  const root = el("section", "vl-fold");
  const head = el("button", "vl-fold-head"); head.type = "button";
  const label = el("span", "vl-fold-title", options.title);
  const sum = el("span", "vl-fold-summary");
  head.append(el("span", "vl-fold-caret", "▸"), label, sum);
  const body = el("div", "vl-fold-body");
  let open = options.open ?? false;
  function refresh() {
    const text = options.summary();
    sum.textContent = open ? "" : text;
    label.textContent = !open && text ? `${options.title} · ` : options.title;
    head.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
    root.className = "vl-fold" + (open ? " open" : "");
  }
  function toggle(next?: boolean) { open = next ?? !open; refresh(); }
  head.addEventListener("click", () => toggle());
  root.append(head, body);
  refresh();
  return { el: root, body, toggle, refresh, isOpen: () => open };
}
