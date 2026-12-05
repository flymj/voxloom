import { button, el } from "./dom.ts";
import { emptyState } from "./feedback.ts";

/** dataTable({columns,rows,rowId,onSelect?,onOpen?,rowMenu?,empty,filterBar?}):
 *  one-row-per-item table (spec §3). Column 0 is the primary cell, the rest are
 *  attributes (status badge + at most 3 more, so <=5 columns). Header is sticky
 *  inside the `.vl-scroll` container, the page itself does not scroll. Rows are
 *  never given inline button rows: actions go through `rowMenu(row)` which
 *  renders a trailing 「…」 menu cell. The one exception is a page's own action
 *  column (the operator's Agent list), whose cell stops row-selection clicks.
 *  Keyboard (container focused): ArrowUp/Down
 *  moves the selection (calls onSelect), Enter calls onOpen ?? onSelect. An empty
 *  `rows` shows the `empty` EmptyState instead of a bare header.
 *  Returns {el, setRows, select, selectedId, setCounts}. */
export interface MenuItem { label: string; onClick: () => void; danger?: boolean; disabled?: boolean }
export interface Column<R> { key: string; label: string; width?: string; render?: (row: R) => Node | string }
export interface FilterBar {
  search?: { placeholder: string; onChange: (value: string) => void };
  filters?: Array<{ key: string; label: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void }>;
  counts?: string;
}
export interface DataTableOptions<R> {
  columns: Column<R>[]; rows: R[]; rowId: (row: R) => string;
  onSelect?: (id: string, row: R) => void; onOpen?: (id: string, row: R) => void;
  rowMenu?: (row: R) => MenuItem[];
  empty: ReturnType<typeof emptyState> | HTMLElement; filterBar?: FilterBar;
}
export function dataTable<R>(options: DataTableOptions<R>) {
  if (options.columns.length > 6) throw new Error("dataTable: one primary column plus at most 5 attribute/status/action columns");
  let rows = options.rows;
  let selected: string | null = null;
  const root = el("div", "vl-table");
  let counts: HTMLElement | null = null;
  if (options.filterBar) {
    const bar = el("div", "vl-filterbar");
    const f = options.filterBar;
    if (f.search) {
      const input = el("input", "vl-search"); input.type = "search"; input.placeholder = f.search.placeholder;
      input.setAttribute("aria-label", f.search.placeholder);
      input.addEventListener("input", () => f.search!.onChange(input.value));
      bar.append(input);
    }
    for (const filter of f.filters ?? []) {
      const label = el("label", "vl-filter"); label.append(el("span", "", filter.label));
      const select = el("select"); select.setAttribute("aria-label", filter.label); select.dataset.filter = filter.key;
      for (const option of filter.options) { const o = el("option", "", option.label); o.value = option.value; select.append(o); }
      select.addEventListener("change", () => filter.onChange(select.value));
      label.append(select); bar.append(label);
    }
    counts = el("span", "vl-counts", f.counts ?? ""); bar.append(counts);
    root.append(bar);
  }
  const scroll = el("div", "vl-scroll vl-table-scroll");
  scroll.tabIndex = 0;
  const table = el("table", "vl-grid");
  const head = el("thead", "vl-thead-sticky");
  const headRow = el("tr");
  for (const column of options.columns) { const th = el("th", "", column.label); th.scope = "col"; if (column.width) th.style.width = column.width; headRow.append(th); }
  if (options.rowMenu) { const th = el("th", "vl-menu-cell"); th.setAttribute("aria-label", "操作"); headRow.append(th); }
  head.append(headRow);
  const bodyNode = el("tbody");
  table.append(head, bodyNode);
  const emptyHost = el("div", "vl-table-empty");
  emptyHost.append(options.empty);
  scroll.append(table, emptyHost);
  root.append(scroll);

  let openMenu: HTMLElement | null = null;
  function closeMenu() { openMenu?.remove(); openMenu = null; }
  function menuCell(row: R): HTMLElement {
    const cell = el("td", "vl-menu-cell");
    const items = options.rowMenu!(row);
    if (!items.length) return cell;
    const trigger = button("…", () => {
      const was = openMenu && openMenu.parentNode === cell;
      closeMenu();
      if (was) return;
      const menu = el("div", "vl-menu"); menu.setAttribute("role", "menu");
      for (const item of items) {
        const entry = button(item.label, () => { closeMenu(); item.onClick(); }, "vl-menu-item" + (item.danger ? " danger" : ""));
        entry.setAttribute("role", "menuitem"); entry.disabled = !!item.disabled; menu.append(entry);
      }
      cell.append(menu); openMenu = menu;
    }, "vl-icon-button vl-row-menu");
    trigger.setAttribute("aria-label", "更多操作"); trigger.setAttribute("aria-haspopup", "menu");
    trigger.addEventListener("click", event => event.stopPropagation());
    cell.addEventListener("click", event => event.stopPropagation());
    cell.append(trigger);
    return cell;
  }
  function paint() {
    closeMenu();
    bodyNode.replaceChildren();
    for (const row of rows) {
      const id = options.rowId(row);
      const tr = el("tr", "vl-row" + (id === selected ? " selected" : ""));
      tr.dataset.rowId = id; tr.setAttribute("aria-selected", String(id === selected));
      options.columns.forEach((column, index) => {
        const td = el("td", index === 0 ? "vl-primary" : "vl-attr");
        const value = column.render ? column.render(row) : String((row as Record<string, unknown>)[column.key] ?? "");
        if (typeof value === "string") td.textContent = value; else td.append(value);
        tr.append(td);
      });
      if (options.rowMenu) tr.append(menuCell(row));
      tr.addEventListener("click", () => choose(id));
      bodyNode.append(tr);
    }
    table.hidden = rows.length === 0; emptyHost.hidden = rows.length !== 0;
  }
  function mark() {
    for (const tr of bodyNode.querySelectorAll("tr")) {
      const on = tr.dataset.rowId === selected;
      tr.className = "vl-row" + (on ? " selected" : ""); tr.setAttribute("aria-selected", String(on));
    }
  }
  function choose(id: string) {
    selected = id; mark();
    const row = rows.find(item => options.rowId(item) === id);
    if (row !== undefined) options.onSelect?.(id, row);
  }
  scroll.addEventListener("keydown", (event: KeyboardEvent) => {
    if (!rows.length) return;
    const ids = rows.map(options.rowId);
    const at = selected === null ? -1 : ids.indexOf(selected);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? Math.min(ids.length - 1, at + 1) : Math.max(0, at === -1 ? 0 : at - 1);
      choose(ids[next]!);
      (bodyNode.querySelectorAll("tr")[next] as HTMLElement | undefined)?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" && selected !== null) {
      event.preventDefault();
      const row = rows.find(item => options.rowId(item) === selected);
      if (row !== undefined) (options.onOpen ?? options.onSelect)?.(selected, row);
    } else if (event.key === "Escape") closeMenu();
  });
  paint();
  return {
    el: root,
    setRows(next: R[]) { rows = next; if (selected !== null && !next.some(row => options.rowId(row) === selected)) selected = null; paint(); },
    select(id: string | null) { selected = id; mark(); },
    selectedId: () => selected,
    setCounts(text: string) { if (counts) counts.textContent = text; },
  };
}
