import { readFileSync } from "node:fs";
import { featureEnabled } from "../config/features.ts";

export interface PersonalA2aIngress {
  origin: string;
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
  return { origin: url.origin, port: Number(url.port), tls: { cert: readFileSync(cert), key: readFileSync(key) } };
}
