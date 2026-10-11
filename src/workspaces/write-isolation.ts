import { accessSync, constants } from "node:fs";

import { accountSandboxEnabled } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import { shellSecretsSealed } from "../config/shell-secrets.ts";

export type WorkspaceSandboxState = "active" | "available" | "unavailable" | "off";

export interface WorkspaceWriteDecision {
  allowed: boolean;
  sandbox: WorkspaceSandboxState;
  /** settings.workspaceWriteWithoutSandbox */
  override: boolean;
  shellSecretsSealed: boolean;
  /** Chinese, one sentence, for UI/CLI. */
  reason: string;
}

function sandboxToolExecutable(): boolean {
  const tool = process.platform === "linux" ? "/usr/bin/bwrap" : process.platform === "darwin" ? "/usr/bin/sandbox-exec" : null;
  if (tool === null) return false;
  try {
    accessSync(tool, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function workspaceSandboxState(env: Readonly<Record<string, string | undefined>> = process.env): WorkspaceSandboxState {
  if (env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE === "1") return "active";
  if (env.VOXLOOM_ACCOUNT_WORKER === "1") return "off";
  let enabled = false;
  try {
    enabled = accountSandboxEnabled(env);
  } catch {
    enabled = false;
  }
  // A non-worker process (operator CLI, the serve root) with the account
  // sandbox switched on launches every account worker inside bwrap /
  // sandbox-exec, so the agent runs it reports on are confined.
  if (enabled) return "active";
  return sandboxToolExecutable() ? "available" : "unavailable";
}

export function workspaceWriteDecision(paths: VoxLoomPaths, env: Readonly<Record<string, string | undefined>> = process.env): WorkspaceWriteDecision {
  const sandbox = workspaceSandboxState(env);
  const override = readSettings(paths).workspaceWriteWithoutSandbox;
  const allowed = sandbox === "active" || override;
  const reason = sandbox === "active"
    ? "沙箱已启用：工作目录可写"
    : override
      ? "已确认无沙箱写入：Agent 命令以当前系统账号权限运行"
      : "未启用沙箱且未确认无沙箱写入：工作目录按只读生效（voxloom config set --workspace-write-without-sandbox true --ack workspace-write-without-sandbox）";
  return { allowed, sandbox, override, shellSecretsSealed: shellSecretsSealed(), reason };
}
