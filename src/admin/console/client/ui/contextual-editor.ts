import type { FeatureContext, FeaturePage } from "../features/types.ts";
import { createWorkflowScope, type WorkflowResource, type WorkflowResult, type WorkflowScope } from "../core/workflow.ts";
import { createDialogs } from "./dialog.ts";
import { button, el, note, status } from "./dom.ts";

export interface ContextualEditorActions {
  /** Returns false for stale, duplicate, or invalid results. Never accepts secrets. */
  readonly complete: (resource: unknown) => boolean;
  readonly cancel: () => Promise<boolean>;
}
export interface ContextualEditorOptions {
  readonly purpose: string;
  readonly title: string;
  readonly description?: string;
  readonly create: (context: FeatureContext, actions: ContextualEditorActions) => FeaturePage;
}
export interface ContextualEditorHost {
  readonly open: (options: ContextualEditorOptions) => Promise<WorkflowResult>;
  readonly isOpen: () => boolean;
  readonly isBusy: () => boolean;
  readonly isDirty: () => boolean;
  /** Guard-aware local dismissal; also suitable for a later shell leave hook. */
  readonly close: () => Promise<boolean>;
  readonly beforeLeave: () => Promise<boolean>;
  /** Force cancellation, without undoing or replaying any network mutation. */
  readonly reset: () => void;
  readonly dispose: () => void;
}

interface ActiveEditor {
  readonly dialog: HTMLDialogElement;
  readonly message: HTMLElement;
  readonly scope: WorkflowScope;
  readonly dialogs: ReturnType<typeof createDialogs>;
  readonly previousFocus: Element | null;
  readonly result: Promise<WorkflowResult>;
  readonly resolve: (result: WorkflowResult) => void;
  page: FeaturePage | null;
  pageDisposed: boolean;
  settled: boolean;
  completion: WorkflowResource | null;
  closing: Promise<boolean> | null;
}
let headingSequence = 0;
const CANCELLED: WorkflowResult = Object.freeze({ status: "cancelled" });
const LEAVE_NOTICE = "请等待当前操作完成，或确认放弃未保存的更改后关闭。";
const FAILURE_NOTICE = "编辑器未能完成加载，请重新读取资源状态。";

function descendants(node: Node): Node[] {
  return Array.from(node.childNodes).flatMap(child => [child, ...descendants(child)]);
}
// Clearing a parent alone leaves retained child/text/control references intact.
// Capture every node before disposal can detach it, then scrub each reference.
function scrub(nodes: readonly Node[]): void {
  for (const node of [...nodes].reverse()) {
    if (node.nodeType === 1) {
      const element = node as HTMLElement;
      for (const name of element.getAttributeNames()) element.removeAttribute(name);
      if ("value" in element) (element as HTMLInputElement).value = "";
      if ("defaultValue" in element) (element as HTMLInputElement).defaultValue = "";
      if ("checked" in element) (element as HTMLInputElement).checked = false;
      if ("defaultChecked" in element) (element as HTMLInputElement).defaultChecked = false;
      if ("selected" in element) (element as HTMLOptionElement).selected = false;
      if ("disabled" in element) (element as HTMLInputElement).disabled = true;
    }
    node.textContent = "";
  }
}

/** Standalone overlay foundation: the caller owns its page and account epoch.
 * It must call reset/dispose from its reset hook; no shell is installed here. */
export function createContextualEditorHost(context: FeatureContext, host: HTMLElement): ContextualEditorHost {
  let active: ActiveEditor | null = null, disposed = false;
  const owns = (entry: ActiveEditor) => active === entry && !entry.settled;
  function originCurrent(): boolean {
    try { context.guard(); return context.isCurrent(); } catch { return false; }
  }
  function disposePage(entry: ActiveEditor): void {
    const page = entry.page;
    const retained = [...descendants(entry.dialog), ...(page ? [page.node, ...descendants(page.node)] : [])];
    scrub(retained);
    if (page && !entry.pageDisposed) {
      entry.pageDisposed = true;
      try { page.dispose(); } catch { /* Cleanup must still scrub and settle. */ }
    }
    // Dispose may change or detach the subtree; cover both old and new nodes.
    scrub([...retained, ...descendants(entry.dialog), ...(page ? [page.node, ...descendants(page.node)] : [])]);
  }
  function finish(entry: ActiveEditor, result: WorkflowResult, restoreFocus = true): void {
    if (!owns(entry)) return;
    if (result.status === "saved" && !entry.scope.isCurrent()) result = CANCELLED;
    entry.settled = true;
    entry.scope.dispose(); // Invalidate FIRST, including during editor.dispose().
    try {
      disposePage(entry);
      // Questions are local to this overlay, never the parent's dialog owner.
      // Their old focus nodes have already been detached and scrubbed.
      entry.dialogs.reset();
      if (entry.dialog.open && restoreFocus && originCurrent()) entry.dialog.close();
      else entry.dialog.open = false;
    } finally {
      entry.dialog.returnValue = "";
      entry.dialog.remove();
      scrub([entry.dialog]);
      if (active === entry) active = null;
      entry.resolve(result);
    }
    if (restoreFocus && originCurrent() && entry.previousFocus?.isConnected && "focus" in entry.previousFocus) {
      (entry.previousFocus as HTMLElement).focus();
    }
  }
  function fail(entry: ActiveEditor): void {
    if (!owns(entry)) return;
    try { entry.scope.context.notify(FAILURE_NOTICE); } catch { /* No raw error or stale notice. */ }
    finish(entry, CANCELLED);
  }
  function closeEntry(entry: ActiveEditor): Promise<boolean> {
    if (!owns(entry)) return Promise.resolve(true);
    if (!entry.scope.isCurrent()) { finish(entry, CANCELLED, false); return Promise.resolve(true); }
    if (entry.closing) return entry.closing;
    entry.closing = Promise.resolve().then(async () => {
      if (!owns(entry)) return true;
      if (!entry.scope.isCurrent()) { finish(entry, CANCELLED, false); return true; }
      try {
        const busy = entry.page?.isBusy() ?? false;
        const allowed = await Promise.race([
          Promise.resolve().then(() => entry.scope.isCurrent() ? entry.page?.beforeLeave() ?? true : true),
          entry.result.then(() => true),
        ]);
        // A successful save may settle from beforeLeave/onSaved while busy.
        if (!owns(entry)) return true;
        if (!entry.scope.isCurrent()) { finish(entry, CANCELLED, false); return true; }
        if (!allowed || busy || entry.page?.isBusy()) { entry.message.textContent = LEAVE_NOTICE; return false; }
        finish(entry, CANCELLED);
        return true;
      } catch {
        if (!owns(entry)) return true;
        if (!entry.scope.isCurrent()) { finish(entry, CANCELLED, false); return true; }
        entry.message.textContent = LEAVE_NOTICE;
        return false;
      }
    }).finally(() => { entry.closing = null; });
    return entry.closing;
  }
  const close = () => active ? closeEntry(active) : Promise.resolve(true);
  return Object.freeze({
    open(options: ContextualEditorOptions): Promise<WorkflowResult> {
      if (disposed) return Promise.reject(new Error("编辑器已关闭。"));
      if (active) return Promise.reject(new Error("请先完成或关闭当前编辑器。"));
      if (!originCurrent()) return Promise.resolve(CANCELLED);
      const dialog = el("dialog", "confirm-dialog contextual-editor");
      const dialogs = createDialogs(dialog);
      let scope: WorkflowScope;
      try { scope = createWorkflowScope({ ...context, dialogs }, options.purpose); }
      catch { return Promise.reject(new Error("无法打开当前编辑器。")); }
      let resolve!: (result: WorkflowResult) => void;
      const result = new Promise<WorkflowResult>(yes => { resolve = yes; });
      const message = status();
      const entry: ActiveEditor = { dialog, dialogs, scope, message, previousFocus: document.activeElement,
        result, resolve, page: null, pageDisposed: false, settled: false, completion: null, closing: null };
      active = entry;
      const actions: ContextualEditorActions = Object.freeze({
        complete(value: unknown): boolean {
          if (!owns(entry) || entry.completion) return false;
          if (!scope.isCurrent()) { finish(entry, CANCELLED, false); return false; }
          try { entry.completion = scope.validateResource(value); }
          catch { if (owns(entry) && scope.isCurrent()) message.textContent = "保存结果无效，请重新读取资源状态。"; return false; }
          // A synchronous factory may complete before returning its page. Do
          // not lose that page's cleanup or accept two completions in that gap.
          if (entry.page) finish(entry, Object.freeze({ status: "saved", resource: entry.completion }));
          return true;
        },
        cancel: () => closeEntry(entry),
      });
      try {
        const heading = el("h2", "", options.title); heading.id = `contextual-editor-title-${++headingSequence}`;
        dialog.setAttribute("aria-labelledby", heading.id);
        const content = el("div", "dialog-content"); content.append(heading);
        if (options.description) {
          const description = note(options.description); description.id = heading.id + "-description";
          dialog.setAttribute("aria-describedby", description.id); content.append(description);
        }
        const body = el("div", "contextual-editor-body"); content.append(body, message);
        const controls = el("div", "dialog-actions"); controls.append(button("关闭", () => { void closeEntry(entry); }));
        dialog.addEventListener("cancel", event => {
          if (event.target !== dialog) return;
          event.preventDefault(); void closeEntry(entry);
        });
        dialog.addEventListener("close", event => {
          if (event.target !== dialog || !owns(entry) || dialog.open) return;
          if (!scope.isCurrent()) { finish(entry, CANCELLED, false); return; }
          // Native form submission or external close must not leave invisible
          // active work while the asynchronous draft guard is being answered.
          try { dialog.showModal(); } catch { fail(entry); return; }
          void closeEntry(entry);
        });
        dialog.append(content, controls);
        entry.page = options.create(scope.context, actions);
        if (entry.settled) { disposePage(entry); return result; }
        scope.guard();
        body.append(entry.page.node); host.append(dialog);
        if (entry.completion) { finish(entry, Object.freeze({ status: "saved", resource: entry.completion })); return result; }
        dialog.showModal();
        void Promise.resolve().then(() => {
          if (!owns(entry)) return;
          scope.guard(); return entry.page!.refresh();
        }).then(() => {
          if (owns(entry) && !scope.isCurrent()) finish(entry, CANCELLED, false);
        }).catch(() => { fail(entry); });
      } catch { fail(entry); }
      return result;
    },
    isOpen: () => Boolean(!disposed && active && active.scope.isCurrent()),
    isBusy: () => Boolean(!disposed && active && active.scope.isCurrent() && active.page?.isBusy()),
    isDirty: () => Boolean(!disposed && active && active.scope.isCurrent() && active.page?.isDirty()),
    close, beforeLeave: close,
    reset() { if (active) finish(active, CANCELLED, false); },
    dispose() { disposed = true; if (active) finish(active, CANCELLED, false); },
  });
}
