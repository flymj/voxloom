import { existsSync } from "node:fs";
import { join } from "node:path";
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { Registry } from "../storage/registry.ts";

export function openTenantRegistry(paths: VoxLoomPaths, accountId: string): { registry: Registry | null; reason: string | null } {
  let file: string | null;
  try { file = tenantRegistryFile(paths, accountId); } catch { return { registry: null, reason: "registry_unsafe" }; }
  if (file === null) {
    // No registry yet means nothing to report; a file that exists but cannot be used is unknown.
    try { return existsSync(join(paths.root, "users", accountId, "registry.sqlite")) ? { registry: null, reason: "registry_unsafe" } : { registry: null, reason: null }; }
    catch { return { registry: null, reason: "registry_unsafe" }; }
  }
  const registry = Registry.openReadOnly(file);
  return registry === null ? { registry: null, reason: "registry_unreadable" } : { registry, reason: null };
}
