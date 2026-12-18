/**
 * The one authoritative text for finding, installing and managing Skills. Every place that tells the model (or a
 * person reading a built-in skill) how skills get on an Agent renders it from here: the run awareness block, the
 * `host_skills.info` receipt, the location block of a run and the embedded `voxloom-self-management` skill.
 *
 * Two facts live here and nowhere else:
 *  - what loads: only host-pinned scope (built-ins, this Agent's installed and enabled snapshots, account library, group
 *    shares). A folder written or cloned by hand anywhere on disk is never loaded.
 *  - what `host_skills.install` accepts as `source`, per execution path. The two paths really differ:
 *      workspace_upload  the run is on an executor: a relative folder of the run's working directory is read there and
 *                        uploaded (src/executor/skill-upload.ts); links go to the worker.
 *      host_local        the host process installs directly (src/skills/agent-skill-source.ts): a relative string is
 *                        read as a Git link, an absolute folder is accepted only inside this Agent's own areas.
 *    A caller that cannot tell which path serves it (the `info` receipt) asks for `either`.
 */

export type SkillSourceMode = "workspace_upload" | "host_local" | "either";

/** Folders other tools look in. Naming them is what makes a hand-placed skill a recognised mistake. */
export const UNLOADED_SKILL_FOLDERS = [
  "~/.claude/skills", "~/.agents/skills", "~/.aerie/skills", "<工作目录>/.claude/skills", "<工作目录>/.agents/skills",
] as const;

/** Where a hand-placed skill is never loaded from; also the text a tool note repeats (see {@link handPlacedSkillNote}). */
export function skillScopeRule(): string {
  return `技能加载范围：只有宿主固定的范围会被加载——内置说明、本 Agent 自己已安装并启用的技能、账号级库、群共享。你用 shell 或写文件工具手工写入、git clone 到 ${UNLOADED_SKILL_FOLDERS.join("、")} 或任何其他文件夹的技能永远不会被加载，也不会出现在技能列表里，不要这样“安装”。`;
}

/** The two supported ways to install, and when a new skill starts to count. */
export function skillInstallRoutes(): string {
  return "技能安装：只给本 Agent 用，调用 host_skills.install（要让它生效就带 enable: true，也可以先 install 再 host_skills.enable）；给账号下所有 Agent 共享，用 voxloom_admin.install_library_skill（所有者批准后自动对名下所有 Agent 可见，通常无需再 attach_agent_skills——attach_agent_skills 只在需要把某一版本锁定为该 Agent 私有副本时才用）；给名下另一个指定 Agent 安装或启用技能，用 voxloom_admin.install_agent_skill（支持 source / localPath / fromAgent / librarySkill，默认 enable: true，所有者批准后生效；可用 list_agent_skills 查看、remove_agent_skill 移除私有副本）。新装或变更的技能从用户的下一条消息起可用，本轮已冻结，要告诉用户再发一条消息。";
}

const REMOTE_SOURCES = "Git 仓库或 tree/blob 链接（https 或 ssh，可选 subdirectory、ref；默认允许 GitHub / GitLab / code.alibaba-inc.com / gitlab.alibaba-inc.com / gitlab-sp.alibaba-inc.com 及 operator 白名单主机）、https 的 .zip / .tar.gz 压缩包、raw 的 SKILL.md 链接";
const COLLECTION = "文件夹里没有 SKILL.md 而是若干技能（例如 Claude Code 插件或 Vivarium 这类 marketplace 的 checkout）时，一次安装其中全部技能（最多 16 个）；用到 ${CLAUDE_PLUGIN_ROOT} 的技能会带上插件的共享文件，放在技能内的 plugin-root/。";
const WORKSPACE_SOURCES = `Git 仓库或 https 压缩包链接，或你本轮工作目录里的一个文件夹（source 写相对路径，例如 skills/my-skill；宿主读取后上传安装，每个技能上限 32 MiB、256 个文件，不含符号链接，更大的放到 Git）。其它链接形式同样可用：${REMOTE_SOURCES}。${COLLECTION}工作目录以外的路径、其它 Agent 的目录不可用；私有仓库宿主取不到时，先 clone 到工作目录再安装该文件夹（clone 只是准备来源，不是安装）。`;
const HOST_LOCAL_SOURCES = `${REMOTE_SOURCES}，或本机上的一个文件夹——必须写绝对路径，且只能在你自己 Agent 的主目录、它的 skill-sources 目录或账号的 projects 目录之内。相对路径不是文件夹：它会被当作 Git 链接解析并失败。其它 Agent 的目录、VoxLoom 私有状态和这些位置之外的任何路径都会被拒绝。`;

/** What `source` of host_skills.install accepts on the given execution path. */
export function skillSourceRule(mode: SkillSourceMode): string {
  if (mode === "workspace_upload") return `本轮技能来源：${WORKSPACE_SOURCES}`;
  if (mode === "host_local") return `本轮技能来源：${HOST_LOCAL_SOURCES}`;
  return `技能来源因运行位置而异。运行在独立执行器上：${WORKSPACE_SOURCES} 运行在宿主进程内（没有执行器）：${HOST_LOCAL_SOURCES}`;
}

/** The person-or-model rule that sources are never hunted for. */
export const SKILL_SOURCE_PROVENANCE_RULE = "来源必须由用户给出，或由你提出后让用户明确确认（URL 原样告诉用户）再安装；不得自行搜索陌生来源。来源主机受 operator 白名单约束，被拒绝时如实转告，不要换着法子绕过。";

/** Group chats with a shared skill install into the shared source's library; this is the only place that says so. */
export const GROUP_SKILL_INSTALL_RULE = "有共享 Skill 的群内，安装默认写入唯一共享来源账号的技能库，多来源需在 Console 指定；其他对话用 host_skills.install 安装到本 Agent（带 enable: true 时直接启用，不需要所有者确认）。群共享授权范围由 operator 在 Console 配置，安装不会扩大它。";

/** The full rule as rendered into a run's awareness when the run holds host_skills. */
export function skillInstallRuleLines(mode: SkillSourceMode): string[] {
  return [skillScopeRule(), skillInstallRoutes(), skillSourceRule(mode), SKILL_SOURCE_PROVENANCE_RULE];
}

/** `host_skills.info` receipt `instructions`: the rule plus the facts only the receipt can carry. */
export function hostSkillsInfoInstructions(): string[] {
  return [
    "A Skill is a folder with SKILL.md (frontmatter: name, description) and optional scripts or references.",
    ...skillInstallRuleLines("either"),
    "Call host_skills.enable with the complete desired Skill-name set and current expected_revision.",
    "Enabled Skills are available only in a future Run that resolves the new Agent revision.",
  ];
}

/** The tool note added when a tool wrote something skill-shaped into a folder nothing loads from. */
export function handPlacedSkillNote(folder: string): string {
  return `[VoxLoom] 你刚写入了 ${folder}：这里不是技能的加载位置，写在这里的技能永远不会被加载。要安装给本 Agent，调用 host_skills.install（带 enable: true）；要给账号所有 Agent 共享，用 voxloom_admin.install_library_skill；要帮名下另一个 Agent 安装，用 voxloom_admin.install_agent_skill。`;
}

export const SKILL_DOC_BEGIN = "<!-- skill-install-rule:begin (generated from src/skills/skill-install-rule.ts; a test keeps it equal) -->";
export const SKILL_DOC_END = "<!-- skill-install-rule:end -->";

/** The block embedded in skills/voxloom-self-management/SKILL.md, markers included. */
export function skillSelfManagementDocBlock(): string {
  return [
    SKILL_DOC_BEGIN,
    `- ${skillScopeRule()}`,
    `- ${skillInstallRoutes()}`,
    `- 普通本地运行（宿主进程内直接安装）：${skillSourceRule("host_local").replace(/^本轮技能来源：/u, "")}`,
    `- 个人任务（在执行器上运行）：${skillSourceRule("workspace_upload").replace(/^本轮技能来源：/u, "")}`,
    `- ${SKILL_SOURCE_PROVENANCE_RULE}`,
    SKILL_DOC_END,
  ].join("\n");
}
