import { button, el } from "./dom.ts";
import { relativeTime } from "./time.ts";

/** pageShell({title,subtitle?,primary?,secondary?,refresh?}): standard page head
 *  (spec §3): title + one-line subtitle on the left; on the right at most one
 *  primary action, optional secondary actions and a refresh icon followed by
 *  「更新于 N 分钟前」 (read from refresh.updatedAt, re-rendered every 30s and by
 *  `tick()`). Put `.vl-page` on the feature root so the content fills the
 *  viewport. Returns {el, tick, setSubtitle, dispose}. */
export interface ShellAction { label: string; onClick: () => void }
export function pageShell(options: {
  title: string; subtitle?: string; primary?: ShellAction; secondary?: ShellAction | ShellAction[];
  refresh?: { onClick: () => void; updatedAt?: () => number | null };
}): { el: HTMLElement; tick(): void; setSubtitle(text: string): void; dispose(): void } {
  const root = el("header", "vl-page-head");
  const titles = el("div", "vl-page-titles");
  const subtitle = el("p", "vl-page-subtitle", options.subtitle ?? "");
  subtitle.hidden = !options.subtitle;
  titles.append(el("h1", "", options.title), subtitle);
  const actions = el("div", "vl-page-actions");
  const stamp = el("span", "vl-updated");
  stamp.setAttribute("aria-live", "off");
  if (options.refresh) {
    const refresh = button("⟳", options.refresh.onClick, "vl-icon-button vl-refresh");
    refresh.setAttribute("aria-label", "刷新"); refresh.title = "刷新";
    actions.append(stamp, refresh);
  }
  const secondary = options.secondary;
  for (const action of Array.isArray(secondary) ? secondary : secondary ? [secondary] : []) {
    actions.append(button(action.label, action.onClick, "button"));
  }
  if (options.primary) actions.append(button(options.primary.label, options.primary.onClick, "button primary"));
  root.append(titles, actions);
  function tick() {
    const at = options.refresh?.updatedAt?.() ?? null;
    stamp.textContent = at === null ? "" : relativeTime(at) === "刚刚" ? "刚刚更新" : `更新于 ${relativeTime(at)}`;
  }
  tick();
  let timer: ReturnType<typeof setInterval> | null = options.refresh?.updatedAt ? setInterval(() => { if (root.isConnected === false && root.parentNode === null && timer) { dispose(); return; } tick(); }, 30_000) : null;
  function dispose() { if (timer) clearInterval(timer); timer = null; }
  return { el: root, tick, setSubtitle(text) { subtitle.textContent = text; subtitle.hidden = !text; }, dispose };
}
