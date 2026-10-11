import type { FeatureContext, FeaturePage } from "../types.ts";
import { el, note } from "../../ui/dom.ts";
import { createPluginMarketplace, type PluginMarketplaceOptions } from "./plugin-marketplace.ts";
export function createPersonalResourcesPage(ctx: FeatureContext, options: PluginMarketplaceOptions = {}): FeaturePage {
  const node = el("section", "feature-page participant-account personal-resources"); node.dataset.design = "v2";
  const header = el("header", "page-head"), title = el("div"); title.append(el("h1", "", "个人资源"), note("按需安装插件，管理你的工作账号。")); header.append(title);
  const market = createPluginMarketplace(ctx, {view: "installed", ...options}); node.append(header, market.node); return {...market, node};
}
