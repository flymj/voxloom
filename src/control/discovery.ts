/**
 * Search, then invoke (design D6): how a model (or an app) finds a catalog tool it has no operation for, and what the app is told about
 * the tools it may call as Changes. Pure functions over the catalog; the call itself always goes through the same port path.
 */
import { CONTROL_AREAS, invocableTools, type ControlArea, type ControlToolSpec, type OwnerField } from "./catalog.ts";
import { CHANGE_UPDATE_AGENT_KEYS } from "./change-tools.ts";

export const SEARCH_MAX_RESULTS = 8;
export const SEARCH_QUERY_MAX_CHARS = 200;
/** The schemas in one search answer stay under this many bytes; later hits are listed by name and description only. */
const SEARCH_SCHEMA_BUDGET_BYTES = 30_000;

export type ToolTier = "read" | "direct" | "confirm";
export interface ToolView {
  name: string;
  description: string;
  area: ControlArea;
  scope: "account" | "operator";
  tier: ToolTier;
  /** How a change is taken back: an inverse call, the owner's approval first, or none needed because it only creates. Null for a read. */
  undo: "inverse" | "confirm" | "create" | null;
  /** Calls of this tool that need the owner's approval although its tier is direct. */
  confirmFor?: string;
  /** What the owner supplies in the approval form; never an argument. */
  fields: Array<{ name: string; label: string; secret: true; kind?: "file" }>;
  inputSchema: ControlToolSpec["inputSchema"];
}

export function toolTier(spec: ControlToolSpec): ToolTier {
  if (spec.effect === "read") return "read";
  if (spec.fields !== undefined && spec.fields.length > 0) return "confirm";
  return spec.reversal?.kind === "confirm" && spec.reversal.confirmFor === undefined ? "confirm" : "direct";
}

const fieldViews = (fields: readonly OwnerField[] | undefined): ToolView["fields"] => (fields ?? []).map(field => ({ name: field.name, label: field.label, secret: true as const, ...(field.kind === "file" ? { kind: "file" as const } : {}) }));

/** The schema an app is offered for a Change: `update_agent` through a Change takes fewer keys than the catalog's schema lists. */
function schemaFor(spec: ControlToolSpec, forChange: boolean): ControlToolSpec["inputSchema"] {
  if (!forChange || spec.name !== "update_agent") return spec.inputSchema;
  return { ...spec.inputSchema, properties: Object.fromEntries(Object.entries(spec.inputSchema.properties).filter(([key]) => CHANGE_UPDATE_AGENT_KEYS.has(key))) };
}

export function toolView(spec: ControlToolSpec, forChange = false): ToolView {
  const reversal = spec.reversal;
  return {
    name: spec.name, description: spec.description, area: spec.area!, scope: spec.scope, tier: toolTier(spec),
    undo: spec.effect === "read" || reversal === undefined ? null : reversal.kind,
    ...(reversal?.confirmFor === undefined ? {} : { confirmFor: reversal.confirmFor }),
    fields: fieldViews(spec.fields), inputSchema: schemaFor(spec, forChange),
  };
}

/** The tools a principal may call at all: operator tools only for an operator account. */
export const callableTools = (operator: boolean): ControlToolSpec[] => invocableTools().filter(spec => spec.scope === "account" || operator);

const tokens = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(token => token.length > 0);

/** Deterministic rank: whole-token matches in the name count most, then the area, then the description; ties by name. */
function score(spec: ControlToolSpec, words: readonly string[]): number {
  const name = new Set(tokens(spec.name));
  const area = new Set(tokens(spec.area ?? ""));
  const description = new Set(tokens(spec.description));
  let total = 0;
  for (const word of words) {
    if (name.has(word)) total += 6;
    else if ([...name].some(token => token.startsWith(word) || (word.length >= 3 && token.includes(word)))) total += 3;
    if (area.has(word)) total += 4;
    if (description.has(word)) total += 2;
  }
  return total;
}

export interface SearchOutcome { ok: true; payload: Record<string, unknown> }
export type SearchRefusal = { ok: false; message: string };

/**
 * `search {query?, area?}`: at most {@link SEARCH_MAX_RESULTS} callable tools. A query ranks them (tools that match nothing are left out);
 * without one, the area's tools (or the whole catalog) are listed by name.
 */
export function searchTools(args: Record<string, unknown>, operator: boolean, excludeTools?: ReadonlySet<string>): SearchOutcome | SearchRefusal {
  const unknown = Object.keys(args).find(key => key !== "query" && key !== "area");
  if (unknown !== undefined) return { ok: false, message: `${unknown.slice(0, 40)} is not a search argument; pass query and/or area.` };
  const { query, area } = args;
  if (query !== undefined && (typeof query !== "string" || Array.from(query).length > SEARCH_QUERY_MAX_CHARS)) return { ok: false, message: `query must be a string of at most ${SEARCH_QUERY_MAX_CHARS} characters.` };
  if (area !== undefined && !(CONTROL_AREAS as readonly string[]).includes(area as string)) return { ok: false, message: `area must be one of ${CONTROL_AREAS.join(", ")}.` };
  let pool = callableTools(operator).filter(spec => (area === undefined || spec.area === area) && !excludeTools?.has(spec.name));
  const words = [...new Set(tokens(typeof query === "string" ? query : ""))].slice(0, 12);
  let ranked: ControlToolSpec[];
  if (words.length > 0) {
    ranked = pool.map(spec => ({ spec, points: score(spec, words) })).filter(row => row.points > 0)
      .sort((a, b) => b.points - a.points || (a.spec.name < b.spec.name ? -1 : a.spec.name > b.spec.name ? 1 : 0)).map(row => row.spec);
  } else {
    pool = [...pool].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    ranked = pool;
  }
  const shown = ranked.slice(0, SEARCH_MAX_RESULTS);
  let budget = SEARCH_SCHEMA_BUDGET_BYTES;
  const tools = shown.map(spec => {
    const view = toolView(spec);
    const size = Buffer.byteLength(JSON.stringify(view.inputSchema), "utf8");
    if (size <= budget) { budget -= size; return view; }
    const { inputSchema: _omitted, ...rest } = view;
    return { ...rest, schemaOmitted: true };
  });
  return { ok: true, payload: { tools, total: ranked.length, truncated: ranked.length > shown.length,
    next: "Call invoke with {tool, args}; a tool whose tier is confirm waits for the owner's approval, and secrets are never arguments." } };
}

/** `GET /changes/tools`: the writes an app may call as Changes, with the shape of `search` hits. */
export function changeToolViews(operator: boolean): ToolView[] {
  return callableTools(operator).filter(spec => spec.effect !== "read").map(spec => toolView(spec, true))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
