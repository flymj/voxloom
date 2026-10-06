import { existsSync, readFileSync } from "node:fs";

export interface TaskCardVerdict {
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
  };
}
export function loadTaskCardVerdict(path: string): TaskCardVerdict | null {
  if (!existsSync(path)) return null;
  return parseTaskCardVerdict(JSON.parse(readFileSync(path, "utf8")));
}
export function taskCardPolicy(v: TaskCardVerdict) {
  return {
    streamingEnabled: v.templateId !== null && v.createIdempotent && v.resumeUpdateByStreamId && v.terminalRetryOk,
    isolatesStaleUpdates: v.isolatesStaleUpdates,
    maxUpdateChars: v.maxUpdateChars,
    minUpdateIntervalMs: Math.max(1000, v.minUpdateIntervalMs),
  };
}
