import { ApiError } from "./errors.ts";

export interface EditorDocument<T> {
  objectId: string | null;
  revision: number | null;
  value: T;
}
export interface EditorView<T> {
  status: "closed" | "editing" | "saving" | "conflict" | "error";
  objectId: string | null;
  revision: number | null;
  original: T | null;
  draft: T | null;
  dirty: boolean;
  error: string;
}
export type LeaveDecision = "stay" | "discard" | "save";

export function createEditor<T>(options: {
  save(input: EditorDocument<T>): Promise<EditorDocument<T>>;
  validate?(value: T): string | null;
}) {
  let epoch = 0;
  let change = 0;
  const closed = (): EditorView<T> => ({ status: "closed", objectId: null, revision: null, original: null, draft: null, dirty: false, error: "" });
  let state = closed();
  const listeners = new Set<(value: EditorView<T>) => void>();
  const view = () => structuredClone(state);
  function emit() {
    const currentEpoch = epoch, currentChange = change;
    for (const listener of listeners) {
      if (epoch !== currentEpoch || change !== currentChange) break;
      try { listener(view()); } catch { /* UI observers cannot interrupt state cleanup. */ }
    }
  }
  function reset() { epoch++; change++; state = closed(); emit(); }
  function open(document: EditorDocument<T>, discard = false): boolean {
    if (!discard && (state.dirty || state.status === "saving")) return false;
    epoch++; change++;
    state = { status: "editing", objectId: document.objectId, revision: document.revision, original: structuredClone(document.value), draft: structuredClone(document.value), dirty: false, error: "" };
    emit(); return true;
  }
  function changeDraft(value: T, preserveFeedback = false): boolean {
    if (state.status === "closed" || state.status === "saving") return false;
    change++;
    state.draft = structuredClone(value);
    state.dirty = JSON.stringify(state.draft) !== JSON.stringify(state.original);
    if (!preserveFeedback) { state.status = "editing"; state.error = ""; }
    emit(); return true;
  }
  async function save(): Promise<boolean> {
    if (state.status === "closed" || state.status === "saving" || state.status === "conflict" || state.draft === null) return false;
    const current = epoch;
    try {
      const validation = options.validate?.(structuredClone(state.draft));
      if (validation) { state.status = "error"; state.error = validation; emit(); return false; }
      const input = { objectId: state.objectId, revision: state.revision, value: structuredClone(state.draft) };
      state.status = "saving"; state.error = ""; emit();
      if (epoch !== current) return false;
      const saved = await options.save(input);
      if (epoch !== current) return false;
      if (!saved.objectId || !Number.isInteger(saved.revision) || saved.revision! < 1 || (input.objectId !== null && input.objectId !== saved.objectId)) {
        throw new ApiError(502, "invalid_response", "保存响应异常，请重新读取当前状态。");
      }
      state = { status: "editing", objectId: saved.objectId, revision: saved.revision, original: structuredClone(saved.value), draft: structuredClone(saved.value), dirty: false, error: "" };
      change++; emit(); return true;
    } catch (error) {
      if (epoch !== current) return false;
      state.status = error instanceof ApiError && error.status === 409 ? "conflict" : "error";
      state.error = error instanceof ApiError ? error.message : "保存失败，请稍后重试。";
      emit(); return false;
    }
  }
  async function leave(decide: () => Promise<LeaveDecision>): Promise<boolean> {
    if (state.status === "saving") return false;
    if (!state.dirty) { reset(); return true; }
    const currentEpoch = epoch, currentChange = change;
    const decision = await decide();
    if (epoch !== currentEpoch || change !== currentChange) return false;
    if (decision === "discard") { reset(); return true; }
    if (decision !== "save") return false;
    if (!await save() || epoch !== currentEpoch || change !== currentChange + 1 || state.dirty) return false;
    reset(); return true;
  }
  return {
    view, open, change: changeDraft, save, leave, reset,
    subscribe(listener: (value: EditorView<T>) => void) {
      listeners.add(listener);
      try { listener(view()); } catch { /* Observer isolation. */ }
      return () => { listeners.delete(listener); };
    },
  };
}
