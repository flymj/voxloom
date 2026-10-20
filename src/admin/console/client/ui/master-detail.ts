import { drawer, type Drawer } from "./drawer.ts";
import { el } from "./dom.ts";

/** masterDetail({list,detail,minListWidth=380,mode="auto",drawerTitle,breakpoint=960}):
 *  two panes filling the remaining viewport height (put it in a `.vl-page`
 *  flex column); the list pane scrolls inside (give `list` a `.vl-scroll`
 *  child, e.g. dataTable().el). `data-selected` on the root is "1" when a row
 *  is selected, "0" otherwise. Below `breakpoint` px (mode "auto" reads
 *  window.innerWidth; "drawer"/"split" force it) the detail is moved into a
 *  right-side drawer opened by select(id) and moved back when closed.
 *  API: select(id|null), selected(), onSelect(cb) -> unsubscribe, relayout(),
 *  dispose(). Closing the drawer deselects (callbacks get null). */
export function masterDetail(options: {
  list: HTMLElement; detail: HTMLElement; minListWidth?: number;
  mode?: "auto" | "split" | "drawer"; breakpoint?: number; drawerTitle?: string; drawerWidth?: number; confirmClose?: (() => boolean | Promise<boolean>) | undefined;
}) {
  const root = el("div", "vl-md vl-fill");
  const listPane = el("div", "vl-md-list"); listPane.append(options.list);
  const detailPane = el("div", "vl-md-detail vl-scroll"); detailPane.append(options.detail);
  root.append(listPane, detailPane);
  root.style.gridTemplateColumns = `minmax(${options.minListWidth ?? 380}px, 2fr) minmax(0, 3fr)`;
  const listeners = new Set<(id: string | null) => void>();
  let selected: string | null = null;
  let panel: Drawer | null = null;
  const narrow = () => (options.mode ?? "auto") === "drawer" || ((options.mode ?? "auto") === "auto" && typeof window.innerWidth === "number" && window.innerWidth < (options.breakpoint ?? 960));
  function sync() {
    root.dataset.selected = selected === null ? "0" : "1";
    const mode = narrow() ? "drawer" : "split";
    root.dataset.mode = mode;
    if (mode === "drawer" && selected !== null && !panel) {
      const opened: Drawer = drawer({ title: options.drawerTitle ?? "详情", width: options.drawerWidth, ...(options.confirmClose ? { confirmClose: options.confirmClose } : {}), onClose: () => {
        if (panel === opened) { panel = null; detailPane.append(options.detail); if (selected !== null) { selected = null; sync(); emit(); } }
      } });
      panel = opened; opened.body.append(options.detail);
    } else if ((mode === "split" || selected === null) && panel) {
      const closing = panel; panel = null; detailPane.append(options.detail); closing.close();
    }
  }
  function emit() { for (const cb of [...listeners]) cb(selected); }
  const onResize = () => sync();
  window.addEventListener?.("resize", onResize);
  sync();
  return {
    el: root, list: listPane, detail: detailPane,
    select(id: string | null) { if (id === selected) return; selected = id; sync(); emit(); },
    selected: () => selected,
    onSelect(cb: (id: string | null) => void) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    relayout: sync,
    dispose() { window.removeEventListener?.("resize", onResize); listeners.clear(); panel?.close(); },
  };
}
