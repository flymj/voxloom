import { useLayoutEffect, useEffectEvent, useState } from "react";
import { reportError, type ActionContext } from "../state/actions.ts";

interface LoadedEditor<Data> {
  data: Data;
  isCurrent: () => boolean;
  ownsNavigation: () => boolean;
}

// A newly opened editor supersedes background navigation from a saved editor.
const latestEditor = new WeakMap<ActionContext, object>();

/** Read the current target before opening its editor. A failed read closes the editor with a toast. */
export function useEditorData<Key, Data>(
  context: ActionContext,
  load: (context: ActionContext, key: Key) => Promise<Data>,
  key: Key,
  onClose: () => void,
): LoadedEditor<Data> | null {
  const [loaded, setLoaded] = useState<({ context: ActionContext; key: Key } & LoadedEditor<Data>) | null>(null);
  const close = useEffectEvent(onClose);
  // Invalidate old callbacks in the same commit that removes or retargets the editor.
  useLayoutEffect(() => {
    let live = true;
    const generation = context.getState().generation;
    const token = {};
    latestEditor.set(context, token);
    const sameSession = () => context.getState().generation === generation;
    const isCurrent = () => live && sameSession();
    const ownsNavigation = () => sameSession() && latestEditor.get(context) === token;
    setLoaded(null);
    load(context, key).then(
      (data) => { if (isCurrent()) setLoaded({ context, key, data, isCurrent, ownsNavigation }); },
      (error: unknown) => {
        if (!isCurrent()) return;
        reportError(context, error);
        close();
      },
    );
    return () => { live = false; };
  }, [context, key, load]);
  return loaded?.context === context && Object.is(loaded.key, key) && loaded.isCurrent() ? loaded : null;
}
