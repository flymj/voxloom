import {
  WorkspaceIdentityMismatchError,
  WorkspaceStore,
} from "./workspace-store.ts";

export interface InstallationWorkspaceIdentity {
  workspaceId: string;
  installationId: string;
}

export class WorkspaceManager {
  readonly #workspacesDir: string;
  readonly #stores = new Map<string, WorkspaceStore>();

  constructor(workspacesDir: string) {
    if (workspacesDir.trim() === "") throw new Error("workspaces directory is required");
    this.#workspacesDir = workspacesDir;
  }

  open(identity: InstallationWorkspaceIdentity): WorkspaceStore {
    const existing = this.#stores.get(identity.workspaceId);
    if (existing !== undefined) {
      if (existing.identity().installationId !== identity.installationId) {
        throw new WorkspaceIdentityMismatchError(
          "workspace is already owned by another installation",
        );
      }
      return existing;
    }
    const store = WorkspaceStore.open({
      workspacesDir: this.#workspacesDir,
      workspaceId: identity.workspaceId,
      installationId: identity.installationId,
    });
    this.#stores.set(identity.workspaceId, store);
    return store;
  }

  close(): void {
    for (const store of this.#stores.values()) store.close();
    this.#stores.clear();
  }
}
