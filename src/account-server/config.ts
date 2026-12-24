// What makes this voxloom an account server: `control/server.json`. The person who runs it writes it once with
// `voxloom account-server`; every host mode reads it when it starts. `serverId` belongs to the data, not to the address:
// it stays when the data moves to another computer, and clients recognise the server by it.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isLanHost, plainHttpAllowed } from "./lan.ts";

// Not 47822: Flybots listens there to share Agents.
export const DEFAULT_ACCOUNT_SERVER_PORT = 47_825;
const configSchema = z.object({
  v: z.literal(1),
  serverId: z.string().uuid(),
  name: z.string().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u),
  /** The address people sign in at. Null: not open to other computers. */
  publicOrigin: z.string().refine((value) => accountServerOrigin(value) === value).nullable(),
  /** On loopback, where TLS ends in the reverse proxy or tunnel in front of it. With {@link lanHost} other computers reach it directly. */
  port: z.number().int().min(1).max(65_535),
  /** Who may make an account here: nobody, or people with an invitation code. Voxloom's own web registration is a separate setting. */
  registration: z.enum(["closed", "code"]),
}).strict();
export type AccountServerConfig = z.output<typeof configSchema>;

/** The canonical origin, or null: https, or plain http on the computer itself or in the internal network. */
export function accountServerOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || value.endsWith("?") || value.endsWith("#")) return null;
    return url.protocol === "https:" || (url.protocol === "http:" && plainHttpAllowed(url.hostname)) ? url.origin : null;
  } catch { return null; }
}

/** The host other computers reach the port at with plain http, without anything in front; null when a proxy or tunnel is expected on this computer. */
export function lanHost(config: { publicOrigin: string | null; port: number }): string | null {
  if (config.publicOrigin === null) return null;
  const url = new URL(config.publicOrigin);
  return url.protocol === "http:" && isLanHost(url.hostname) && Number(url.port || 80) === config.port ? url.hostname.replace(/^\[|\]$/gu, "") : null;
}

const file = (root: string): string => join(resolve(root), "control", "server.json");

/** Null when there is none. A file that cannot be read is an error: guessing would give the data a new identity. */
export function readAccountServer(root: string): AccountServerConfig | null {
  let text: string;
  try { text = readFileSync(file(root), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try { return configSchema.parse(JSON.parse(text)); } catch { throw new Error(`${file(root)} is not a valid account server file; restore it from a backup`); }
}

export function writeAccountServer(root: string, change: Partial<Omit<AccountServerConfig, "v" | "serverId">>): AccountServerConfig {
  const now = readAccountServer(root) ?? { v: 1 as const, serverId: randomUUID(), name: hostname().slice(0, 80) || "voxloom", publicOrigin: null, port: DEFAULT_ACCOUNT_SERVER_PORT, registration: "closed" as const };
  const next = configSchema.parse({ ...now, ...change });
  mkdirSync(join(resolve(root), "control"), { recursive: true, mode: 0o700 });
  const temp = `${file(root)}.${randomBytes(6).toString("hex")}.tmp`;
  try { writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 }); renameSync(temp, file(root)); }
  catch (error) { try { unlinkSync(temp); } catch { /* not created */ } throw error; }
  return next;
}
