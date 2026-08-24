import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface VoxLoomPaths {
  root: string;
  registryDb: string;
  credentialsFile: string;
  runtimeDataDir: string;
  runtimePackDir: string;
  workspacesDir: string;
  resourceWorkspacesDir: string;
  receiptsDir: string;
}

export function resolvePaths(
  input = process.env.VOXLOOM_DATA_DIR ?? join(homedir(), ".voxloom"),
): VoxLoomPaths {
  const root = isAbsolute(input) ? resolve(input) : resolve(process.cwd(), input);
  return {
    root,
    registryDb: join(root, "registry.sqlite"),
    credentialsFile: join(root, "credentials.json"),
    runtimeDataDir: join(root, "runtime"),
    runtimePackDir: join(root, "runtime-pack"),
    workspacesDir: join(root, "workspaces"),
    resourceWorkspacesDir: join(root, "resource-workspaces"),
    receiptsDir: join(root, "receipts"),
  };
}
