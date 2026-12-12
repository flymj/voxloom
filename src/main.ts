#!/usr/bin/env bun
export {};
// Reserved process roles must never load CLI/configuration/plugin code. Dispatch
// alone grants no isolation or credential readiness; the parent still gates use.
import { NATIVE_CLI_FORWARDER_FLAG } from "./executor/native-cli-contract.ts";
declare const VOXLOOM_BINARY_MODE: string;
const MEMORY_RETRIEVAL_WORKER_FLAG = "--memory-retrieval-worker-v1";
const role = Bun.argv[2] ?? "";
if (role === NATIVE_CLI_FORWARDER_FLAG) {
  await import("./executor/native-cli-forwarder.ts");
  // The forwarder owns its asynchronous socket until exit.
} else if (role === MEMORY_RETRIEVAL_WORKER_FLAG) {
  const { runMemoryRetrievalWorker } = await import("./knowledge/retrieval-worker.ts");
  await runMemoryRetrievalWorker();
  process.exit(0);
} else if (role.startsWith("--runtime-process-")) {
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
  } catch { /* Private process roles do not emit diagnostic files into task directories. */ }
  // A recognized role owns the process and never returns. Any return is invalid.
  process.exit(78);
}

if (role !== NATIVE_CLI_FORWARDER_FLAG && role !== MEMORY_RETRIEVAL_WORKER_FLAG) {
  const { runCli } = await import("./cli.ts");
  const result = await runCli(Bun.argv.slice(2));
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.code;
}
