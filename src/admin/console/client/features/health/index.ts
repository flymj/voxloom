import type { FeatureContext, FeaturePage } from "../types.ts";
import { el, note } from "../../ui/dom.ts";
import { createRunsPage } from "../runs/index.ts";
import { createTelemetryPage } from "../telemetry/index.ts";
import { createRoutinesPage } from "../routines/index.ts";
import { createAnnouncementsPage } from "../announcements/index.ts";

export type HealthView = "exceptions" | "runs" | "diagnostics" | "schedules" | "announcements";

/** Exceptions first (P3 fills it in); the evidence views are today's pages, mounted unchanged for now. */
function exceptionsPlaceholder(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), panel = el("section", "panel"), title = el("div", "panel-title");
  node.dataset.design = "v2";
  header.append(el("h1", "", "需要处理"), note("连接异常、投递失败、已停止的定时任务和已过期的授权，会先列在这里。"));
  title.append(el("h2", "", "异常"), el("span", "", "P3"));
  panel.append(title, note("异常汇总将在 P3 提供；在此之前，请从上方切换到运行记录、诊断、定时任务或主动广播查看证据。"));
  node.append(header, panel);
  void ctx;
  return { node, isDirty: () => false, isBusy: () => false, refresh: async () => {}, beforeLeave: async () => true, dispose() { node.replaceChildren(); } };
}
export function createHealthPage(ctx: FeatureContext, view: HealthView | string): FeaturePage {
  switch (view) {
    case "runs": return createRunsPage(ctx);
    case "diagnostics": return createTelemetryPage(ctx);
    case "schedules": return createRoutinesPage(ctx);
    case "announcements": return createAnnouncementsPage(ctx);
    default: return exceptionsPlaceholder(ctx);
  }
}
