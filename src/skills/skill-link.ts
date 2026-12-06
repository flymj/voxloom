import { SkillLibraryError, type SkillLibraryErrorCode } from "./skill-library.ts";

export type SkillLinkErrorCode = Extract<SkillLibraryErrorCode,
  "skill_link_invalid" | "skill_ref_not_found" | "skill_link_not_skill_md" | "skill_source_unreachable" | "skill_source_denied">;

export class SkillLinkError extends SkillLibraryError {
  constructor(code: SkillLinkErrorCode, message?: string) { super(code, message ?? SKILL_LINK_MESSAGES[code]); this.name = "SkillLinkError"; }
}

export const SKILL_LINK_MESSAGES: Record<SkillLinkErrorCode, string> = {
  skill_link_invalid: "无法识别这个链接，请粘贴仓库、tree/blob、SKILL.md 或压缩包链接。",
  skill_ref_not_found: "分支或标签不存在，请检查链接中的分支名。",
  skill_link_not_skill_md: "这个链接没有指向 SKILL.md，请改用目录（tree）链接或 SKILL.md 文件链接。",
  skill_source_unreachable: "无法访问来源，可能是私有仓库；请改为上传 ZIP。",
  skill_source_denied: "来源主机不在允许列表内、协议不是 https，或发生了跨主机重定向。",
};

export type SkillLinkResult = (
  | { kind: "git"; repo: string; ref?: string; subdirectory?: string; commitHint?: string;
      /** Raw links: the single-file URL to use when the repository cannot be listed or cloned. */
      fallbackSkillMd?: string;
      /** Plain repository URL on a host without a known web layout: a clone failure means the link is not valid. */
      generic?: boolean }
  | { kind: "archive"; url: string }
  | { kind: "skill_md"; url: string }
) & { provenance: { kind: "git" | "archive" | "raw"; source: string; ref?: string } };

export interface SkillLinkOptions {
  /** Lowercase hostnames; absent means no host policy. */
  allowedHosts?: readonly string[] | undefined;
  /** Branch and tag names (without refs/heads/ or refs/tags/). Failure maps to skill_source_unreachable. */
  listRemoteRefs?: ((repoUrl: string) => Promise<string[]>) | undefined;
}

const GITHUB = "github.com";
const CODELOAD = "codeload.github.com";
const RAW = "raw.githubusercontent.com";
/** Hosts whose web layout (/tree, /blob, /-/tree) is understood. */
const WEB_HOSTS = new Set([GITHUB, "gitlab.com", "code.alibaba-inc.com", "gitlab.alibaba-inc.com", "gitlab-sp.alibaba-inc.com"]);
const CONTROL = /[\u0000- \u007f]/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const ARCHIVE = /\.(zip|tgz|tar\.gz)$/iu;

/** The whitelist plus the hosts GitHub itself serves archives and raw files from. */
export function expandSkillSourceHosts(hosts: readonly string[]): Set<string> {
  const set = new Set(hosts.map(host => host.toLowerCase()));
  if (set.has(GITHUB)) { set.add(CODELOAD); set.add(RAW); }
  return set;
}
export function skillHostAllowed(hostname: string, hosts: readonly string[] | undefined): boolean {
  return hosts === undefined || expandSkillSourceHosts(hosts).has(hostname.toLowerCase());
}
/** A redirect may stay on its host; the only cross-host pair is github.com to codeload.github.com. */
export function skillRedirectAllowed(from: URL, to: URL, hosts: readonly string[] | undefined, allowCodeload = true): boolean {
  if (to.protocol !== "https:" || to.username || to.password || from.protocol !== "https:") return false;
  if (from.host === to.host) return skillHostAllowed(to.hostname, hosts);
  return allowCodeload && from.hostname === GITHUB && to.hostname === CODELOAD && !to.port && skillHostAllowed(GITHUB, hosts);
}

/** Longest ref (branch or tag) that is a segment-wise prefix of `rest`; the remainder follows it. */
export function matchRef(rest: readonly string[], refs: readonly string[]): { ref: string; remainder: string[] } | null {
  let best: { ref: string; length: number } | null = null;
  for (const ref of refs) {
    const parts = ref.split("/");
    if (parts.length > rest.length || parts.length <= (best?.length ?? 0)) continue;
    if (parts.every((part, index) => part === rest[index])) best = { ref, length: parts.length };
  }
  return best === null ? null : { ref: best.ref, remainder: rest.slice(best.length) };
}

const fail = (code: SkillLinkErrorCode): never => { throw new SkillLinkError(code); };

function decodeSegments(pathname: string): string[] {
  const segments = pathname.split("/").filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch { return fail("skill_link_invalid"); }
  });
  if (segments.some(part => part === "." || part === ".." || part.includes("/") || part.includes("\\") || /[\u0000-\u001f\u007f]/u.test(part))) fail("skill_link_invalid");
  return segments;
}

async function remoteRefs(repo: string, options: SkillLinkOptions): Promise<string[]> {
  if (options.listRemoteRefs === undefined) return fail("skill_source_unreachable");
  try { return await options.listRemoteRefs(repo); } catch (error) {
    if (error instanceof SkillLinkError) throw error;
    return fail("skill_source_unreachable");
  }
}

/**
 * Parse and normalize a Skill link. Pure apart from the optional ref listing that tree, blob and raw links need.
 * Throws SkillLinkError with one of the fixed codes.
 */
export async function resolveSkillLink(input: { source: string; ref?: string | undefined; subdirectory?: string | undefined }, options: SkillLinkOptions = {}): Promise<SkillLinkResult> {
  const source = input.source.trim().replace(/\/,\s*$/u, "/");
  if (source === "" || CONTROL.test(source)) return fail("skill_link_invalid");
  const explicitRef = input.ref, explicitSub = input.subdirectory;
  const git = (repo: string, extra: { ref?: string | undefined; subdirectory?: string | undefined; commitHint?: string; fallbackSkillMd?: string; generic?: boolean }): SkillLinkResult => {
    const ref = explicitRef ?? extra.ref, subdirectory = explicitSub ?? extra.subdirectory;
    return { kind: "git", repo, ...(ref ? { ref } : {}), ...(subdirectory ? { subdirectory } : {}), ...(extra.commitHint && ref === extra.commitHint ? { commitHint: extra.commitHint } : {}),
      ...(extra.fallbackSkillMd ? { fallbackSkillMd: extra.fallbackSkillMd } : {}), ...(extra.generic ? { generic: true } : {}),
      provenance: { kind: "git", source: repo, ...(ref ? { ref } : {}) } };
  };
  const scp = /^([\w.-]+)@([\w.-]+):([^\s]+)$/u.exec(source);
  if (scp !== null) {
    if (!skillHostAllowed(scp[2]!, options.allowedHosts)) return fail("skill_source_denied");
    return git(source, {});
  }
  let url: URL;
  try { url = new URL(source); } catch { return fail("skill_link_invalid"); }
  if (!["https:", "ssh:"].includes(url.protocol)) return fail("skill_source_denied");
  if (url.password || (url.protocol === "https:" && url.username)) return fail("skill_source_denied");
  if (!url.hostname || !skillHostAllowed(url.hostname, options.allowedHosts)) return fail("skill_source_denied");
  if (options.allowedHosts !== undefined && url.protocol === "https:" && url.port) return fail("skill_source_denied");
  const host = url.hostname.toLowerCase();
  if (url.protocol === "ssh:") return git(url.href, {});
  const parts = decodeSegments(url.pathname);
  if (ARCHIVE.test(url.pathname) || (host === CODELOAD && parts.length >= 3)) {
    url.hash = "";
    return { kind: "archive", url: url.href, provenance: { kind: "archive", source: url.href } };
  }
  if (host === RAW) {
    if (parts.length < 4) return fail("skill_link_invalid");
    const repo = `https://${GITHUB}/${parts[0]}/${parts[1]}.git`;
    let rest = parts.slice(2);
    if (rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags") && rest.length > 2) rest = rest.slice(2);
    if (rest.length < 2 || rest.at(-1) !== "SKILL.md") return fail("skill_link_not_skill_md");
    const rawUrl = `${url.origin}${url.pathname}`;
    const fallback = (): SkillLinkResult => ({ kind: "skill_md", url: rawUrl, provenance: { kind: "raw", source: rawUrl } });
    let matched: { ref: string; remainder: string[] };
    if (explicitRef === undefined && COMMIT.test(rest[0]!)) matched = { ref: rest[0]!, remainder: rest.slice(1) };
    else {
      let refs: string[];
      try { refs = await remoteRefs(repo, options); } catch { return fallback(); }
      const found = explicitRef === undefined ? matchRef(rest, refs) : matchRef(rest, [explicitRef]);
      if (found === null) return fail("skill_ref_not_found");
      matched = found;
    }
    const directory = matched.remainder.slice(0, -1);
    return git(repo, { ref: matched.ref, subdirectory: directory.join("/"), ...(COMMIT.test(matched.ref) ? { commitHint: matched.ref } : {}), fallbackSkillMd: rawUrl });
  }
  const hasGitLabWebPath = !WEB_HOSTS.has(host) && parts.some((part, index) => part === "-" && index >= 2 && (parts[index + 1] === "tree" || parts[index + 1] === "blob"));
  if (!WEB_HOSTS.has(host) && !hasGitLabWebPath) {
    if (parts.at(-1) === "SKILL.md") {
      url.hash = "";
      return { kind: "skill_md", url: url.href, provenance: { kind: "raw", source: url.href } };
    }
    if (url.search || url.hash) return fail("skill_link_invalid");
    return git(url.href, { generic: true });
  }
  const dash = parts.indexOf("-");
  let marker = -1, repoEnd = -1;
  if (host === GITHUB) { if (parts[2] === "tree" || parts[2] === "blob") { marker = 2; repoEnd = 2; } }
  else if (dash >= 0) {
    if (dash >= 2 && (parts[dash + 1] === "tree" || parts[dash + 1] === "blob")) { marker = dash + 1; repoEnd = dash; }
    else return fail("skill_link_invalid");
  } else {
    marker = parts.findIndex((part, index) => index >= 2 && (part === "tree" || part === "blob"));
    repoEnd = marker;
  }
  if (marker < 0) {
    if (parts.length < 2 || (host === GITHUB && parts.length !== 2)) return fail("skill_link_invalid");
    const repoParts = [...parts]; repoParts[repoParts.length - 1] = repoParts.at(-1)!.replace(/\.git$/u, "");
    if (!repoParts.at(-1)) return fail("skill_link_invalid");
    return git(`https://${url.host}/${repoParts.join("/")}.git`, {});
  }
  if (repoEnd < 2) return fail("skill_link_invalid");
  const repoParts = parts.slice(0, repoEnd); repoParts[repoParts.length - 1] = repoParts.at(-1)!.replace(/\.git$/u, "");
  const repo = `https://${url.host}/${repoParts.join("/")}.git`;
  const rest = parts.slice(marker + 1);
  if (rest.length === 0) return fail("skill_link_invalid");
  let matched: { ref: string; remainder: string[] };
  if (explicitRef !== undefined) matched = matchRef(rest, [explicitRef]) ?? { ref: explicitRef, remainder: [] };
  else if (COMMIT.test(rest[0]!)) matched = { ref: rest[0]!, remainder: rest.slice(1) };
  else matched = matchRef(rest, await remoteRefs(repo, options)) ?? fail("skill_ref_not_found");
  let remainder = matched.remainder;
  if (parts[marker] === "blob") {
    if (remainder.at(-1) !== "SKILL.md") return fail("skill_link_not_skill_md");
    remainder = remainder.slice(0, -1);
  }
  return git(repo, { ref: matched.ref, subdirectory: remainder.join("/"), ...(COMMIT.test(matched.ref) ? { commitHint: matched.ref } : {}) });
}
