import { z } from "zod";

const accountIdSchema = z.string().uuid();

const platformKnowledgeProvisionSourceSchema = z.object({
  kind: z.literal("platform"),
}).strict();

const accountKnowledgeProvisionSourceSchema = z.object({
  kind: z.literal("account"),
  accountId: accountIdSchema,
}).strict();

/** Canonical in-memory and newly persisted knowledge source identity. */
export const knowledgeProvisionSourceSchema = z.discriminatedUnion("kind", [
  platformKnowledgeProvisionSourceSchema,
  accountKnowledgeProvisionSourceSchema,
]);

export type KnowledgeProvisionSource = z.output<typeof knowledgeProvisionSourceSchema>;
export type PlatformKnowledgeProvisionSource = z.output<typeof platformKnowledgeProvisionSourceSchema>;
export type AccountKnowledgeProvisionSource = z.output<typeof accountKnowledgeProvisionSourceSchema>;

const legacyDiskSourceSchema = z.object({ accountId: accountIdSchema }).strict();

/**
 * Decode a source at the configuration boundary. The legacy {accountId} shape
 * is accepted only as a compatibility upgrade; all returned values are canonical.
 */
export function decodeKnowledgeProvisionSource(value: unknown): KnowledgeProvisionSource {
  const canonical = knowledgeProvisionSourceSchema.safeParse(value);
  if (canonical.success) return canonical.data;
  const legacy = legacyDiskSourceSchema.safeParse(value);
  if (legacy.success) return { kind: "account", accountId: legacy.data.accountId };
  return knowledgeProvisionSourceSchema.parse(value);
}

export function knowledgeSourceKey(source: KnowledgeProvisionSource): string {
  return source.kind === "platform" ? "platform" : `account:${source.accountId}`;
}

export function isPlatformKnowledgeProvisionSource(
  source: KnowledgeProvisionSource,
): source is PlatformKnowledgeProvisionSource {
  return source.kind === "platform";
}

export function isAccountKnowledgeProvisionSource(
  source: KnowledgeProvisionSource,
): source is AccountKnowledgeProvisionSource {
  return source.kind === "account";
}

export function knowledgeSourceAccountId(source: KnowledgeProvisionSource): string | null {
  return source.kind === "account" ? source.accountId : null;
}

export function sameKnowledgeProvisionSource(
  left: KnowledgeProvisionSource,
  right: KnowledgeProvisionSource,
): boolean {
  return knowledgeSourceKey(left) === knowledgeSourceKey(right);
}
