import { testRoot } from "./temp";

testRoot();

// Bun.spawn / Bun.spawnSync snapshot the environment the process started with and ignore later writes to
// process.env, so a child would not see the TMPDIR the preload just set (node:child_process does). Default
// their env to the live process.env so executor and `voxloom up` children also create temp files in the
// per-process root.
for (const name of ["spawn", "spawnSync"] as const) {
  const original = Bun[name].bind(Bun) as (...args: unknown[]) => unknown;
  (Bun as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
    const options = (Array.isArray(args[0]) ? args[1] : args[0]) as { env?: unknown } | undefined;
    if (Array.isArray(args[0])) {
      if (options === undefined) args[1] = { env: process.env };
      else if (options.env === undefined) args[1] = { ...options, env: process.env };
    } else if (options && options.env === undefined) args[0] = { ...options, env: process.env };
    return original(...args);
  };
}
