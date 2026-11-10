import type { FeatureContext } from "../types.ts";
import { check, el, note } from "../../ui/dom.ts";
const PATH = "/api/auth/v1/knowledge-shares/offers";
interface Offer { kbId: string; name: string; discoverable: boolean }
const parse = (raw: unknown): Offer[] => !Array.isArray(raw) ? [] : raw.flatMap((k): Offer[] => k && typeof k.kbId === "string" && typeof k.name === "string" && typeof k.discoverable === "boolean" ? [k] : []);
/** Own catalog only. Discovery is separate from approved read grants. */
export function createKnowledgeOffersController(ctx: FeatureContext, current: () => boolean, changed: () => void) {
  const accountId = ctx.session.user?.userId;
  let offers: Offer[] = [], epoch = 0, disposed = false, busy = false, failed = false;
  const alive = () => !disposed && current() && ctx.session.status === "ready" && !ctx.session.operator && !!accountId && ctx.session.user?.userId === accountId;
  async function load() {
    if (!alive() || busy) return;
    const token = ++epoch; offers = []; failed = false; changed();
    try { const raw = await ctx.request(PATH); if (!alive() || token !== epoch) return; offers = parse((raw as {kbs?: unknown})?.kbs); }
    catch { if (alive() && token === epoch) failed = true; }
    if (alive() && token === epoch) changed();
  }
  function render(kbId: string): HTMLElement {
    const box = el("div", "vk-knowledge-offer");
    if (!alive()) return box;
    const offer = offers.find(k => k.kbId === kbId);
    if (!offer) { if (failed) box.append(note("共享意愿暂时无法读取，请刷新重试。")); return box; }
    const row = check("knowledge-offer-" + kbId, "愿意共享", offer.discoverable, on => {
      if (!alive() || busy || !row.isConnected) return;
      busy = true; const token = ++epoch; changed();
      void (async () => {
        try {
          const raw = await ctx.request(PATH, {method: "POST", body: {kbId, discoverable: on}});
          if (!alive() || token !== epoch) return;
          const updated = parse([(raw as {kb?: unknown})?.kb]).find(k => k.kbId === kbId && k.discoverable === on);
          if (!updated) throw new Error("Invalid offer receipt");
          offers = offers.map(k => k.kbId === kbId ? updated : k); failed = false;
        } catch { if (alive() && token === epoch) failed = true; }
        finally { busy = false; if (alive() && token === epoch) changed(); }
      })();
    });
    row.querySelector("input")!.disabled = busy;
    box.append(row, note("允许管理员发现并选择共享给群，群内仅可只读检索。关闭不会撤回已有共享；请在「共享给群」管理。"));
    if (failed) box.append(note("保存失败，请刷新确认当前状态后重试。"));
    return box;
  }
  return {load, render, isBusy: () => busy, dispose() { disposed = true; epoch++; offers = []; }};
}
