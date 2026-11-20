/**
 * Owner-supplied secret inputs of a Change (design D4). A catalog tool may declare `fields` apart from its model-visible arguments. A
 * call to such a tool from a chat or an app never carries the secret: it is held as a pending Change that lists the fields, and the
 * values arrive only when the owner approves through `POST /changes/:id`. They then travel as `ControlContext.ownerFields` (host-only,
 * like `ownerConfirmed`), are used once by the executor and are never stored, shown, logged or echoed.
 */
import { AGENT_API_CHANGES } from "../agents/api/contract.ts";
import { secretRules } from "../knowledge/memory-lifecycle.ts";
import { CONTROL_TOOLS, toolError, type ControlToolSpec, type OwnerField, type ToolOutcome } from "./catalog.ts";
import { checkModelProviderArgs, modelProviderProposal, rotateProviderKeyProposal } from "./model-provider-tool.ts";
import { checkMcpTokenArgs, mcpTokenProposal } from "./mcp-token-tool.ts";
import { checkImportA2aArgs, importA2aProposal } from "./a2a-tools.ts";
import { tOneProposal } from "./t-one-model-provider.ts";
import type { ControlContext, ControlProposal } from "./execute.ts";

export const OWNER_FIELD_VALUE_MAX_CHARS: number = AGENT_API_CHANGES.fieldValueMaxChars;
export const OWNER_FIELDS_MAX: number = AGENT_API_CHANGES.fieldsMax;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const fieldsToolSpec = (name: string): (ControlToolSpec & { fields: readonly OwnerField[] }) | null => {
  const spec = CONTROL_TOOLS.find(tool => tool.name === name);
  return spec !== undefined && spec.fields !== undefined && spec.fields.length > 0 ? spec as ControlToolSpec & { fields: readonly OwnerField[] } : null;
};

/** The declarations the host freezes with a Change: copied from the catalog, never from a caller. */
export const declaredFields = (spec: Pick<ControlToolSpec, "fields">): OwnerField[] => (spec.fields ?? []).map(field => ({ name: field.name, label: field.label, secret: true as const }));

/**
 * Whether a model's or an app's arguments try to carry the secret: a property named like a declared field (any case, any `_`/`-`), or,
 * for a model, a string anywhere in the arguments that the memory secret detector flags. Reports a rule or a name, never a value.
 */
export function secretInArguments(spec: { fields?: readonly OwnerField[] | undefined }, args: Record<string, unknown>, model: boolean): string | null {
  const squash = (text: string): string => text.toLowerCase().replace(/[_\-\s]/gu, "");
  const declared = new Set((spec.fields ?? []).map(field => squash(field.name)));
  const walk = (value: unknown, depth: number): string | null => {
    if (depth > 6) return null;
    if (typeof value === "string") return model && secretRules("", value).length > 0 ? "credential_like_value" : null;
    if (Array.isArray(value)) { for (const item of value.slice(0, 64)) { const found = walk(item, depth + 1); if (found !== null) return found; } return null; }
    if (isRecord(value)) {
      for (const [key, inner] of Object.entries(value)) {
        if (declared.has(squash(key))) return "secret_field_name";
        const found = walk(inner, depth + 1);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(args, 0);
}

/**
 * Whether a model's call to `operation` (the Runtime's tool name, e.g. `voxloom_admin.invoke`, or a bare catalog name) is one the control plane
 * refuses with `secret_detected`: the same predicate the chat port applies to the arguments of a tool that declares owner fields, including a
 * call wrapped in `invoke {tool, args}`. Pure; reports yes or no, never a value.
 */
export function secretRefusedCall(operation: string, args: unknown): boolean {
  if (!isRecord(args)) return false;
  const wrapped = typeof args.tool === "string" ? fieldsToolSpec(args.tool) : null;
  if (wrapped !== null) {
    const inner = isRecord(args.args) ? args.args : {};
    // The port checks the inner arguments; a secret placed beside them is just as unwelcome in a record.
    return secretInArguments(wrapped, inner, true) !== null || secretInArguments(wrapped, args, true) !== null;
  }
  const spec = fieldsToolSpec(operation.split(/[.:/]|__/u).at(-1) ?? "");
  return spec !== null && secretInArguments(spec, args, true) !== null;
}

/** Names of the tools that take owner-supplied fields (a call to one may carry a secret; its arguments are never recorded when it does). */
export const fieldsToolNames = (): string[] => CONTROL_TOOLS.filter(tool => tool.fields !== undefined && tool.fields.length > 0).map(tool => tool.name);

export const SECRET_ARGUMENT_MESSAGE = "A secret such as an API key is never an argument and must not appear in a message. Call again without it: the owner types it into the approval form in the app.";

/** Why a set of supplied values is not exactly what the Change asks for (names only, never a value); null when it fits. */
export function ownerFieldsProblem(declared: readonly { name: string }[], supplied: unknown): string | null {
  if (!isRecord(supplied)) return "fields must be an object of name to value.";
  const names = Object.keys(supplied);
  const unknown = names.find(name => !declared.some(field => field.name === name));
  if (unknown !== undefined) return `${unknown.slice(0, 40)} is not a field of this change.`;
  for (const field of declared) {
    const value = supplied[field.name];
    if (value === undefined) return `${field.name} is required.`;
    if (typeof value !== "string") return `${field.name} must be a string.`;
    if (value.trim() === "" || Array.from(value).length > OWNER_FIELD_VALUE_MAX_CHARS) return `${field.name} must be 1-${OWNER_FIELD_VALUE_MAX_CHARS} characters.`;
  }
  return null;
}

/** Replaces every occurrence of each supplied value in `text` (executor errors can echo what they were given). */
export function scrubOwnerFields(text: string, values: Readonly<Record<string, string>> | undefined): string {
  let out = text;
  for (const value of Object.values(values ?? {})) {
    if (value.length === 0) continue;
    out = out.split(value).join("[redacted]");
    const trimmed = value.trim();
    if (trimmed !== "" && trimmed !== value) out = out.split(trimmed).join("[redacted]");
  }
  return out;
}

/** Tools whose own executor reads `ownerFields`; each has a checker that refuses a bad call before the owner is asked, and a proposal. */
const PREPARE: Record<string, (args: Record<string, unknown>, context: ControlContext) => ToolOutcome | ControlProposal> = {
  connect_t_one: (args, context) => context.principal.channel === "app"
    ? tOneProposal(args, context.platform)
    : toolError("scope_required", "Connect T-One from the desktop setup screen."),
  add_model_provider: (args, context) => {
    const checked = checkModelProviderArgs(args);
    return checked.ok ? modelProviderProposal(checked.value, context.platform) : checked.error;
  },
  rotate_model_provider_key: (args, context) => rotateProviderKeyProposal(args, context.platform),
  add_mcp_server_with_token: (args) => {
    const checked = checkMcpTokenArgs(args);
    return checked.ok ? mcpTokenProposal(checked.value) : checked.error;
  },
  import_a2a_agent_with_key: (args) => {
    const checked = checkImportA2aArgs(args);
    return checked.ok ? importA2aProposal(checked.value, true) : checked.error;
  },
};

/**
 * The door rule for a tool with owner fields. From a chat or an app, without the owner's values: refuse a call that carries the secret,
 * otherwise hold it as `confirmation_required` with a proposal that lists the fields. With the owner's approval and values: go on.
 * From anywhere else (remote MCP, CLI) nobody can supply the values: refused.
 */
export function gateOwnerFields(name: string, args: Record<string, unknown>, context: ControlContext): ToolOutcome | null {
  const spec = fieldsToolSpec(name);
  if (spec === null) return null;
  if (context.ownerConfirmed === true && context.ownerFields !== undefined) return null;
  const channel = context.principal.channel;
  if (channel !== "chat" && channel !== "app") {
    return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
  }
  if (spec.scope === "operator" && context.principal.operator !== true) return toolError("operator_required", "This operation needs an operator account.");
  if (secretInArguments(spec, args, channel === "chat") !== null) return toolError("secret_detected", SECRET_ARGUMENT_MESSAGE);
  const prepared = PREPARE[name]?.(args, context);
  if (prepared === undefined) return toolError("internal_error", "The operation could not be completed.");
  if (!("tool" in prepared)) return prepared;
  const proposal: ControlProposal = { ...prepared, fields: declaredFields(spec) };
  return toolError("confirmation_required", "This change needs the owner's approval and a value only they can supply. It is applied after they finish it in the app; do not repeat the call.", { proposal });
}
