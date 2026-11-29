import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { ActionContext } from "../state/actions.ts";
import { loadConsent } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

/** How many of the person's own Agents the shared Agent may consult. */
export function useConsentCount(sharedRef: string | null) {
  const { state, context } = useStore();
  const generation = state.generation;
  const accountId = state.auth.user?.userId;
  const scope = useMemo(() => ({ live: true, request: 0 }), [context, generation, accountId, sharedRef]);
  const [result, setResult] = useState<{ scope: typeof scope; count: number } | null>(null);
  const isCurrent = useCallback(() => {
    const current = context.getState();
    return scope.live && current.generation === generation && current.auth.user?.userId === accountId
      && current.activeAgentId === sharedRef;
  }, [scope, context, generation, accountId, sharedRef]);
  const load = useCallback(async (requestContext: ActionContext, ref: string, background = false) => {
    const request = ++scope.request;
    const latest = () => request === scope.request && isCurrent();
    try {
      const config = await loadConsent(requestContext, ref, background ? latest : isCurrent);
      if (latest()) setResult({ scope, count: config.agents.filter((agent) => agent.allowed).length });
      return config;
    } catch (error) {
      if (latest()) setResult(null);
      throw error;
    }
  }, [scope, isCurrent]);
  const refresh = useCallback(() => {
    if (sharedRef === null || !isCurrent()) return;
    void load(context, sharedRef, true).catch(() => {
      // The editor reports read errors when opened.
    });
  }, [context, sharedRef, isCurrent, load]);
  useLayoutEffect(() => {
    scope.live = true;
    refresh();
    return () => {
      scope.live = false;
      scope.request++;
    };
  }, [scope, refresh]);
  return { count: result?.scope === scope ? result.count : null, load, refresh };
}
