import type { WorkbenchApi } from "../transport/api.ts";

/** What the IME bundle puts on `globalThis` (src/channels/workbench/ime/client/entry.ts). */
interface ImeBridge {
  start(api: WorkbenchApi["call"]): Promise<unknown>;
}

const started = new WeakSet<WorkbenchApi>();

/**
 * Hands the page's api to the IME bundle once per transport. The bundle attaches to the document, so a later sign-in
 * needs nothing; a start that failed (a 401 before sign-in, no network) is offered again at the next one.
 */
export function startIme(api: WorkbenchApi): void {
  const bridge = (globalThis as { voxloomWorkbenchIme?: ImeBridge }).voxloomWorkbenchIme;
  if (bridge === undefined || started.has(api)) return;
  started.add(api);
  Promise.resolve(bridge.start(api.call)).catch(() => { started.delete(api); });
}
