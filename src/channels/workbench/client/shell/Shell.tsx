import { useCallback, useEffect } from "react";
import { RoomDialogHost } from "../panels/RoomDialog.tsx";
import { Rail } from "../rail/Rail.tsx";
import { closeRoomEditor, setDrawer } from "../state/actions.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { Stage } from "./Stage.tsx";
import { Toast } from "./Toast.tsx";

export function Shell({ inert }: { inert: boolean }) {
  const { state, context } = useStore();
  const drawerOpen = state.rail.drawerOpen;
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setDrawer(context, false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen, context]);
  const dismiss = useCallback((id: number) => context.dispatch({ type: "toast/dismiss", id }), [context]);
  return (
    <>
      <div inert={inert} aria-busy={state.auth.phase === "restoring"} className="flex h-full bg-app text-ink">
        <Rail />
        {drawerOpen && (
          <div
            data-rail-backdrop=""
            aria-hidden="true"
            onClick={() => setDrawer(context, false)}
            className="fixed inset-0 z-30 bg-black/40 min-[721px]:hidden"
          />
        )}
        <Stage />
      </div>
      {state.roomEditorOpen && state.auth.phase === "signed-in" && <RoomDialogHost room={null} onClose={() => closeRoomEditor(context)} />}
      <Toast toast={state.toast} onDismiss={dismiss} />
    </>
  );
}
