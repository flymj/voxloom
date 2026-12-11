import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { isAbortError, WorkbenchApiError } from "../transport/api.ts";
import type { LoopList, LoopView } from "../transport/types.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { LOOP_GOAL_MAX, LOOP_POLL_MS, LOOP_RESOURCE_MAX, LOOP_RESOURCES_MAX, mergeLoop, parseResources, validLoop, type LoopAction } from "./loop-model.ts";

export interface Loops {
  /** The first answer has arrived (or failed). */
  loaded: boolean;
  /** The Agent may start loops; false hides the create form. */
  enabled: boolean;
  /** The last read failed (5xx / malformed payload), so the error remains inspectable. */
  failed: boolean;
  items: LoopView[];
  notice: string;
  /** A request of the panel is on its way. */
  busy: boolean;
  create: (goal: string, resourcesText: string) => Promise<boolean>;
  control: (loopId: string, action: LoopAction) => Promise<void>;
}

const NONE: Loops = { loaded: false, enabled: false, failed: false, items: [], notice: "", busy: false, create: async () => false, control: async () => {} };

function failure(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t("wb.loop.unavailable");
}

/**
 * The continuous tasks of one conversation. It reads once when the conversation opens (the header shows the count) and
 * again every few seconds only while `open`. A new conversation, a closed panel or an unmount ends the timer; answers
 * that belong to an earlier conversation are dropped.
 */
export function useLoops(conversationId: string | null, open: boolean): Loops {
  const { context } = useStore();
  const [state, setState] = useState<Omit<Loops, "create" | "control">>({ loaded: false, enabled: false, failed: false, items: [], notice: "", busy: false });
  const epoch = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  const base = conversationId === null ? "" : `/conversations/${encodeURIComponent(conversationId)}/loops`;
  const patch = useCallback((change: Partial<typeof state> | ((current: typeof state) => Partial<typeof state>)) => {
    setState((current) => ({ ...current, ...(typeof change === "function" ? change(current) : change) }));
  }, []);

  const refresh = useCallback(async (mine: number, keepNotice = false): Promise<void> => {
    if (conversationId === null) return;
    try {
      const payload = await context.api.request<LoopList>(base);
      if (mine !== epoch.current) return;
      if (!Array.isArray(payload?.loops) || payload.loops.some((row) => !validLoop(row))) throw new Error(t("wb.loop.badShape"));
      patch((current) => ({ loaded: true, failed: false, items: payload.loops, enabled: payload.enabled === true, notice: payload.loops.length ? (keepNotice ? current.notice : "") : t(payload.enabled ? "wb.loop.hintEnabled" : "wb.loop.hintDisabled") }));
    } catch (error) {
      if (mine !== epoch.current || isAbortError(error)) return;
      const gone = error instanceof WorkbenchApiError && [401, 403, 404].includes(error.status);
      patch({ loaded: true, failed: true, notice: failure(error), ...(gone ? { items: [], enabled: false } : {}) });
    }
  }, [conversationId, base, context, patch]);

  useEffect(() => {
    epoch.current += 1;
    busy.current = false;
    setState({ loaded: false, enabled: false, failed: false, items: [], notice: "", busy: false });
    return () => { epoch.current += 1; };
  }, [conversationId]);

  useEffect(() => {
    if (conversationId === null) return;
    const mine = epoch.current;
    let stopped = false;
    const tick = async () => {
      await refresh(mine);
      if (!stopped && open && mine === epoch.current) timer.current = setTimeout(tick, LOOP_POLL_MS);
    };
    tick().catch(() => {});
    return () => {
      stopped = true;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [conversationId, open, refresh]);

  const run = useCallback(async (request: () => Promise<void>, onError: () => void): Promise<boolean> => {
    if (busy.current || conversationId === null) return false;
    const mine = epoch.current;
    busy.current = true;
    patch({ busy: true });
    try {
      await request();
      return mine === epoch.current;
    } catch (error) {
      if (mine !== epoch.current || isAbortError(error)) return false;
      patch({ notice: failure(error) });
      onError();
      return false;
    } finally {
      if (mine === epoch.current) {
        busy.current = false;
        patch({ busy: false });
      }
    }
  }, [conversationId, patch]);

  const create = useCallback(async (goalText: string, resourcesText: string): Promise<boolean> => {
    const goal = goalText.trim();
    if (!goal || !state.enabled) return false;
    if (goal.length > LOOP_GOAL_MAX) {
      patch({ notice: t("wb.loop.goalTooLong", { count: LOOP_GOAL_MAX }) });
      return false;
    }
    const resources = parseResources(resourcesText);
    if (resources === null) {
      patch({ notice: t("wb.loop.resourcesLimit", { count: LOOP_RESOURCES_MAX, size: LOOP_RESOURCE_MAX }) });
      return false;
    }
    return run(async () => {
      const result = await context.api.request<{ loop?: unknown }>(base, { method: "POST", body: { goal, ...(resources.length ? { resources } : {}) } });
      if (!validLoop(result?.loop)) throw new Error(t("wb.loop.badShape"));
      const loop = result.loop;
      patch((current) => ({ items: mergeLoop(current.items, loop), notice: "" }));
    }, () => {});
  }, [state.enabled, base, context, patch, run]);

  const control = useCallback(async (loopId: string, action: LoopAction): Promise<void> => {
    const row = state.items.find((item) => item.loopId === loopId);
    if (!row) return;
    const mine = epoch.current;
    await run(async () => {
      const result = await context.api.request<{ loop?: unknown }>(`${base}/${encodeURIComponent(loopId)}/${action}`, { method: "POST", body: { expectedRevision: row.revision } });
      if (!validLoop(result?.loop)) throw new Error(t("wb.loop.badShape"));
      const loop = result.loop;
      patch((current) => ({ items: mergeLoop(current.items, loop), notice: "" }));
    }, () => { refresh(mine, true).catch(() => {}); });
  }, [state.items, base, context, patch, run, refresh]);

  return conversationId === null ? NONE : { ...state, create, control };
}
