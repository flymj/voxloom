import { existsSync, readFileSync } from "node:fs";

export interface TaskCardVerdict {
  structuredProgress?: boolean;
  verifiedAt: number;
  connectionId: string;
  templateId: string | null;
  createIdempotent: boolean;
  resumeUpdateByStreamId: boolean;
  terminalRetryOk: boolean;
  isolatesStaleUpdates: boolean;
  maxUpdateChars: number;
  minUpdateIntervalMs: number;
  notes: string;
}
export const TASK_CARD_VERDICT_FIELDS = [
  "verifiedAt", "connectionId", "templateId", "createIdempotent",
  "resumeUpdateByStreamId", "terminalRetryOk", "isolatesStaleUpdates",
  "maxUpdateChars", "minUpdateIntervalMs", "notes",
] as const;
export function parseTaskCardVerdict(raw: unknown): TaskCardVerdict {
  const o = raw as Record<string, unknown>;
  for (const f of TASK_CARD_VERDICT_FIELDS) if (!(f in o)) throw new Error(`verdict_missing_${f}`);
  const num = (k: string) => { const v = o[k]; if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`verdict_bad_${k}`); return v; };
  const boo = (k: string) => { const v = o[k]; if (typeof v !== "boolean") throw new Error(`verdict_bad_${k}`); return v; };
  return {
    verifiedAt: num("verifiedAt"), connectionId: String(o.connectionId),
    templateId: o.templateId === null ? null : String(o.templateId),
    createIdempotent: boo("createIdempotent"), resumeUpdateByStreamId: boo("resumeUpdateByStreamId"),
    terminalRetryOk: boo("terminalRetryOk"), isolatesStaleUpdates: boo("isolatesStaleUpdates"),
    maxUpdateChars: num("maxUpdateChars"), minUpdateIntervalMs: num("minUpdateIntervalMs"),
    notes: String(o.notes),
    ...(o.structuredProgress === undefined ? {} : { structuredProgress: boo("structuredProgress") }),
  };
}
export function loadTaskCardVerdict(path: string): TaskCardVerdict | null {
  if (!existsSync(path)) return null;
  return parseTaskCardVerdict(JSON.parse(readFileSync(path, "utf8")));
}
export interface TaskCardIdentity { connectionId: string; templateId: string | null }

/** E0 evidence belongs to one connection and its effective task-card template. */
export function taskCardVerdictForIdentity(v: TaskCardVerdict | null, identity: TaskCardIdentity): TaskCardVerdict | null {
  return v !== null && identity.templateId !== null && v.connectionId === identity.connectionId && v.templateId === identity.templateId ? v : null;
}

export function taskCardPolicy(v: TaskCardVerdict, identity?: TaskCardIdentity) {
  const matches = identity === undefined || taskCardVerdictForIdentity(v, identity) !== null;
  const streamingEnabled = matches && v.templateId !== null && v.createIdempotent && v.resumeUpdateByStreamId && v.terminalRetryOk;
  return {
    streamingEnabled,
    structuredProgress: streamingEnabled && v.structuredProgress === true,
    isolatesStaleUpdates: streamingEnabled && v.isolatesStaleUpdates,
    maxUpdateChars: v.maxUpdateChars,
    minUpdateIntervalMs: Math.max(1000, v.minUpdateIntervalMs),
  };
}
