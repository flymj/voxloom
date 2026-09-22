import { z } from "zod";

export const repositoryBindingsInputSchema = z.array(z.object({
  codingWorkspaceId: z.string().uuid(),
  accessMode: z.enum(["read_only", "controlled_write"]).optional(),
  isDefault: z.boolean().optional(),
}).strict()).max(16);

export type RepositoryBindingsInput = z.infer<typeof repositoryBindingsInputSchema>;

export function parseRepositoryBindings(text: string): RepositoryBindingsInput {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error("--repositories must be a JSON array of repository bindings"); }
  return repositoryBindingsInputSchema.parse(value);
}
