import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";

/** Host-only lookup of persisted coding records. Historical ownership does not grant execution or delivery authority. */
export function persistedCodingStore(
  registry: Pick<Registry, "getInstallation" | "listInstallationWorkspaces">,
  workspaces: Pick<WorkspaceManager, "open">,
  installationId: string,
  contains: (store: WorkspaceStore) => boolean,
): WorkspaceStore | null {
  const installation = registry.getInstallation(installationId);
  if (installation === null) return null;
  const current = workspaces.open(installation);
  if (contains(current)) return current;
  for (const identity of registry.listInstallationWorkspaces(installationId)) {
    if (identity.workspaceId === installation.workspaceId) continue;
    const archived = workspaces.open(identity);
    if (contains(archived)) return archived;
  }
  return null;
}
