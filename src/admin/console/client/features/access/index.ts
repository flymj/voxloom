import type { FeatureContext, FeaturePage } from "../types.ts";
import { createAccountsPage } from "../accounts/index.ts";
import { createGroupsPage } from "../groups/index.ts";
import { createAgentCatalogPage } from "./catalog.ts";

export type AccessView = "accounts" | "groups" | "agents";
/** 用户与授权: composed from the accounts and groups pages (which carry the grant editors) and the read-only Agent catalog. */
export function createAccessPage(ctx: FeatureContext, view: AccessView | string): FeaturePage {
  switch (view) {
    case "groups": return createGroupsPage(ctx);
    case "agents": return createAgentCatalogPage(ctx);
    default: return createAccountsPage(ctx);
  }
}
