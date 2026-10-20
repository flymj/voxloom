/**
 * R12 migration notice. Conversation-level repository bindings (`repositoryBindings` / `codingWorkspaceId`) no longer exist;
 * their stored rows are kept but never read by the product. The operator is told once what each conversation used to point at,
 * with a sentence they can paste into the Agent's instructions.
 */
import type { Registry } from "../storage/registry.ts";

export interface RepositoryBindingsNotice {
  installationId: string;
  conversationId: string;
  agentId: string;
  /** Remote URL of each former repository (origin when it can be read, else the local path). */
  urls: string[];
  /** The one operator-facing line (Chinese, copy-ready). */
  text: string;
}

/** Best effort: `git remote get-url origin` of the former checkout, else its path. Never throws. */
export function repositoryDisplayUrl(rootPath: string): string {
  try {
    const result = Bun.spawnSync(["git", "-C", rootPath, "remote", "get-url", "origin"], {
      stdout: "pipe", stderr: "ignore", timeout: 3_000,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    const url = result.exitCode === 0 ? result.stdout.toString().trim() : "";
    // Credentials embedded in a remote URL never reach the notice.
    if (url !== "") return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/iu, "$1");
  } catch { /* fall back to the path */ }
  return rootPath;
}

export function repositoryBindingsNoticeText(installationId: string, urls: readonly string[]): string {
  const list = urls.join("、");
  return `群「${installationId}」原先绑定的仓库：${list}。如需让 Agent 默认使用它们，把这句话写进 Agent 指令：『本群常用仓库：${list}』。`;
}

/**
 * Read-only: the notices still worth showing. A notice disappears once the conversation's Agent instructions already
 * name every former repository, or the conversation is no longer bound.
 */
export function repositoryBindingsNotices(registry: Registry): RepositoryBindingsNotice[] {
  const out: RepositoryBindingsNotice[] = [];
  for (const dropped of registry.droppedRepositoryBindings()) {
    const installation = registry.getInstallation(dropped.installationId);
    if (installation === null || installation.state === "unbound_retained") continue;
    const urls = dropped.repos.map((repo) => repositoryDisplayUrl(repo.rootPath));
    const instructions = registry.getAgent(dropped.agentId)?.instructions ?? "";
    if (urls.every((url) => instructions.includes(url))) continue;
    out.push({ installationId: dropped.installationId, conversationId: dropped.conversationId, agentId: dropped.agentId, urls, text: repositoryBindingsNoticeText(dropped.installationId, urls) });
  }
  return out;
}

/** Console start: log `repository_bindings_dropped {installationId, repos}` once per installation (marker row in the audit table). */
export function logDroppedRepositoryBindings(registry: Registry, log: (line: string) => void = (line) => console.warn(line)): number {
  let logged = 0;
  for (const dropped of registry.droppedRepositoryBindings()) {
    const repos = dropped.repos.map((repo) => repositoryDisplayUrl(repo.rootPath));
    if (!registry.markRepositoryBindingsDropped(dropped.installationId, { repos })) continue;
    log(JSON.stringify({ kind: "repository_bindings_dropped", installationId: dropped.installationId, repos }));
    logged++;
  }
  return logged;
}
