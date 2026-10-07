import { TargetConnectionResolver, type TargetAdminDependencies } from "./target-credentials.ts";
import { TargetRevisionConflictError } from "./target-registry.ts";

export interface TargetLoginResult {
  targetId: string;
  configVersion: number;
  status: "connected" | "failed" | "timed_out";
  checkedAt: number;
}

/** A fixed login check, rooted in the authenticated account. It never accepts
 * commands or SSH options from the request, and never exposes SSH diagnostics. */
export class TargetLoginTester {
  readonly #resolver: TargetConnectionResolver;
  constructor(dependencies: TargetAdminDependencies) { this.#resolver = new TargetConnectionResolver(dependencies); }

  async test(targetId: string, configVersion: number, signal?: AbortSignal): Promise<TargetLoginResult> {
    let status: TargetLoginResult["status"] = "failed";
    try {
      const c = this.#resolver.resolveConnection(targetId, configVersion);
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const child = Bun.spawn(["/usr/bin/ssh", "-T", "-F", "/dev/null",
        "-o", "BatchMode=yes", "-o", "PreferredAuthentications=publickey",
        "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "IdentityFile=none", "-o", "CertificateFile=none",
        "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
        "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "ControlMaster=no", "-o", "ControlPath=none",
        "-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", `UserKnownHostsFile=${c.knownHostsFile}`,
        "-o", `StrictHostKeyChecking=${c.hostKeyPolicy === "strict" ? "yes" : "accept-new"}`,
        "-o", "UpdateHostKeys=no", "-o", "HashKnownHosts=no",
        "-i", c.identityFile, "-p", String(c.port), "-l", c.user, "--", c.host, "true"],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" } });
      let timedOut = false, overflow = false;
      const stop = () => { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } };
      const timer = setTimeout(() => { timedOut = true; stop(); }, 15_000);
      signal?.addEventListener("abort", stop, { once: true });
      async function discard(stream: ReadableStream<Uint8Array>) {
        const reader = stream.getReader(); let bytes = 0;
        try {
          while (true) {
            const item = await reader.read(); if (item.done) break;
            bytes += item.value.byteLength;
            if (bytes > 65_536) { overflow = true; stop(); await reader.cancel(); break; }
          }
        } finally { reader.releaseLock(); }
      }
      try {
        const [code] = await Promise.all([child.exited, discard(child.stdout), discard(child.stderr)]);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        status = timedOut ? "timed_out" : code === 0 && !overflow ? "connected" : "failed";
      } finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); stop(); }
      // Recheck the version and pin a first-use host key before claiming success.
      this.#resolver.resolveConnection(targetId, configVersion);
    } catch (error) {
      if (error instanceof TargetRevisionConflictError || (error instanceof Error && error.name === "AbortError")) throw error;
      status = "failed";
    }
    return { targetId, configVersion, status, checkedAt: Date.now() };
  }
}
