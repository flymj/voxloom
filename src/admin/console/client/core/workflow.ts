import type { FeatureContext } from "../features/types.ts";
import type { SessionView } from "./session.ts";
import { staleScope } from "./errors.ts";

export interface WorkflowResource {
  readonly resourceId: string;
  readonly revision: number;
}
export type WorkflowResult =
  | { readonly status: "cancelled" }
  | { readonly status: "saved"; readonly resource: WorkflowResource };
export type WorkflowPrincipal =
  | { readonly kind: "account"; readonly userId: string }
  | { readonly kind: "operator" };
export interface WorkflowScope {
  readonly purpose: string;
  readonly principal: WorkflowPrincipal;
  readonly context: FeatureContext;
  readonly isCurrent: () => boolean;
  readonly guard: () => void;
  readonly validateResource: (value: unknown) => WorkflowResource;
  readonly dispose: () => void;
}

// A purpose is a short label, not a URL, credential container, or navigation
// instruction. It is never persisted. Reject rather than retain unsafe input.
function purposeLabel(value: string): string {
  if (typeof value !== "string") throw new Error("编辑用途无效。");
  const label = value.trim().replace(/\s+/gu, " ");
  if (label.length > 120 || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(label)) throw new Error("编辑用途无效。");
  return label;
}

function publicResource(value: unknown): WorkflowResource {
  const invalid = () => new Error("保存结果无效，请重新读取资源状态。");
  try {
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw invalid();
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes("resourceId") || !keys.includes("revision")) throw invalid();
    const id = Object.getOwnPropertyDescriptor(value, "resourceId");
    const revision = Object.getOwnPropertyDescriptor(value, "revision");
    if (!id?.enumerable || !("value" in id) || !revision?.enumerable || !("value" in revision)) throw invalid();
    // Opaque public IDs only: no whitespace, URL query/fragment, or callback.
    if (typeof id.value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(id.value)
      || typeof revision.value !== "number" || !Number.isSafeInteger(revision.value) || revision.value < 0) throw invalid();
    return Object.freeze({ resourceId: id.value, revision: revision.value });
  } catch { throw invalid(); }
}

/** Adds a local lifetime to the captured feature/account epoch. Disposing it
 * fences results; it does not undo, abort, or retry an already-issued write. */
export function createWorkflowScope(context: FeatureContext, purpose: string): WorkflowScope {
  const label = purposeLabel(purpose);
  context.guard();
  if (!context.isCurrent() || context.session.status !== "ready") throw staleScope();
  const source = context.session;
  let principal: WorkflowPrincipal;
  if (source.operator && source.user === null) principal = Object.freeze({ kind: "operator" });
  else if (!source.operator && source.user?.userId) principal = Object.freeze({ kind: "account", userId: source.user.userId });
  else throw staleScope();
  // Explicit fields avoid carrying runtime extras (in particular tokens) into
  // the editor even if a caller supplies a wider object than SessionView.
  const session: SessionView = Object.freeze({
    status: source.status, mode: source.mode, operator: source.operator, busy: source.busy,
    message: source.message, warning: source.warning, canRetryLogout: source.canRetryLogout, canUseSavedOperator: source.canUseSavedOperator,
    user: source.user ? Object.freeze({ userId: source.user.userId, username: source.user.username,
      enabled: source.user.enabled, ...(source.user.displayName === undefined ? {} : { displayName: source.user.displayName }) }) : null,
  });
  let disposed = false;
  function matches(): boolean {
    return !disposed && context.isCurrent() && context.session.status === "ready"
      && (principal.kind === "operator" ? context.session.operator && context.session.user === null
        : !context.session.operator && context.session.user?.userId === principal.userId);
  }
  function guard(): void {
    if (!matches()) throw staleScope();
    context.guard();
    if (!matches()) throw staleScope();
  }
  function isCurrent(): boolean { try { guard(); return true; } catch { return false; } }
  async function guarded<T>(action: () => Promise<T>): Promise<T> {
    guard();
    try { const value = await action(); guard(); return value; }
    catch (error) { guard(); throw error; }
  }
  const editorContext = Object.freeze<FeatureContext>({
    session, isCurrent, guard,
    request: (path, options) => guarded(() => context.request(path, options)),
    dialogs: Object.freeze<FeatureContext["dialogs"]>({
      ask: (title, message, choices, fallback) => guarded(() => context.dialogs.ask(title, message, choices, fallback)),
      reset() { guard(); context.dialogs.reset(); guard(); },
    }),
    notify(message) { guard(); context.notify(message); guard(); },
    navigate() { guard(); throw new Error("请使用编辑器的关闭操作返回原页面。"); },
  });
  guard();
  return Object.freeze({ purpose: label, principal, context: editorContext, isCurrent, guard,
    validateResource(value: unknown) { guard(); const resource = publicResource(value); guard(); return resource; },
    dispose() { disposed = true; },
  });
}
