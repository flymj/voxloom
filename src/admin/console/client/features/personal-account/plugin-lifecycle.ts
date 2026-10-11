import type { FeatureContext } from "../types.ts";
import { scrub } from "./metadata.ts";
/** A page owns its requests; changing owner or leaving invalidates every pending result. */
export function pluginLifecycle(ctx: FeatureContext, node: HTMLElement, onDispose: () => void = () => {}) {
  const owner = ctx.session.user?.userId; let dead = false, generation = 0, controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { generation++; controller.abort(); controller = new AbortController(); clearTimeout(timer); timer = undefined; };
  const dispose = () => { if (dead) return; dead = true; stop(); onDispose(); scrub(node); };
  const live = () => { if (!dead && (!ctx.isCurrent() || ctx.session.operator || !owner || ctx.session.user?.userId !== owner)) dispose(); return !dead; };
  return { live, dispose, stop, begin() { stop(); return generation; }, valid(epoch: number) { return live() && epoch === generation; }, signal: () => controller.signal, epoch: () => generation,
    later(action: () => void, ms: number) { clearTimeout(timer); if (live()) { const epoch = generation; timer = setTimeout(() => { if (live() && epoch === generation) action(); }, ms); } },
  };
}
