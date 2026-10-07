#!/usr/bin/env bun
export {};
// Reserved process roles must never load CLI/configuration/plugin code. Dispatch
// alone grants no isolation or credential readiness; the parent still gates use.
declare const VOXLOOM_BINARY_MODE: string;
const role = Bun.argv[2] ?? "";
if (role.startsWith("--runtime-process-")) {
  const mode = typeof VOXLOOM_BINARY_MODE === "string" ? VOXLOOM_BINARY_MODE : "source";
  if (mode !== "source" && mode !== "compiled") process.exit(78);
  try {
    if (role === "--runtime-process-personal-worker-v1") {
      if (Bun.argv.length !== 3) process.exit(78);
      const { openPersonalWorkerConsumer } = mode === "compiled"
        ? await import("@aerie/agent-core/personal-worker-consumer")
        : await import("../node_modules/@aerie/agent-core/src/agent-run/process-personal-worker-consumer.ts");
      const channel = openPersonalWorkerConsumer();
      try {
        const { runPersonalRuntimeWorker } = await import("./accounts/personal-tools/runtime-worker.ts");
        process.exit(await runPersonalRuntimeWorker(channel));
      } finally { channel.close(); }
    }
    const { runProcessSupervisionRole } = mode === "compiled"
      ? await import("@aerie/agent-core/process-supervision")
      : await import("../node_modules/@aerie/agent-core/src/agent-run/process-supervision.ts");
    await runProcessSupervisionRole(role);
  } catch (error) { /* Do not disclose loader/configuration errors through private roles. */
    try { const { appendFileSync } = await import("node:fs"); const { join } = await import("node:path"); appendFileSync(join(process.cwd(), "role-diag.log"), `${role}: ${String((error as Error)?.stack ?? error).slice(0, 800)}\n`); } catch {}
  }
  // A recognized role owns the process and never returns. Any return is invalid.
  process.exit(78);
}

const { runCli } = await import("./cli.ts");
const result = await runCli(Bun.argv.slice(2));
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
if (result.stderr) process.stderr.write(`${result.stderr}\n`);
process.exitCode = result.code;
