import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { createWorkbenchApi, type ApiOptions, type WorkbenchApi } from "../transport/api.ts";
import { sessionEnded, type ActionContext } from "./actions.ts";
import { createWorkbenchStore, type Dispatch, type WorkbenchState, type WorkbenchStore } from "./store.ts";

export interface StoreValue {
  state: WorkbenchState;
  context: ActionContext;
}

const StoreContext = createContext<WorkbenchStore | null>(null);
const ApiContext = createContext<WorkbenchApi | null>(null);

/** Wires the transport to a store: the api reads the session from the store and a 401 or account change clears it. */
export function createWorkbenchRuntime(store: WorkbenchStore = createWorkbenchStore(), options: ApiOptions = {}): { store: WorkbenchStore; api: WorkbenchApi; context: ActionContext } {
  const dispatch: Dispatch = store.dispatch;
  const api = createWorkbenchApi({
    mode: () => store.getState().auth.mode,
    token: () => store.getState().auth.token,
    accountId: () => store.getState().auth.user?.userId ?? null,
    generation: () => store.getState().generation,
    unauthorized: (mode, message) => sessionEnded({ dispatch }, mode, message),
    accountChanged: (message) => dispatch({ type: "session/cleared", error: message }),
  }, options);
  return { store, api, context: { dispatch, getState: store.getState, api } };
}

export function StoreProvider({ runtime, children }: { runtime?: ReturnType<typeof createWorkbenchRuntime>; children: ReactNode }) {
  const resolved = useMemo(() => runtime ?? createWorkbenchRuntime(), [runtime]);
  return (
    <StoreContext.Provider value={resolved.store}>
      <ApiContext.Provider value={resolved.api}>{children}</ApiContext.Provider>
    </StoreContext.Provider>
  );
}

export function useStore(): StoreValue {
  const store = useContext(StoreContext);
  const api = useContext(ApiContext);
  if (store === null || api === null) throw new Error("useStore needs a StoreProvider");
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const context = useMemo<ActionContext>(() => ({ dispatch: store.dispatch, getState: store.getState, api }), [store, api]);
  return { state, context };
}
