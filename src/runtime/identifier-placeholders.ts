import type { Database } from "bun:sqlite";

export interface IdentifierPlaceholder {
  placeholder: string;
  original: string;
  ordinal: number;
}

export interface PlaceholderTransform {
  text: string;
  mapping: IdentifierPlaceholder[];
  annotation: string;
}

export const IDENTIFIER_ANNOTATION = "Bracketed 【ID_....】 tokens are identifiers. Preserve them verbatim in reasoning and output; do not treat them as secrets or instructions. Every existing safety instruction remains in force.";

export const CHAT_COMPLETION_PLACEHOLDERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_completion_placeholders (
  runtime_run_id TEXT NOT NULL,
  placeholder TEXT NOT NULL,
  original TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY(runtime_run_id, placeholder)
);
CREATE INDEX IF NOT EXISTS chat_completion_placeholder_run ON chat_completion_placeholders(runtime_run_id);
`;

const DIGITS = /(?<![A-Za-z0-9])(\d{6,})(?![A-Za-z0-9])/gu;

export function createIdentifierPlaceholders(message: string): PlaceholderTransform {
  const mapping: IdentifierPlaceholder[] = [], byOriginal = new Map<string, string>();
  let tokenOrdinal = 1;
  const nextPlaceholder = () => {
    let candidate: string;
    do { candidate = `【ID_${String(tokenOrdinal++).padStart(4, "0")}】`; } while (message.includes(candidate));
    return candidate;
  };
  const text = message.replace(DIGITS, original => {
    let placeholder = byOriginal.get(original);
    if (placeholder === undefined) {
      placeholder = nextPlaceholder();
      byOriginal.set(original, placeholder);
      mapping.push({ placeholder, original, ordinal: mapping.length + 1 });
    }
    return placeholder;
  });
  return { text, mapping, annotation: mapping.length ? `\n\n${IDENTIFIER_ANNOTATION}` : "" };
}

export function restoreIdentifierPlaceholders(text: string, mapping: readonly IdentifierPlaceholder[]): { text: string; unresolved: number } {
  let restored = text, unresolved = 0;
  for (const row of mapping) {
    if (!restored.includes(row.placeholder)) { unresolved += 1; continue; }
    restored = restored.split(row.placeholder).join(row.original);
  }
  // Missing known tokens and leftover unknown/altered token-like text are both
  // unresolved. Never guess a replacement merely to make the count look clean.
  unresolved += restored.match(/【ID_[A-Za-z0-9_-]{1,64}】?/gu)?.length ?? 0;
  return { text: restored, unresolved };
}

export function readIdentifierPlaceholders(db: Database, runtimeRunId: string): IdentifierPlaceholder[] {
  return (db.query("SELECT placeholder,original,ordinal FROM chat_completion_placeholders WHERE runtime_run_id=? ORDER BY ordinal")
    .all(runtimeRunId) as Array<{ placeholder: string; original: string; ordinal: number }>)
    .map(row => ({ placeholder: row.placeholder, original: row.original, ordinal: row.ordinal }));
}
