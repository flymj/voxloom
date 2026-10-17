import type { FeatureContext, FeaturePage } from "../types.ts";
import { createPluginMarketplace, type PluginMarketplaceOptions } from "./plugin-marketplace.ts";
/** 工作帐号: one page (spec 6.7). `#personal/accounts/marketplace` and `#personal/accounts/plugins/<id>` are aliases that preselect inside it. */
export function createPersonalResourcesPage(ctx: FeatureContext, options: PluginMarketplaceOptions = {}): FeaturePage {
  return createPluginMarketplace(ctx, options);
}
