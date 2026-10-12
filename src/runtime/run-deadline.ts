/** No configured run limit means no wall-clock deadline. A child may still inherit a finite parent deadline. */
export function runDeadline(maxWallSeconds: number | null, cap: number | null = null, now = Date.now()): number | null {
  const own = maxWallSeconds === null ? null : now + maxWallSeconds * 1000;
  return own === null ? cap : cap === null ? own : Math.min(own, cap);
}

/** The current Runtime personal-tools hook requires a safe integer, even though its backend supports no deadline. */
export function personalToolsDeadline(deadlineAt: number | null): number {
  return deadlineAt ?? Number.MAX_SAFE_INTEGER;
}

/** An absent deadline adds no timer; finite deadlines re-arm safely beyond the platform timer range. */
export function deadlineSignal(deadlineAt: number | null): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (deadlineAt === null) return;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) { controller.abort(); return; }
    timer = setTimeout(arm, Math.min(remaining, 2_147_483_647));
    timer.unref?.();
  };
  arm();
  return { signal: controller.signal, dispose() { clearTimeout(timer); } };
}
