import type { FeatureContext, FeaturePage } from "../types.ts";
import { el, note } from "../../ui/dom.ts";
import { createWorkingAccounts } from "./working-accounts.ts";
export function createPersonalResourcesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page participant-account personal-resources"); node.dataset.design = "v2";
  const header = el("header", "page-head"), title = el("div");
  title.append(el("h1", "", "个人资源"), note("管理你的工作帐号、推送机器人和执行机器。")); header.append(title);
  const accounts = createWorkingAccounts(ctx, () => ctx.isCurrent());
  node.append(header, accounts.node);
  return { ...accounts, node };
}
