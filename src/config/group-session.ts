// Operator switch for how a group conversation maps onto Runtime sessions.
// `shared`: one installation-level session; members' Runs run in parallel inside it.
// `per_sender`: the earlier layout, one session per sender (the rollback position).
// Not an Agent or installation field: it is a deployment decision read from the environment.

export type GroupSessionMode = "shared" | "per_sender";

/** Parallel Runs per shared group session (design 14.3 D3). */
export const GROUP_SESSION_MAX_PARALLEL_RUNS = 4;

export function groupSessionMode(env: Record<string, string | undefined> = process.env): GroupSessionMode {
  const raw = env["VOXLOOM_GROUP_SESSION_MODE"]?.trim();
  if (raw === undefined || raw === "" || raw === "shared") return "shared";
  if (raw === "per_sender") return "per_sender";
  throw new Error(`unknown VOXLOOM_GROUP_SESSION_MODE: ${raw} (expected shared or per_sender)`);
}
