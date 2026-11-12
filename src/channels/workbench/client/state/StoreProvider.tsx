import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { createWorkbenchApi, type ApiOptions, type WorkbenchApi } from "../transport/api.ts";
import { createLiveController, type LiveController } from "../transport/stream.ts";
import { sessionEnded, type ActionContext } from "./actions.ts";
import { createWorkbenchStore, type Dispatch, type WorkbenchState, type WorkbenchStore } from "./store.ts";

export interface StoreValue {
  state: WorkbenchState;
  context: ActionContext;
}

export interface WorkbenchRuntime {
  store: WorkbenchStore;
  api: WorkbenchApi;
  live: LiveController;
  context: ActionContext;
}

const RuntimeContext = createContext<WorkbenchRuntime | null>(null);

/**
 * Wires the transport to a store: the api reads the session from the store, a 401 or account change clears it, and
 * ending the session or closing the conversation stops its live updates.
 */
export function createWorkbenchRuntime(store: WorkbenchStore = createWorkbenchStore(), options: ApiOptions = {}): WorkbenchRuntime {
  const live = createLiveController();
  const dispatch: Dispatch = (action) => {
    if (action.type === "session/cleared" || action.type === "conversation/closed") live.stop();
    store.dispatch(action);
  };
  const api = createWorkbenchApi({
    mode: () => store.getState().auth.mode,
    token: () => store.getState().auth.token,
    accountId: () => store.getState().auth.user?.userId ?? null,
    generation: () => store.getState().generation,
    unauthorized: (mode, message) => sessionEnded({ dispatch }, mode, message),
    accountChanged: (message) => dispatch({ type: "session/cleared", error: message }),
  }, options);
  return { store, api, live, context: { dispatch, getState: store.getState, api, live } };
}

export function StoreProvider({ runtime, children }: { runtime?: WorkbenchRuntime; children: ReactNode }) {
  const resolved = useMemo(() => runtime ?? createWorkbenchRuntime(), [runtime]);
  return <RuntimeContext.Provider value={resolved}>{children}</RuntimeContext.Provider>;
}

export function useStore(): StoreValue {
  const runtime = useContext(RuntimeContext);
  if (runtime === null) throw new Error("useStore needs a StoreProvider");
  const state = useSyncExternalStore(runtime.store.subscribe, runtime.store.getState, runtime.store.getState);
  return { state, context: runtime.context };
}
