import { testRoot } from "./temp";

testRoot();

// Bun.spawn / Bun.spawnSync snapshot the environment the process started with and ignore later writes to
// process.env, so a child would not see the TMPDIR the preload just set (node:child_process does). Default
// their env to the live process.env so executor and `voxloom up` children also create temp files in the
// per-process root. A child given an explicit env (the executor fixtures pass only PATH and HOME) gets TMPDIR
// added when it names none: such a child otherwise writes its temp files, and the Runtime pack the executor
// materializes under tmpdir(), straight into /tmp, where a killed child leaves them behind.
for (const name of ["spawn", "spawnSync"] as const) {
  const original = Bun[name].bind(Bun) as (...args: unknown[]) => unknown;
  const withEnv = (options: Record<string, unknown> | undefined): Record<string, unknown> => {
    const env = options?.env;
    if (env === undefined) return { ...options, env: process.env };
    if (env === null || typeof env !== "object" || Object.hasOwn(env, "TMPDIR") || process.env.TMPDIR === undefined) return options!;
    return { ...options, env: { ...(env as Record<string, string>), TMPDIR: process.env.TMPDIR } };
  };
  (Bun as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
    if (Array.isArray(args[0])) args[1] = withEnv(args[1] as Record<string, unknown> | undefined);
    else if (args[0] !== null && typeof args[0] === "object") args[0] = withEnv(args[0] as Record<string, unknown>);
    return original(...args);
  };
}
