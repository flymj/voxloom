import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";

/** Carries the operator's `webAccessEnabled` into an account worker, which cannot read the platform settings file. */
export const WEB_ACCESS_DEFAULT_ENV = "VOXLOOM_WEB_ACCESS_DEFAULT";

/**
 * The operator setting, read fresh on every call. The root process reads settings.json; an account worker runs inside a
 * tenant sandbox without the platform file, so it uses the parent's snapshot (the parent restarts a worker whose
 * snapshot no longer matches). A worker without a snapshot fails closed.
 */
export function platformWebAccessEnabled(paths: VoxLoomPaths): boolean {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") return process.env[WEB_ACCESS_DEFAULT_ENV] === "1";
  return readSettings(paths).webAccessEnabled;
}

/** What the parent hands to a worker it starts; an unreadable platform file fails closed. */
export function platformWebAccessSnapshot(platformRoot: string): "1" | "0" {
  try { return readSettings(resolvePaths(platformRoot, {})).webAccessEnabled ? "1" : "0"; } catch { return "0"; }
}
