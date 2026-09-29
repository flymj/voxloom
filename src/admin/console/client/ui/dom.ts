export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function button(text: string, action: () => void, className = "button"): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
export function note(text: string, className = "hint"): HTMLParagraphElement { return el("p", className, text); }
/** Wide tables keep their 620px floor on narrow viewports; the wrapper scrolls
 * horizontally instead of letting the table push the whole document sideways. */
export function tableScroll<T extends HTMLElement>(table: T): HTMLDivElement {
  const wrap = el("div", "table-scroll");
  wrap.append(table);
  return wrap;
}
export function status(): HTMLParagraphElement {
  const node = el("p", "message");
  node.setAttribute("role", "status"); node.setAttribute("aria-live", "polite");
  return node;
}
export function field(label: string, control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, hint = ""): HTMLDivElement {
  const row = el("div", "field");
  const caption = el("label", "field-label", label); caption.setAttribute("for", control.id);
  row.append(caption, control);
  if (hint) { const help = note(hint); help.id = control.id + "-hint"; control.setAttribute("aria-describedby", help.id); row.append(help); }
  return row;
}
export function input(id: string, value: string, type = "text"): HTMLInputElement {
  const node = el("input"); node.id = id; node.name = id; node.type = type; node.value = value; return node;
}
export function select(id: string, choices: ReadonlyArray<readonly [string, string]>, value: string): HTMLSelectElement {
  const node = el("select"); node.id = id; node.name = id;
  for (const [key, label] of choices) { const option = el("option", "", label); option.value = key; node.append(option); }
  node.value = value; return node;
}
export function check(id: string, label: string, checked: boolean, change: (value: boolean) => void): HTMLLabelElement {
  const row = el("label", "check-row"); const control = input(id, "", "checkbox"); control.checked = checked;
  control.addEventListener("change", () => change(control.checked)); row.append(control, el("span", "", label)); return row;
}
