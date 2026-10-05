#!/usr/bin/env bun
export {};
// Reserved process roles must never load CLI/configuration/plugin code. Dispatch
// alone grants no isolation or credential readiness; the parent still gates use.
const role = Bun.argv[2] ?? "";
if (role.startsWith("--runtime-process-")) {
  try {
    if (role === "--runtime-process-personal-worker-v1") {
      if (Bun.argv.length !== 3) process.exit(78);
      const { openPersonalWorkerConsumer } = await import("@aerie/agent-core/personal-worker-consumer");
      const channel = openPersonalWorkerConsumer();
      try {
        const { runPersonalRuntimeWorker } = await import("./accounts/personal-tools/runtime-worker.ts");
        process.exit(await runPersonalRuntimeWorker(channel));
      } finally { channel.close(); }
    }
    const { runProcessSupervisionRole } = await import("@aerie/agent-core/process-supervision");
    await runProcessSupervisionRole(role);
  } catch { /* Do not disclose loader/configuration errors through private roles. */ }
  // A recognized role owns the process and never returns. Any return is invalid.
  process.exit(78);
}

const { runCli } = await import("./cli.ts");
const result = await runCli(Bun.argv.slice(2));
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
if (result.stderr) process.stderr.write(`${result.stderr}\n`);
process.exitCode = result.code;
