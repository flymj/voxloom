/** Worker route body for the Runtime's host_skills.* tools forwarded from a personal run. Strict; fixed error codes only. */
import { z } from "zod";
import type { AgentSkillManagerService } from "../skills/agent-skill-manager.ts";
import { SkillLibraryError } from "../skills/skill-library.ts";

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
    return hostSkillsFailure(error);
  }
}

/**
 * One fixed code per reason the model or the owner can act on. The cause text (paths, URLs, git output) never leaves:
 * only the code and a fixed sentence do.
 */
export function hostSkillsFailure(error: unknown): { status: number; body: Record<string, unknown> } {
  const message = error instanceof Error ? error.message : "";
  // SkillSourceError and SkillLinkError (subclasses) carry codes beyond SkillLibraryErrorCode; read it as a string.
  const code: string | null = error instanceof SkillLibraryError ? String((error as { code: unknown }).code) : null;
  const refuse = (status: number, body: { code: string; message: string }) => ({ status, body });
  if (error instanceof z.ZodError) return refuse(400, { code: "invalid_request", message: "Invalid host skills request." });
  if (/mutation is stale/u.test(message)) return refuse(409, { code: "revision_conflict", message: "This Agent changed. Refresh and review before applying again." });
  if (/Agent Skill subject does not exist/u.test(message)) return refuse(404, { code: "not_found", message: "Not found." });
  if (/already installed/u.test(message)) return refuse(400, { code: "skill_exists", message: "That Skill is already installed; pass force to replace it." });
  if (code === "skill_source_denied" || /^skill_source_denied:/u.test(message)
    || /private VoxLoom state|belongs to another Agent|cannot read private service state|must use HTTPS or SSH|must be an absolute local path or HTTPS/u.test(message)) {
    if (/symbolic link/iu.test(message)) return refuse(400, { code: "skill_source_denied", message: "That Skill directory contains a symbolic link, which is not allowed." });
    if (/允许列表|whitelist|not allowed/iu.test(message)) return refuse(400, { code: "skill_source_denied", message: "That Skill source host is not in the allowed skill source hosts list." });
    return refuse(400, { code: "skill_source_denied", message: "That Skill source is not allowed." });
  }
  if (code === "skill_ref_not_found") return refuse(400, { code: "skill_ref_not_found", message: "That branch, tag or commit does not exist." });
  if (code === "skill_source_unreachable" || code === "skill_source_unavailable"
    || /Skill Git command failed|TLS certificate|SSH host key|SSH\/Git authentication|Repository not found|Network or proxy|Skill archive download failed|Skill archive response has no body|operation was aborted|timed? ?out|TimeoutError|AbortError/iu.test(message)
    || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
    if (/TLS certificate/iu.test(message)) return refuse(400, { code: "skill_source_unreachable", message: "TLS certificate verification failed when fetching that Skill source; try an SSH Git source (git@<host>:<owner>/<repo>)." });
    if (/SSH host key/iu.test(message)) return refuse(400, { code: "skill_source_unreachable", message: "SSH host key verification failed; verify the host is in ~/.ssh/known_hosts." });
    if (/SSH\/Git authentication/iu.test(message)) return refuse(400, { code: "skill_source_unreachable", message: "Git/SSH authentication failed; verify your SSH key/agent or repository access." });
    if (/Repository not found/iu.test(message)) return refuse(400, { code: "skill_source_unreachable", message: "That Skill repository was not found or is inaccessible." });
    if (/Network or proxy/iu.test(message)) return refuse(400, { code: "skill_source_unreachable", message: "Network or proxy error while fetching that Skill source." });
    return refuse(400, { code: "skill_source_unreachable", message: "That Skill source could not be fetched." });
  }
  if (/package (total size is too large|contains too many files)|exceeds (the \d+ MiB download limit|package limits)|download limit exceeded/u.test(message)) {
    return refuse(400, { code: "skill_too_large", message: "That Skill package is too large." });
  }
  if (code === "skill_link_invalid" || code === "skill_link_not_skill_md" || code === "skill_archive_invalid" || code === "skill_invalid"
    || /^Agent Skill (package|metadata|source|path traversal|manifest)|^Skill (Git|subdirectory)|^Invalid Skill|SKILL\.md|symbolic link|cannot be used with a/u.test(message)) {
    if (/symbolic link/iu.test(message)) return refuse(400, { code: "skill_invalid", message: "That Skill package contains a symbolic link, which is not allowed." });
    if (/frontmatter name is required|canonical lowercase kebab-case/iu.test(message)) return refuse(400, { code: "skill_invalid", message: "SKILL.md frontmatter requires a valid lowercase kebab-case name." });
    if (/frontmatter description is required/iu.test(message)) return refuse(400, { code: "skill_invalid", message: "SKILL.md frontmatter requires a non-empty description." });
    if (/must contain SKILL\.md|no SKILL\.md|未找到 SKILL\.md/iu.test(message)) return refuse(400, { code: "skill_invalid", message: "No SKILL.md was found in that Skill source or subdirectory." });
    return refuse(400, { code: "skill_invalid", message: "That is not a valid Skill package." });
  }
  return refuse(400, { code: "host_skills_failed", message: "The host skills operation failed." });
}
