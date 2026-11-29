import { useCallback, useLayoutEffect, useState } from "react";
import { loadConsent } from "../state/panel-actions.ts";
import type { ConsentConfig } from "../transport/types.ts";
import { useStore } from "../state/StoreProvider.tsx";

/** How many of the person's own Agents the shared Agent may consult. */
export function useConsentCount(sharedRef: string | null): { count: number | null; set: (config: ConsentConfig) => void } {
  const { context } = useStore();
  const [result, setResult] = useState<{ ref: string; count: number | null; revision: number } | null>(null);
  const set = useCallback((config: ConsentConfig) => {
    setResult((current) => current && current.ref === sharedRef && current.revision < config.revision
      ? { ...current, count: config.agents.filter((agent) => agent.allowed).length, revision: config.revision }
      : current);
  }, [sharedRef]);
  useLayoutEffect(() => {
    setResult(sharedRef === null ? null : { ref: sharedRef, count: null, revision: -1 });
    if (sharedRef === null) return;
    let live = true;
    loadConsent(context, sharedRef).then(
      (loaded) => { if (live) set(loaded); },
      () => { /* the action still opens the dialog, which reports the failure */ },
    );
    return () => { live = false; };
  }, [context, sharedRef, set]);
  return { count: result?.ref === sharedRef ? result.count : null, set };
}
