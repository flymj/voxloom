import type { AgentDefinition, ConversationInstallation } from "../../domain.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import type { Registry } from "../../storage/registry.ts";
import { agentWorkspaceStatus } from "../../workspaces/agent-workspaces.ts";
import { workspaceWriteDecision } from "../../workspaces/write-isolation.ts";

export interface WorkbenchWorkspaceDirectory {
  label: string;
  path: string;
  access: "read_write" | "read_only";
  isDefault: boolean;
}

export interface WorkbenchWorkspaceView {
  source: "bindings" | "agent" | "none";
  writeAllowed: boolean;
  sandbox: string;
  reason: string;
  directories: WorkbenchWorkspaceDirectory[];
}

/** Directories in effect for one Workbench conversation: bound repositories win, else the Agent's own directories. */
export function workbenchWorkspaceView(
  registry: Registry,
  paths: VoxLoomPaths | undefined,
  agent: Pick<AgentDefinition, "agentId" | "capabilityPacks" | "workspaceDirectories">,
  installation: Pick<ConversationInstallation, "repositoryBindings" | "codingWorkspaceId"> | null,
): WorkbenchWorkspaceView {
  const bindings = installation?.repositoryBindings ?? [];
  if (installation !== null && (bindings.length > 0 || installation.codingWorkspaceId !== null)) {
    const directories: WorkbenchWorkspaceDirectory[] = bindings.length > 0
      ? bindings.map((binding) => {
        const workspace = registry.getCodingWorkspace(binding.codingWorkspaceId);
        return {
          label: workspace?.displayName ?? "工作区",
          path: workspace?.rootPath ?? "",
          access: binding.accessMode === "controlled_write" ? "read_write" as const : "read_only" as const,
          isDefault: binding.isDefault,
        };
      })
      : [(() => {
        const workspace = registry.getCodingWorkspace(installation.codingWorkspaceId!);
        return { label: workspace?.displayName ?? "工作区", path: workspace?.rootPath ?? "", access: "read_write" as const, isDefault: true };
      })()];
    return { source: "bindings", writeAllowed: true, sandbox: "", reason: "", directories };
  }
  if (agent.capabilityPacks.includes("coding") && paths !== undefined) {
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
