import { button, el, icon } from "./dom.ts";

/**
 * "One-line summary + click for detail" building blocks. The row is the compact `.account-row`
 * grid already used for working accounts; the panel is a modal dialog that exists only while open
 * and lives inside the row's own section, so disposing the section scrubs it too.
 */
export interface SummaryRowContent {
  icon: string;
  title: string;
  hint: string;
  state: string;
  stateMuted?: boolean;
  details?: ReadonlyArray<{ text: string; warn?: boolean }>;
  actions: HTMLElement[];
}
export function summaryRow(content: SummaryRowContent): HTMLElement {
  const row = el("div", "account-row summary-row"), mark = el("span", "account-icon"), copy = el("div", "account-copy");
  const state = el("div", "account-state"), actions = el("div", "account-action");
  mark.append(icon(content.icon));
  copy.append(el("h3", "", content.title), el("p", "hint", content.hint));
  state.append(el("strong", content.stateMuted ? "muted" : "", content.state));
  for (const detail of content.details ?? []) state.append(el("small", detail.warn ? "account-warn" : "", detail.text));
  actions.append(...content.actions);
  row.append(mark, copy, state, actions);
  return row;
}

export interface SecondaryPanel {
  isOpen(): boolean;
  /** Opens (or keeps open) the panel inside `host`. */
  open(host: HTMLElement): void;
  /** Replaces the panel's body and footer; a no-op while closed. */
  fill(body: HTMLElement[], footer: HTMLElement[]): void;
  close(): void;
}
export function createSecondaryPanel(options: { title: string; className?: string; onClose?: () => void; beforeClose?: () => Promise<boolean> }): SecondaryPanel {
  let dialog: HTMLDialogElement | null = null, body: HTMLElement | null = null, footer: HTMLElement | null = null;
  let closing = false;
  async function requestClose() {
    if (closing || !dialog) return;
    const own = dialog; closing = true;
    try { if ((!options.beforeClose || await options.beforeClose()) && dialog === own) close(); } finally { closing = false; }
  }
  function close() {
    const current = dialog;
    if (!current) return;
    dialog = null; body = null; footer = null;
    try { options.onClose?.(); } finally {
      // Scrub before removal: a detached reference must not keep what the panel showed.
      current.textContent = "";
      if (current.open) current.close();
      current.remove();
    }
  }
  return {
    isOpen: () => dialog !== null,
    open(host) {
      if (dialog) return;
      const created = el("dialog", "panel-dialog" + (options.className ? " " + options.className : "")), head = el("div", "panel-dialog-head");
      const heading = el("h2", "", options.title); heading.id = "panel-dialog-title";
      created.setAttribute("aria-labelledby", heading.id);
      head.append(heading, button("关闭", () => { void requestClose(); }, "text-btn"));
      body = el("div", "panel-dialog-body"); footer = el("div", "dialog-actions");
      created.append(head, body, footer);
      created.addEventListener("cancel", event => { event.preventDefault(); void requestClose(); });
      created.addEventListener("close", () => { if (dialog === created) close(); });
      dialog = created; host.append(created); created.showModal();
    },
    fill(nodes, actions) {
      if (!body || !footer) return;
      body.replaceChildren(...nodes); footer.replaceChildren(...actions);
    },
    close,
  };
}
