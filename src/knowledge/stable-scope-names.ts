import { createHash } from "node:crypto";

// Names of the run-scoped Runtime servers a task holds, derived from the task id so that re-preparing the scopes of the SAME task
// (a parked question answered after a Console restart) yields the names the Runtime run froze. Only names are derived: every
// listener URL and bearer is fresh per preparation and is never stored. A task id is not secret; these names carry no credential.

const digest = (label: string, taskId: string): string => createHash("sha256").update(`voxloom:${label}:${taskId}`).digest("hex");

/** `knowloom-scope-<36 hex>`: the knowledge scope server of one task. */
export function stableScopeServerId(taskId: string): string {
  return `knowloom-scope-${digest("scope-server", taskId).slice(0, 36)}`;
}

/** 24 hex: the `mount` key of one task's MCP grant (`mcp-mount-<key>`). */
export function stableMountKey(taskId: string): string {
  return digest("mcp-mount", taskId).slice(0, 24);
}
