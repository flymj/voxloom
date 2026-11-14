import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AGENT_API_VERSION } from "../agents/api/contract.ts";

/** Local discovery file (design 2026-11-14 D6): where a running server can be reached from this machine. */
export const ENDPOINT_SCHEMA = "voxloom.endpoint.v1";
const ENDPOINT_FILE = "endpoint.json";

export interface EndpointFile {
  schema: typeof ENDPOINT_SCHEMA;
  /** The loopback URL actually listening: what a local client connects to. */
  origin: string;
  /** The canonical origin access keys are bound to (the configured public origin when there is one). */
  audience: string;
  pid: number;
  startedAt: number;
  api: { agent: { major: number; revision: number } };
}

/** The address a local client can connect to for a listener bound to `hostname`: wildcards become loopback. */
export function connectableOrigin(hostname: string, port: number): string {
  const host = hostname === "0.0.0.0" ? "127.0.0.1" : hostname === "::" || hostname === "[::]" ? "[::1]" : hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `http://${host}:${port}`;
}

/** Atomic (temp file + rename), mode 0600, like `console-origin.json`. */
export function writeEndpointFile(root: string, input: { origin: string; audience: string; pid: number; startedAt?: number }): void {
  const path = join(root, ENDPOINT_FILE);
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const body: EndpointFile = {
    schema: ENDPOINT_SCHEMA, origin: input.origin, audience: input.audience, pid: input.pid, startedAt: input.startedAt ?? Date.now(),
    api: { agent: { major: AGENT_API_VERSION.major, revision: AGENT_API_VERSION.revision } },
  };
  const fd = openSync(tmp, "wx", 0o600);
  try { writeSync(fd, `${JSON.stringify(body)}\n`); } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

/** Null for a missing or malformed file, or for a process that is not alive (EPERM counts as alive). */
export function readEndpointFile(root: string): EndpointFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, ENDPOINT_FILE), "utf8")) as Record<string, any>;
    const agent = raw.api?.agent;
    if (raw.schema !== ENDPOINT_SCHEMA || typeof raw.origin !== "string" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0
      || !Number.isFinite(raw.startedAt) || !Number.isSafeInteger(agent?.major) || !Number.isSafeInteger(agent?.revision)) return null;
    const origin = new URL(raw.origin);
    if (origin.protocol !== "http:" || origin.origin !== raw.origin) return null;
    const audience = typeof raw.audience === "string" ? raw.audience : raw.origin;
    try { process.kill(raw.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return null; }
    return { schema: ENDPOINT_SCHEMA, origin: raw.origin, audience, pid: raw.pid, startedAt: raw.startedAt, api: { agent: { major: agent.major, revision: agent.revision } } };
  } catch { return null; }
}

/** Removes the file only when it still names `pid`, so a stopping old process never deletes its successor's file. */
export function removeEndpointFile(root: string, pid: number): void {
  try {
    const raw = JSON.parse(readFileSync(join(root, ENDPOINT_FILE), "utf8")) as { pid?: unknown };
    if (raw.pid !== pid) return;
    unlinkSync(join(root, ENDPOINT_FILE));
  } catch { /* missing or unreadable: nothing of ours to remove */ }
}
