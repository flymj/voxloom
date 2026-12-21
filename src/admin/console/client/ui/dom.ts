export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
/* Stroke-icon vocabulary shared by the shell and feature pages. Icons are
   built node-by-node through createElementNS: inline SVG keeps the console
   bundle asset-free, and no HTML string ever crosses an injection sink. */
type IconNode = readonly [tag: string, attrs: Record<string, string>];
const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS: Record<string, ReadonlyArray<IconNode>> = {
  agents: [["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1.5" }], ["rect", { x: "14", y: "3", width: "7", height: "7", rx: "1.5" }], ["rect", { x: "3", y: "14", width: "7", height: "7", rx: "1.5" }], ["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1.5" }]],
  runs: [["path", { d: "M4 6h16M4 12h11M4 18h7" }], ["path", { d: "m17 15 4 3-4 3z" }]],
  chart: [["path", { d: "M3 3v18h18M7 15l4-5 4 2 5-7" }]],
  pulse: [["path", { d: "M3 12h4l3-8 4 16 3-8h4" }]],
  chat: [["path", { d: "M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8l-4 4z" }]],
  link: [["path", { d: "m9 15 6-6M7 14l-2 2a3.5 3.5 0 0 0 5 5l4-4a3.5 3.5 0 0 0 0-5M17 10l2-2a3.5 3.5 0 0 0-5-5l-4 4a3.5 3.5 0 0 0 0 5" }]],
  library: [["path", { d: "M4 3h4v18H4zM11 3h4v18h-4zM17 4l3-1 4 17-3 1z" }]],
  book: [["path", { d: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5z" }], ["path", { d: "M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" }]],
  folder: [["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }]],
  settings: [["path", { d: "M4 7h16M4 17h16" }], ["circle", { cx: "9", cy: "7", r: "3", fill: "white" }], ["circle", { cx: "16", cy: "17", r: "3", fill: "white" }]],
  back: [["path", { d: "M20 12H4m6-6-6 6 6 6" }]],
  arrow: [["path", { d: "M4 12h16m-6-6 6 6-6 6" }]],
  shield: [["path", { d: "M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.500 7-10V6z" }], ["path", { d: "m9 12 2 2 4-4" }]],
  info: [["circle", { cx: "12", cy: "12", r: "9" }], ["path", { d: "M12 11v6m0-10v.3" }]],
  clock: [["circle", { cx: "12", cy: "12", r: "9" }], ["path", { d: "M12 6v6l4 2" }]],
  model: [["path", { d: "m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10" }]],
  tool: [["path", { d: "M14 5a5 5 0 0 0-6 6L3 16a3 3 0 0 0 4 4l5-5a5 5 0 0 0 6-6l-4 3-3-3z" }]],
  send: [["path", { d: "m3 10 18-7-7 18-3-8zM11 13 21 3" }]],
  megaphone: [["path", { d: "m3 11 15-6v14L3 13z" }], ["path", { d: "M8 13.5V17a2.5 2.5 0 0 0 5 0v-2" }]],
  user: [["circle", { cx: "12", cy: "8", r: "4" }], ["path", { d: "M4 21c0-4 3.6-6 8-6s8 2 8 6" }]],
  search: [["circle", { cx: "10.5", cy: "10.5", r: "6.5" }], ["path", { d: "m16 16 5 5" }]],
  check: [["path", { d: "m5 12 4 4L19 6" }]],
  board: [["path", { d: "M4 4h4v9H4zM10 4h4v14h-4zM16 4h4v6h-4z" }]],
  server: [["rect", { x: "3", y: "4", width: "18", height: "6", rx: "1.5" }], ["rect", { x: "3", y: "14", width: "18", height: "6", rx: "1.5" }], ["path", { d: "M7 7h.01M7 17h.01" }]],
};
export function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of ICON_PATHS[name] ?? ICON_PATHS["info"]!) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}
export function button(text: string, action: () => void, className = "button"): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
export function note(text: string, className = "hint"): HTMLParagraphElement { return el("p", className, text); }
/** v2 subsection label between content groups (11px/600 h3 in a flex bar). */
export function sectionHeading(text: string): HTMLDivElement {
  const row = el("div", "section-heading");
  row.append(el("h3", "", text));
  return row;
}
/** Keep a single set of controls. Simple tables can show the column label beside each
 * value on phones. Complex tables retain their horizontal scroll container. */
export function tableScroll<T extends HTMLElement>(table: T): HTMLDivElement {
  const wrap = el("div", "table-scroll");
  if (table.tagName === "TABLE" && table.className.split(/\s+/).includes("fluid")) {
    const [head, ...rows] = Array.from(table.querySelectorAll("tr"));
    const labels = Array.from(head?.querySelectorAll("th") ?? [], th => th.textContent?.trim());
    if (labels.length && labels.every(Boolean) && rows.every(row => row.children.length === labels.length)) {
      table.dataset.layout = "stack";
      head!.dataset.columns = "true";
      for (const row of rows) Array.from(row.children).forEach((cell, i) => cell.setAttribute("data-column", labels[i]!));
    }
  }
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
