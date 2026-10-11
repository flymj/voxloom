import type { FeatureContext, FeaturePage } from "../types.ts";
import { createPluginMarketplace } from "./plugin-marketplace.ts";
export interface WorkingAccountsOptions { pollMs?: number; now?: () => number }
/** Compatibility factory: the personal catalog is now generic and owner scoped. */
export function createWorkingAccounts(ctx: FeatureContext, available = () => true, options: WorkingAccountsOptions = {}): FeaturePage {
  const page = createPluginMarketplace(ctx, {view: "installed", ...options});
  return {...page, async refresh() { if (available()) await page.refresh(); }};
}
