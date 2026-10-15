/** Worker route body for the Runtime's host_skills.* tools forwarded from a personal run. Strict; fixed error codes only. */
import { z } from "zod";
import type { AgentSkillManagerService } from "../skills/agent-skill-manager.ts";

const bounded = z.string().min(1).max(256).regex(/^[A-Za-z0-9._:-]+$/u);
const bodySchema = z.object({
  context: z.object({
    subject_revision: z.number().int().positive(),
    session_id: z.string().regex(/^personal:[0-9a-f-]{36}$/u),
    run_id: bounded,
    call_id: bounded,
  }).strict(),
  operation: z.enum(["info", "list", "install", "enable"]),
  args: z.record(z.string(), z.unknown()),
}).strict();

export async function hostSkillsRoute(input: {
  manager: AgentSkillManagerService; agentId: string; body: unknown; signal: AbortSignal;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = bodySchema.safeParse(input.body);
  if (!parsed.success) return { status: 400, body: { code: "invalid_request", message: "Invalid host skills request." } };
  try {
    const result = await input.manager.invoke(
      { subject_id: input.agentId, ...parsed.data.context, signal: input.signal }, parsed.data.operation, parsed.data.args);
    return { status: 200, body: result };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (error instanceof z.ZodError) return { status: 400, body: { code: "invalid_request", message: "Invalid host skills request." } };
    if (/^skill_source_denied:/u.test(message)) return { status: 400, body: { code: "skill_source_denied", message: "That Skill source is not allowed." } };
    if (/mutation is stale/u.test(message)) return { status: 409, body: { code: "revision_conflict", message: "This Agent changed. Refresh and review before applying again." } };
    if (/does not exist/u.test(message)) return { status: 404, body: { code: "not_found", message: "Not found." } };
    if (/already installed/u.test(message)) return { status: 400, body: { code: "skill_exists", message: "That Skill is already installed; pass force to replace it." } };
    return { status: 400, body: { code: "host_skills_failed", message: "The host skills operation failed." } };
  }
}
