import { spyOn } from "bun:test";
import { inProcess } from "@aerie/agent-core";

/** Every Runtime started while the spy is active looks like one that predates `verbatim_v1`, so delivery still asks a model. */
export function irrevocableOnlyRuntime() {
  const start = inProcess.startInProcessRuntime;
  return spyOn(inProcess, "startInProcessRuntime").mockImplementation(options => {
    const runtime = start(options);
    const dispatch = runtime.dispatch.bind(runtime);
    const wrapper = Object.create(runtime) as inProcess.InProcessRuntimeHandle;
    Object.defineProperties(wrapper, {
      context: { value: runtime.context },
      close: { value: runtime.close.bind(runtime) },
      followRunEvents: { value: runtime.followRunEvents.bind(runtime) },
      subscribeRunMonitor: { value: runtime.subscribeRunMonitor.bind(runtime) },
    });
    wrapper.dispatch = async (method, params = {}, dispatchOptions) => {
      const response = await dispatch(method, params, dispatchOptions);
      const result = response.payload.result as Record<string, unknown> | undefined;
      if (result && method === "runtime.coding.capabilities") result.runtime_protocol_capabilities = (result.runtime_protocol_capabilities as string[])
        .filter(value => value !== "runtime.verbatim-final-delivery.v1");
      return response;
    };
    return wrapper;
  });
}
