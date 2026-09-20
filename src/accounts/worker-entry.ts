import type { VoxLoomPaths } from "../config/paths.ts";
import type { AccountWorkerKind } from "./tenant-layout.ts";

export async function runAccountWorker(paths: VoxLoomPaths, kind: AccountWorkerKind): Promise<void> {
  if (typeof process.send !== "function" || !process.connected) {
    throw new Error("account-worker requires parent IPC");
  }
  const stopped = Promise.withResolvers<void>();
  let stopping = false;
  let exitCode = 0;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let close: (() => Promise<void>) | null = null;
  const requestStop = () => {
    if (stopping) return;
    stopping = true;
    // Parent loss during startup or a stuck runtime shutdown must still terminate this leaf.
    deadline = setTimeout(() => process.exit(exitCode), 1_500);
    stopped.resolve();
  };
  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);
  process.once("disconnect", requestStop);
  try {
    let origin: string;
    let token: string;
    if (kind === "console") {
      const { startAdminConsole } = await import("../admin/console-server.ts");
      const host = await startAdminConsole({ paths, port: 0, hostname: "127.0.0.1", accountWorker: true });
      close = () => host.stop();
      origin = host.origin;
      token = host.token;
    } else if (kind === "serve") {
      const { AppHost } = await import("../app.ts");
      const host = await AppHost.start(paths, {
        accountWorker: true,
        chatWorker: process.env.VOXLOOM_CHAT_WORKER === "1",
        workbench: { hostname: "127.0.0.1", port: 0, autoCreate: true },
      });
      close = () => host.close();
      if (!host.workbenchOpenUrl) throw new Error("Account workbench is unavailable");
      const url = new URL(host.workbenchOpenUrl);
      origin = url.origin;
      token = new URLSearchParams(url.hash.slice(1)).get("token") ?? "";
    } else {
      throw new Error("Invalid account worker kind");
    }
    // Readiness is private IPC only; never print the open URL, token, or raw startup errors.
    if (!stopping && process.connected) process.send({ type: "ready", origin, token });
    else requestStop();
    await stopped.promise;
  } catch {
    exitCode = 1;
  } finally {
    requestStop();
    try { await close?.(); } catch { exitCode = 1; }
    process.removeListener("SIGTERM", requestStop);
    process.removeListener("SIGINT", requestStop);
    process.removeListener("disconnect", requestStop);
    if (deadline !== null) clearTimeout(deadline);
    // A leaf owns its process, so leaked runtime handles cannot keep an orphan alive.
    process.exit(exitCode);
  }
}
