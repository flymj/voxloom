import type { VoxLoomPaths } from "./paths.ts";
import { readSettings } from "./settings.ts";

/** Set to `disabled` by a parent process on every account worker it spawns. */
export const LOCAL_EXECUTION_ENV = "VOXLOOM_LOCAL_EXECUTION";

export const LOCAL_EXECUTION_DISABLED_NOTICE = "此实例已开启多人私有任务模式，管理员账号下不执行编码任务。";

/**
 * Whether model-controlled writes and commands are forbidden in this process (design §6A.2).
 * Evaluate once at process start. An account worker opens a tenant root and cannot see the
 * platform settings, so it trusts only the value its parent exported; a root process reads
 * the platform settings.
 */
export function resolveLocalExecution(
  paths: VoxLoomPaths,
  env: Readonly<Record<string, string | undefined>>,
): { disabled: boolean } {
  if (env.VOXLOOM_ACCOUNT_WORKER === "1") return { disabled: env[LOCAL_EXECUTION_ENV] === "disabled" };
  return { disabled: readSettings(paths).isolation.localExecution === "disabled" };
}
