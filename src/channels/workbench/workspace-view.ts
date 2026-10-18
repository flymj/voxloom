import type { AgentDefinition } from "../../domain.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { agentWorkspaceStatus } from "../../workspaces/agent-workspaces.ts";
import { workspaceWriteDecision } from "../../workspaces/write-isolation.ts";

export interface WorkbenchWorkspaceDirectory {
  label: string;
  path: string;
  access: "read_write" | "read_only";
  isDefault: boolean;
}

export interface WorkbenchWorkspaceView {
  source: "agent" | "none";
  writeAllowed: boolean;
  sandbox: string;
  reason: string;
  directories: WorkbenchWorkspaceDirectory[];
}

/** Directories in effect for one Workbench conversation: the Agent's own working directories (repositories are checkouts inside them). */
export function workbenchWorkspaceView(
  paths: VoxLoomPaths | undefined,
  agent: Pick<AgentDefinition, "agentId" | "workspaceDirectories">,
): WorkbenchWorkspaceView {
  if (paths !== undefined) {
    const status = agentWorkspaceStatus(paths, agent, workspaceWriteDecision(paths));
    return {
      source: "agent",
      writeAllowed: status.writeAllowed,
      sandbox: status.sandbox,
      reason: status.reason,
      directories: status.directories.map((directory) => ({
        label: directory.label, path: directory.path, access: directory.effectiveAccess, isDefault: directory.isDefault,
      })),
    };
  }
  return { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] };
}
