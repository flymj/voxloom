import { readFileSync } from "node:fs";
import { featureEnabled } from "../config/features.ts";

export interface PersonalA2aIngress {
  origin: string;
  hostname: string;
  port: number;
  tls: { cert: Buffer; key: Buffer };
}

export function personalA2aIngress(env: Record<string, string | undefined>): PersonalA2aIngress | undefined {
  const address = env.VOXLOOM_PERSONAL_A2A_ORIGIN;
  if (address === undefined || !featureEnabled("a2a")) return undefined;
  const url = new URL(address);
  if (url.protocol !== "https:" || url.origin !== address || url.hostname === "0.0.0.0" || url.port === "") {
    throw new Error("The personal A2A origin must be an HTTPS origin with a listening port.");
  }
  const cert = env.VOXLOOM_PERSONAL_A2A_CERT;
  const key = env.VOXLOOM_PERSONAL_A2A_KEY;
  if (cert === undefined || key === undefined) throw new Error("The personal A2A listener needs its TLS certificate and key.");
  const hostname = url.hostname === "127.0.0.1" ? url.hostname : "0.0.0.0";
  return { origin: url.origin, hostname, port: Number(url.port), tls: { cert: readFileSync(cert), key: readFileSync(key) } };
}

export function personalSshA2aIngress(env: Record<string, string | undefined>): PersonalA2aIngress | undefined {
  const address = env.VOXLOOM_PERSONAL_SSH_A2A_ORIGIN;
  if (address === undefined || !featureEnabled("a2a")) return undefined;
  if (new URL(address).hostname !== "127.0.0.1") throw new Error("The SSH A2A listener requires an IPv4 loopback origin.");
  return personalA2aIngress({ ...env, VOXLOOM_PERSONAL_A2A_ORIGIN: address,
    VOXLOOM_PERSONAL_A2A_CERT: env.VOXLOOM_PERSONAL_SSH_A2A_CERT ?? env.VOXLOOM_PERSONAL_A2A_CERT,
    VOXLOOM_PERSONAL_A2A_KEY: env.VOXLOOM_PERSONAL_SSH_A2A_KEY ?? env.VOXLOOM_PERSONAL_A2A_KEY,
  });
}

/** A TLS listener for a multi-account Console or the existing single-owner mode. */
export type ConsoleA2aIngress = PersonalA2aIngress & { ownerId?: string };

export function consoleA2aIngress(env: Record<string, string | undefined>, hostname: string): ConsoleA2aIngress | undefined {
  const ingress = personalA2aIngress(env);
  if (ingress === undefined) return undefined;
  const ownerId = env.VOXLOOM_PERSONAL_A2A_OWNER;
  if (env.VOXLOOM_CONSOLE_A2A_SHARED === "1") {
    if (ownerId !== undefined) throw new Error("A shared A2A listener cannot specify a single owner.");
    return ingress;
  }
  if (hostname !== "127.0.0.1" || ownerId === undefined || ownerId.trim() === "" || ownerId.length > 128) {
    throw new Error("A standalone Console A2A listener requires a loopback Console and an explicit owner account.");
  }
  return { ...ingress, ownerId };
}
