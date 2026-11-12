import { useCallback, useEffect, useState } from "react";
import { loadConsent } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

/** How many of the person's own Agents the shared Agent `sharedRef` may consult; null until known (or when it cannot be read). */
export function useConsentCount(sharedRef: string | null): { count: number | null; set: (count: number) => void } {
  const { context } = useStore();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    setCount(null);
    if (sharedRef === null) return;
    let live = true;
    loadConsent(context, sharedRef).then(
      (loaded) => { if (live) setCount(loaded.agents.filter((agent) => agent.allowed).length); },
      () => { /* the action still opens the dialog, which reports the failure */ },
    );
    return () => { live = false; };
  }, [context, sharedRef]);
  return { count, set: useCallback((value: number) => setCount(value), []) };
}
