import type { TwinSendInput } from "./dws-port.ts";

/** Both CLI flag spellings send a scoped quoted reply. Transport separately validates the receipt. */
export type TwinReplyDialect = "classic58" | "current";

const replyFlags = {
  classic58: ["conversation-id", "text"],
  current: ["group", "content"],
} as const satisfies Record<TwinReplyDialect, readonly [string, string]>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Some CLI schemas omit the optional constraint metadata. When it is present,
 * the fixed scoped reply has to satisfy the declared combinations. */
function satisfiesConstraints(value: unknown, supplied: ReadonlySet<string>): boolean {
  if (value === undefined) return true;
  if (!isObject(value)) return false;
  for (const kind of ["mutually_exclusive", "require_one_of"] as const) {
    const combinations = value[kind];
    if (combinations === undefined) continue;
    if (!Array.isArray(combinations)) return false;
    for (const flags of combinations) {
      if (!Array.isArray(flags) || flags.length === 0 || flags.some(flag => typeof flag !== "string")) return false;
      const count = flags.filter(flag => supplied.has(flag)).length;
      if (kind === "mutually_exclusive" ? count > 1 : count === 0) return false;
    }
  }
  return true;
}

export function detectTwinReplyDialect(output: string): TwinReplyDialect | null {
  let schema: unknown;
  try { schema = JSON.parse(output); } catch { return null; }
  if (!isObject(schema) || schema.cli_path !== "chat +messages-reply" ||
      schema.availability !== "available" || schema.effect !== "write" || schema.confirmation !== "user_required") return null;
  if (schema.canonical_path !== "chat.shortcut_messages_reply") return null;
  const parameters = schema.parameters;
  if (!isObject(parameters)) return null;
  const candidates = (["classic58", "current"] as const).filter(dialect =>
    replyFlags[dialect].every(flag => isObject(parameters[flag]) && parameters[flag].type === "string"));
  if (candidates.length !== 1) return null;
  const [dialect] = candidates;
  if (dialect === undefined) return null;
  const [destination, text] = replyFlags[dialect];
  for (const reference of ["message-id", "idempotency-key"]) {
    const parameter = parameters[reference];
    if (!isObject(parameter) || parameter.type !== "string") return null;
  }
  if (dialect === "classic58" &&
      ![destination, text].every(flag => isObject(parameters[flag]) && parameters[flag].required === true)) return null;
  for (const flag of ["as", "identity"]) {
    const parameter = parameters[flag];
    if (isObject(parameter) && parameter.default !== undefined && parameter.default !== "user") return null;
  }
  const supplied = new Set([destination, text, "message-id", "idempotency-key"]);
  for (const [flag, parameter] of Object.entries(parameters)) {
    if (isObject(parameter) && parameter.required === true && !supplied.has(flag)) return null;
  }
  return satisfiesConstraints(schema.constraints, supplied) ? dialect : null;
}

export function twinReplyArgv(dialect: TwinReplyDialect, input: TwinSendInput): string[] {
  const flags = replyFlags[dialect];
  if (!flags) throw Error("twin_contract_unavailable");
  const [destination, text] = flags;
  return ["chat", "+messages-reply", "--" + destination, input.conversationId, "--message-id", input.replyToMessageId,
    "--" + text, input.text, "--idempotency-key", input.idempotencyKey];
}
