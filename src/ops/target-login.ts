import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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
  constructor(readonly dependencies: TargetAdminDependencies) { this.#resolver = new TargetConnectionResolver(dependencies); }

  #file(targetId: string, configVersion: number): string {
    const key = createHash("sha256").update(JSON.stringify([targetId, configVersion])).digest("hex");
    return join(this.dependencies.paths.root, "control", "machine-logins", key + ".json");
  }

  list(): TargetLoginResult[] {
    const results: TargetLoginResult[] = [];
    for (const target of this.dependencies.registry.listTargets()) {
      if (target.retiredAt !== null || !target.enabled) continue;
      try {
        const value = JSON.parse(readFileSync(this.#file(target.targetId, target.configVersion), "utf8"));
        if (value.targetId !== target.targetId || value.configVersion !== target.configVersion ||
            !["connected", "failed", "timed_out"].includes(value.status) || !Number.isSafeInteger(value.checkedAt) || value.checkedAt < 0) continue;
        results.push({ targetId: value.targetId, configVersion: value.configVersion, status: value.status, checkedAt: value.checkedAt });
      } catch { /* Missing or invalid receipts cannot claim successful login. */ }
    }
    return results;
  }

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
    const result = { targetId, configVersion, status, checkedAt: Date.now() };
    const file = this.#file(targetId, configVersion), temporary = file + "." + randomUUID();
    mkdirSync(join(this.dependencies.paths.root, "control", "machine-logins"), { recursive: true, mode: 0o700 });
    try { writeFileSync(temporary, JSON.stringify(result), { mode: 0o600 }); renameSync(temporary, file); }
    finally { rmSync(temporary, { force: true }); }
    return result;
  }
}
