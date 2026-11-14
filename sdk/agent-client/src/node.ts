// The only module of this package that uses Node APIs (Bun, Node >= 20 and Electron's main process).
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAgentClient } from "./client.ts";
import { checkCompatible } from "./run.ts";
import type { AgentBackend } from "./types.ts";

export const ENDPOINT_SCHEMA = "voxloom.endpoint.v1";

export interface Endpoint {
  /** The loopback address to connect to. */
  origin: string;
  /** The origin access keys are bound to; stored login profiles are keyed by it. Falls back to `origin`. */
  audience: string;
  pid: number;
  startedAt: number;
  api: { agent: { major: number; revision: number } };
}

const dataDirOf = (dataDir: string | undefined): string => dataDir ?? process.env.VOXLOOM_DATA_DIR ?? join(homedir(), ".voxloom");

/** Reads `<dataDir>/endpoint.json`; null when no server is running there (missing, malformed or dead pid). */
export function readEndpoint(options: { dataDir?: string } = {}): Endpoint | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDirOf(options.dataDir), "endpoint.json"), "utf8")) as Record<string, any>;
    const agent = raw.api?.agent;
    if (raw.schema !== ENDPOINT_SCHEMA || typeof raw.origin !== "string" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0
      || !Number.isFinite(raw.startedAt) || !Number.isSafeInteger(agent?.major) || !Number.isSafeInteger(agent?.revision)) return null;
    try { process.kill(raw.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return null; }
    return { origin: raw.origin, audience: typeof raw.audience === "string" ? raw.audience : raw.origin, pid: raw.pid, startedAt: raw.startedAt,
      api: { agent: { major: agent.major, revision: agent.revision } } };
  } catch { return null; }
}

/** How long `<bin> endpoint` may take before the lookup is abandoned. */
export const TOKEN_LOOKUP_TIMEOUT_MS = 10_000;

/** What the CLI child needs and nothing else: no ambient token or unrelated secret is inherited. */
function childEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "VOXLOOM_DATA_DIR"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") environment[name] = value;
  }
  return environment;
}

/** Bounded, with a minimal environment; the CLI's own output is never repeated in an error (it may name paths or accounts). */
function tokenFromCli(bin: string, dataDir: string | undefined, timeoutMs: number): Promise<string> {
  const args = [...(dataDir === undefined ? [] : ["--data-dir", dataDir]), "endpoint", "--json", "--with-token"];
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: "utf8", maxBuffer: 1 << 20, timeout: timeoutMs, killSignal: "SIGKILL", env: childEnvironment() }, (error, stdout) => {
      if (error) {
        const failure = error as unknown as { killed?: boolean; code?: string | number };
        reject(new Error(failure.code === "ENOENT" ? "The voxloom command was not found."
          : failure.killed === true ? "The voxloom command did not answer in time."
          : failure.code === 5 ? "No saved VoxLoom login was found for the running server; run `voxloom up` or `voxloom login` first."
          : "The voxloom command could not report the local login."));
        return;
      }
      try {
        const token = (JSON.parse(stdout) as { token?: unknown }).token;
        if (typeof token === "string" && token !== "") { resolve(token); return; }
      } catch { /* fall through */ }
      reject(new Error("The voxloom command did not return a key; run `voxloom up` or `voxloom login` first."));
    });
  });
}

/**
 * Finds the running local VoxLoom and returns a client for it. Token: the argument, else `$VOXLOOM_TOKEN`, else the one
 * `<bin> endpoint --json --with-token` prints for the saved login (bounded by `timeoutMs`, run with a minimal environment).
 * Verifies the API major before returning.
 */
export async function connect(options: { dataDir?: string; token?: string; bin?: string; timeoutMs?: number } = {}): Promise<AgentBackend> {
  const endpoint = readEndpoint(options.dataDir === undefined ? {} : { dataDir: options.dataDir });
  if (endpoint === null) throw new Error("No running VoxLoom was found. Start it, or pass --data-dir/VOXLOOM_DATA_DIR of the one to use.");
  const token = options.token ?? (process.env.VOXLOOM_TOKEN?.trim() || undefined) ?? await tokenFromCli(options.bin ?? "voxloom", options.dataDir, options.timeoutMs ?? TOKEN_LOOKUP_TIMEOUT_MS);
  const client = createAgentClient({ origin: endpoint.origin, token });
  const compatible = checkCompatible(await client.meta());
  if (!compatible.ok) throw new Error(compatible.reason);
  return client;
}
