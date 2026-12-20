import { createHash } from "node:crypto";
import type { AgentServiceProfile } from "../domain.ts";

/**
 * Persona fields that are the Agent definition (人设). Object key order is not content.
 * Array order inside these fields is content. Revision, timestamps, enablement, models,
 * skills, MCP, limits, workspace, and account-level shared instructions are not part of this digest.
 */
const PROFILE_KEYS = ["portrait", "specialty", "tagline", "intro", "example", "strengths", "whenToCall", "notFor", "examples", "cardFacts"] as const;

export const DEFINITION_FINGERPRINT_RE = /^[a-f0-9]{64}$/u;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** sha256 of 指令/正文 (`instructions`) and 人设 (`serviceProfile`) only. */
export function agentDefinitionFingerprint(agent: { instructions: string; serviceProfile: AgentServiceProfile | Record<string, unknown> }): string {
  const profile = agent.serviceProfile as Record<string, unknown>;
  const snapshot: Record<string, unknown> = {};
  for (const key of PROFILE_KEYS) if (profile[key] !== undefined) snapshot[key] = profile[key];
  return createHash("sha256").update(canonical({ instructions: agent.instructions, serviceProfile: snapshot })).digest("hex");
}

function isProfile(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fingerprint of one owned Agent, or undefined when the list or the definition cannot be read. */
export function fingerprintOwnedAgent(
  agents: ReadonlyArray<{ agentId: string; instructions?: unknown; serviceProfile?: unknown }> | undefined,
  agentId: string,
): string | undefined {
  if (agents === undefined) return undefined;
  const found = agents.find(agent => agent.agentId === agentId);
  if (found === undefined || typeof found.instructions !== "string" || !isProfile(found.serviceProfile)) return undefined;
  return agentDefinitionFingerprint({ instructions: found.instructions, serviceProfile: found.serviceProfile });
}

/**
 * True only when a confirmation froze a definition fingerprint and the live definition no longer matches it,
 * or the owned Agent can no longer be read. No fingerprint, or no owned-Agent reader, is not a change.
 */
export function agentDefinitionDrifted(
  fingerprint: string | undefined,
  read: (() => ReadonlyArray<{ agentId: string; instructions?: unknown; serviceProfile?: unknown }>) | undefined,
  agentId: string,
): boolean {
  if (fingerprint === undefined || read === undefined) return false;
  let agents: ReadonlyArray<{ agentId: string; instructions?: unknown; serviceProfile?: unknown }>;
  try { agents = read(); } catch { return true; }
  const found = agents.find(agent => agent.agentId === agentId);
  if (found === undefined || typeof found.instructions !== "string" || !isProfile(found.serviceProfile)) return true;
  return agentDefinitionFingerprint({ instructions: found.instructions, serviceProfile: found.serviceProfile }) !== fingerprint;
}
