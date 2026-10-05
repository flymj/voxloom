import { el, icon } from "../../ui/dom.ts";

/** Fixed notices of rehearsal mode (演练模式); the server's operation results carry the same sentences. */
export const REHEARSAL_DATA_NOTICE = "演练数据，非真实结果";
export const REHEARSAL_WRITE_NOTICE = "演练：未执行任何真实操作";

/**
 * The prominent mode banner shown on Home, 我的任务 and 我的账号 while the server runs in rehearsal mode.
 * `extra` adds one page-specific sentence.
 */
export function rehearsalBanner(extra?: string): HTMLElement {
  const box = el("div", "notice rehearsal-banner"), line = el("span");
  box.setAttribute("role", "status"); box.setAttribute("data-rehearsal", "on");
  line.append(icon("info"), el("strong", "", "演练模式"),
    el("span", "", "任务只使用示例数据，不会连接 DWS，也不会执行任何真实操作；写操作仍需你逐次确认，确认后也只返回“未执行”回执。执行服务未通过隔离边界验证时，Agent 的普通命令保持只读。" + (extra ? " " + extra : "")));
  box.append(line); return box;
}
/** `演练` marker for a task that is (or was admitted as) a rehearsal, whatever the mode is now. */
export function rehearsalBadge(): HTMLSpanElement {
  return el("span", "badge wait rehearsal-badge", "演练");
}
