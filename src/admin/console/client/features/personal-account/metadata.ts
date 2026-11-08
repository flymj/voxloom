/** Parent-private metadata is copied through a bounded whitelist, never retained raw. */
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid metadata");
  return value as Record<string, unknown>;
}
/** Instructions are free-form text: newlines and tabs are user content, not control injection. */
export function multilineText(value: unknown, maximum = 4000): string {
  if (typeof value !== "string" || value.length > maximum || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) throw new Error("Invalid metadata");
  return value;
}
export function text(value: unknown, maximum = 256): string {
  if (typeof value !== "string" || !value || value.length > maximum || !value.isWellFormed() || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error("Invalid metadata");
  return value;
}
export function integer(value: unknown, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error("Invalid metadata");
  return value;
}
export const nullableInteger = (value: unknown, minimum = 0): number | null => value === null ? null : integer(value, minimum);
export function uuid(value: unknown): string { const id = text(value); if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("Invalid metadata"); return id; }
export function oneOf<T extends string>(value: unknown, choices: readonly T[]): T { if (typeof value !== "string" || !choices.includes(value as T)) throw new Error("Invalid metadata"); return value as T; }
export function boolean(value: unknown): boolean { if (typeof value !== "boolean") throw new Error("Invalid metadata"); return value; }
export const providers = ["a1", "dws", "github"] as const;
export type Provider = typeof providers[number];
export interface Identity { subjectId: string; displayName: string; organizationId: string | null }
export function identity(value: unknown): Identity | null {
  if (value === null) return null;
  const row = record(value); return { subjectId: text(row.subjectId, 512), displayName: text(row.displayName), organizationId: row.organizationId === null ? null : text(row.organizationId, 512) };
}
/** Scrub even externally retained, detached controls and text nodes. */
export function scrub(node: HTMLElement): void {
  const descendants = (parent: Node): Node[] => Array.from(parent.childNodes).flatMap(child => [child, ...descendants(child)]);
  const nodes = descendants(node);
  for (const child of nodes.reverse()) {
    if ("value" in child) (child as HTMLInputElement).value = "";
    if ("defaultValue" in child) (child as HTMLInputElement).defaultValue = "";
    if ("checked" in child) (child as HTMLInputElement).checked = false;
    if ("defaultChecked" in child) (child as HTMLInputElement).defaultChecked = false;
    child.textContent = "";
  }
  node.replaceChildren();
}
export const dateText = (value: number): string => new Date(value).toLocaleString();
