/**
 * Skill access levels (read / write / high). A skill is content: the runtime's tool levels and confirmations still
 * gate real writes. The level is used for display, for group sharing confirmation and for audit.
 *
 * effective = override ?? max(declared ?? write, detected). Static evidence raises the level even above the
 * author's declaration; a declaration can raise but never lower what the check found.
 */
export type SkillAccessLevel = "read" | "write" | "high";

export const SKILL_ACCESS_LEVELS: readonly SkillAccessLevel[] = ["read", "write", "high"];
const RANK: Record<SkillAccessLevel, number> = { read: 0, write: 1, high: 2 };

export const isSkillAccessLevel = (value: unknown): value is SkillAccessLevel => value === "read" || value === "write" || value === "high";
export const maxSkillLevel = (...levels: ReadonlyArray<SkillAccessLevel | null | undefined>): SkillAccessLevel =>
  levels.reduce<SkillAccessLevel>((best, level) => level != null && RANK[level] > RANK[best] ? level : best, "read");
export const skillLevelRank = (level: SkillAccessLevel): number => RANK[level];
export const SKILL_LEVEL_LABEL: Record<SkillAccessLevel, string> = { read: "读", write: "写", high: "高风险" };

export interface SkillDetectedAccess { level: SkillAccessLevel; evidence: string[] }
/** The stored part (what the package says); the override is a separate file so reinstall keeps it. */
export interface SkillStoredAccess { declared: SkillAccessLevel | null; detected: SkillDetectedAccess }
export interface SkillAccess extends SkillStoredAccess {
  override: SkillAccessLevel | null;
  effective: SkillAccessLevel;
  overriddenAt?: number;
}

export class SkillAccessDeclarationError extends Error {
  constructor(message: string) { super(message); this.name = "SkillAccessDeclarationError"; }
}

/** The level the check and the declaration agree on before any user override. */
export const baselineLevel = (stored: SkillStoredAccess): SkillAccessLevel => maxSkillLevel(stored.declared ?? "write", stored.detected.level);

export function composeSkillAccess(stored: SkillStoredAccess, override: { level: SkillAccessLevel; at: number } | null): SkillAccess {
  return {
    declared: stored.declared, detected: stored.detected,
    override: override?.level ?? null,
    effective: override?.level ?? baselineLevel(stored),
    ...(override === null ? {} : { overriddenAt: override.at }),
  };
}

/** `voxloom-access` (or `voxloom_access`) in the frontmatter; an invalid value is a hard error. */
export function declaredSkillAccess(frontmatter: Record<string, unknown>): SkillAccessLevel | null {
  const raw = frontmatter["voxloom-access"] ?? frontmatter["voxloom_access"];
  if (raw === undefined || raw === null) return null;
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  if (!isSkillAccessLevel(value)) throw new SkillAccessDeclarationError("SKILL.md 的 voxloom-access 只能是 read、write 或 high。");
  return value;
}

// Runtime tool ids that write files, run commands or change a repository.
const WRITE_TOOLS = new Set([
  "run_command", "shell.execute", "skill.run_script", "run_recipe", "write_file", "apply_patch", "notebook_edit", "workspace.rewind",
  "git_commit", "git_fetch", "git_fast_forward", "git_push",
  // Common agent-framework spellings of the same capabilities.
  "Bash", "Write", "Edit", "MultiEdit", "NotebookEdit",
]);
/** Read-only runtime tools; listed so they are recognised as known (and harmless). */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "read_artifact", "grep", "glob", "lsp", "git_discover_repositories", "git_status", "git_diff", "git_log",
  "list_recipes", "process_status", "workspace.snapshots.list",
]);
// Tools that send something to people or other agents.
const SEND_TOOLS = [
  "robot_push.send", "agent_self.send_dingtalk_message", "send_dingtalk_message",
  "agent_artifacts.publish", "agent_artifacts.handoff", "agent_call.call", "agent_call.submit",
];
const SEND_IN_TEXT = /\b(robot_push[._]send|send_dingtalk_message|agent_artifacts[._](?:publish|handoff)|agent_call[._](?:call|submit))\b/gu;
const MCP_REF = /(?<![A-Za-z0-9_-])([a-z0-9][a-z0-9-]{0,63})__([A-Za-z][A-Za-z0-9_.-]{0,127})(?![A-Za-z0-9_])/gu;

const normalizeTool = (entry: string): string => entry.trim().replace(/\(.*$/u, "").trim();
const isSendTool = (id: string): boolean => SEND_TOOLS.includes(id.replace(/^(agent_artifacts|agent_call)_/u, "$1."));
const isWriteTool = (id: string): boolean => WRITE_TOOLS.has(id) || id.startsWith("shell.");

export function allowedToolsOf(frontmatter: Record<string, unknown>): string[] {
  const raw = frontmatter["allowed-tools"] ?? frontmatter["allowed_tools"];
  const parts = typeof raw === "string" ? raw.split(/[\s,]+/u) : Array.isArray(raw) ? raw.flatMap((item) => typeof item === "string" ? item.split(/[\s,]+/u) : []) : [];
  return parts.map(normalizeTool).filter((item) => item !== "");
}

export interface SkillAccessCheckInput {
  frontmatter: Record<string, unknown>;
  /** SKILL.md without the frontmatter. */
  body: string;
  /** Text of *.md files under references/. */
  referenceTexts: readonly string[];
  hasScriptsDir: boolean;
  /** Relative paths of files with an exec bit. */
  execFiles: readonly string[];
}

export interface SkillAccessCheckOptions {
  /** Current level of an MCP tool ref (`<server>__<tool>`); null when it is not in scope. Unknown tools count as write. */
  toolLevelOf?: ((ref: string) => SkillAccessLevel | null) | undefined;
}

/** Static check at install / preview / update time. Pure; every raised level carries a Chinese evidence line. */
export function detectSkillAccess(input: SkillAccessCheckInput, options: SkillAccessCheckOptions = {}): SkillDetectedAccess {
  const evidence: string[] = [];
  let level: SkillAccessLevel = "read";
  const raise = (to: SkillAccessLevel, line: string): void => { level = maxSkillLevel(level, to); if (!evidence.includes(line)) evidence.push(line); };
  const mcpRef = (ref: string, where: string): void => {
    const known = options.toolLevelOf?.(ref) ?? null;
    if (known === "read") return;
    if (known === null) raise("write", `${where}引用 MCP 工具 ${ref}（不在本账号范围内，按写处理）`);
    else raise(known, `${where}引用${known === "high" ? "高风险" : "写类"} MCP 工具 ${ref}`);
  };

  for (const tool of allowedToolsOf(input.frontmatter)) {
    if (isSendTool(tool)) raise("high", `allowed-tools 含发送类工具 ${tool}`);
    else if (isWriteTool(tool)) raise("write", `allowed-tools 含写类工具 ${tool}`);
    else if (/^[a-z0-9][a-z0-9-]*__/u.test(tool)) mcpRef(tool, "allowed-tools ");
  }
  if (input.hasScriptsDir) raise("write", "包内含 scripts/ 目录");
  for (const path of input.execFiles.slice(0, 3)) raise("write", `文件 ${path} 带可执行位`);

  const texts: Array<{ where: string; text: string }> = [{ where: "正文", text: input.body }, ...input.referenceTexts.map((text) => ({ where: "references 中", text }))];
  const seenRefs = new Set<string>();
  for (const { where, text } of texts) {
    for (const match of text.matchAll(SEND_IN_TEXT)) raise("high", `${where}提到发送类工具 ${match[1]!.replace(/^(agent_artifacts|agent_call)_/u, "$1.")}`);
    for (const match of text.matchAll(MCP_REF)) {
      const ref = `${match[1]}__${match[2]!.replace(/[.-]+$/u, "")}`;
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      mcpRef(ref, where);
    }
  }
  return { level, evidence };
}

export class SkillAccessConfirmationRequired extends Error {
  constructor(readonly key: string, message = "你确认此 Skill 不会写文件、执行命令或对外发送") {
    super(message); this.name = "SkillAccessConfirmationRequired";
  }
}

/** Lowering below what the declaration and the check agree on needs the `skill_level:<name>` acknowledgement. */
export function assertOverrideAcknowledged(name: string, stored: SkillStoredAccess, level: SkillAccessLevel | null, acknowledged: readonly string[] | undefined): void {
  if (level === null || RANK[level] >= RANK[baselineLevel(stored)]) return;
  const key = `skill_level:${name}`;
  if (!acknowledged?.includes(key)) throw new SkillAccessConfirmationRequired(key);
}
