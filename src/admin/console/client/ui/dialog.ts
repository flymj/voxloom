import { button, el, note } from "./dom.ts";

// Every question owns a fresh native dialog. An old queued close event can
// settle only its own promise, never the next account's question.
export function createDialogs(host: HTMLElement) {
  let cancel: (() => void) | null = null;
  return {
    reset() { cancel?.(); },
    ask<T extends string>(title: string, message: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
      cancel?.();
      return new Promise(resolve => {
        const dialog = el("dialog", "confirm-dialog");
        const heading = el("h2", "", title); heading.id = "dialog-title";
        dialog.setAttribute("aria-labelledby", heading.id);
        const content = el("div", "dialog-content"); content.append(heading, note(message));
        const actions = el("div", "dialog-actions");
        const previousFocus = document.activeElement;
        let settled = false;
        function finish(value: T) {
          if (settled) return;
          settled = true;
          if (cancel === dismiss) cancel = null;
          if (dialog.open) dialog.close();
          dialog.remove();
          // Avoid moving focus into a detached or different account's form.
          if (previousFocus instanceof Object && "isConnected" in previousFocus && previousFocus.isConnected && "focus" in previousFocus) (previousFocus as HTMLElement).focus();
          resolve(value);
        }
        const dismiss = () => finish(fallback);
        cancel = dismiss;
        for (const [value, label] of choices) actions.append(button(label, () => finish(value), value === fallback ? "button" : "button primary"));
        dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
        dialog.addEventListener("close", dismiss);
        dialog.append(content, actions); host.append(dialog); dialog.showModal();
      });
    },
  };
}
