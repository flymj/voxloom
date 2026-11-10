import {createHash} from "node:crypto";
import {z} from "zod";
import {GrantItemSchema,itemsProblem} from "../../../grants/model.ts";
import {fail} from "../control-validation.ts";
import {twinKnowledgeRefsSchema} from "./knowledge-selection.ts";
import type {TwinShareSelection,TwinShareScope} from "./model.ts";

const level = z.enum(["read", "write", "high"]);
const knowledgeSchema = z.object({
  items: twinKnowledgeRefsSchema,
  mode: z.enum(["subset", "follow_twin"]).optional(),
}).strict().refine(value => value.mode !== "follow_twin" || value.items.length === 0);
const scopeSchema = z.object({
  plugins: z.array(z.object({ pluginId: z.string().min(1).max(128), confirmedLevel: level, requestedLevel: level.optional() }).strict()).max(256),
  mcp: z.array(z.object({ serverId: z.string().min(1).max(128), fingerprint: z.string().min(1).max(256), confirmedAt: z.number().int().nonnegative().optional(), tools: z.array(z.object({ name: z.string().min(1).max(256), level, requestedLevel: level, confirmedLevel: level }).strict()).max(256) }).strict()).max(256),
  confirmations: z.array(z.object({ item: z.string().min(1).max(512), level, confirmedBy: z.object({ kind: z.enum(["account", "operator"]), id: z.string().optional() }).strict(), confirmedAt: z.number().int().nonnegative(), fingerprint: z.string().max(256) }).strict()).max(512),
  skills: z.object({ items: z.array(GrantItemSchema).max(256), maxLevel: level }).strict(),
  knowledge: knowledgeSchema.optional(),
}).strict();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export function normalizeTwinShareScope(input: TwinShareSelection): TwinShareScope {
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success || itemsProblem("skill", parsed.data.skills.items)) fail("INVALID_INPUT");
  const selection = JSON.parse(JSON.stringify(parsed.data)) as TwinShareSelection;
  return { ...selection, fingerprint: createHash("sha256").update(canonical(selection)).digest("hex") };
}
