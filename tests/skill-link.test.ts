import { describe, expect, test } from "bun:test";
import { matchRef, resolveSkillLink, skillRedirectAllowed, SkillLinkError, type SkillLinkResult } from "../src/skills/skill-link.ts";
import { DEFAULT_SKILL_SOURCE_HOSTS } from "../src/config/settings.ts";

const HEX = "0123456789abcdef0123456789abcdef01234567";
const REFS = ["main", "release", "release/1.2", "feature/a/b", "v1.0"];
const allowedHosts = [...DEFAULT_SKILL_SOURCE_HOSTS];
let listed = 0;
const listRemoteRefs = async () => { listed += 1; return REFS; };
const parse = (source: string, extra: { ref?: string; subdirectory?: string } = {}) => resolveSkillLink({ source, ...extra }, { allowedHosts, listRemoteRefs });
const shape = (r: SkillLinkResult) => r.kind === "git" ? { kind: r.kind, repo: r.repo, ref: r.ref, subdirectory: r.subdirectory } : { kind: r.kind, url: r.url };
async function code(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (error) { if (error instanceof SkillLinkError) return error.code; throw error; }
  return "none";
}

describe("accepted forms", () => {
  const G = "https://github.com/o/r.git";
  const cases: Array<[string, string, object]> = [
    ["repo root", "https://github.com/o/r", { kind: "git", repo: G }],
    ["repo root .git and pasted comma", "https://github.com/o/r.git/,", { kind: "git", repo: G }],
    ["code.alibaba-inc.com root", "https://code.alibaba-inc.com/ai/skills", { kind: "git", repo: "https://code.alibaba-inc.com/ai/skills.git" }],
    ["gitlab nested group root", "https://gitlab.com/a/b/c", { kind: "git", repo: "https://gitlab.com/a/b/c.git" }],
    ["tree simple ref", "https://github.com/o/r/tree/main", { kind: "git", repo: G, ref: "main" }],
    ["tree ref and subdirectory", "https://github.com/o/r/tree/main/skills/x", { kind: "git", repo: G, ref: "main", subdirectory: "skills/x" }],
    ["tree slash ref, longest prefix", "https://github.com/o/r/tree/release/1.2/skills", { kind: "git", repo: G, ref: "release/1.2", subdirectory: "skills" }],
    ["tree shorter ref when longer does not match", "https://github.com/o/r/tree/release/other/dir", { kind: "git", repo: G, ref: "release", subdirectory: "other/dir" }],
    ["tree deep slash ref", "https://github.com/o/r/tree/feature/a/b/dir", { kind: "git", repo: G, ref: "feature/a/b", subdirectory: "dir" }],
    ["tree tag", "https://github.com/o/r/tree/v1.0/skills", { kind: "git", repo: G, ref: "v1.0", subdirectory: "skills" }],
    ["tree 40-hex commit", `https://github.com/o/r/tree/${HEX}/skills`, { kind: "git", repo: G, ref: HEX, subdirectory: "skills" }],
    ["tree encoded segments", "https://github.com/o/r/tree/main/a%20b", { kind: "git", repo: G, ref: "main", subdirectory: "a b" }],
    ["tree ignores fragment and query", "https://github.com/o/r/tree/main/s?plain=1#L3", { kind: "git", repo: G, ref: "main", subdirectory: "s" }],
    ["gitlab /-/tree", "https://gitlab.com/g/sub/r/-/tree/release/1.2/skills", { kind: "git", repo: "https://gitlab.com/g/sub/r.git", ref: "release/1.2", subdirectory: "skills" }],
    ["alibaba /-/tree", "https://code.alibaba-inc.com/ai/skills/-/tree/main/reports", { kind: "git", repo: "https://code.alibaba-inc.com/ai/skills.git", ref: "main", subdirectory: "reports" }],
    ["alibaba legacy /tree", "https://code.alibaba-inc.com/ai/skills/tree/main/reports", { kind: "git", repo: "https://code.alibaba-inc.com/ai/skills.git", ref: "main", subdirectory: "reports" }],
    ["blob to SKILL.md", "https://github.com/o/r/blob/main/skills/x/SKILL.md", { kind: "git", repo: G, ref: "main", subdirectory: "skills/x" }],
    ["blob to root SKILL.md", "https://github.com/o/r/blob/main/SKILL.md", { kind: "git", repo: G, ref: "main" }],
    ["blob slash ref", "https://github.com/o/r/blob/release/1.2/x/SKILL.md", { kind: "git", repo: G, ref: "release/1.2", subdirectory: "x" }],
    ["gitlab /-/blob", "https://gitlab.com/g/r/-/blob/main/x/SKILL.md", { kind: "git", repo: "https://gitlab.com/g/r.git", ref: "main", subdirectory: "x" }],
    ["raw SKILL.md becomes git source", "https://raw.githubusercontent.com/o/r/main/skills/x/SKILL.md", { kind: "git", repo: G, ref: "main", subdirectory: "skills/x" }],
    ["raw slash ref", "https://raw.githubusercontent.com/o/r/release/1.2/x/SKILL.md", { kind: "git", repo: G, ref: "release/1.2", subdirectory: "x" }],
    ["raw refs/heads form", "https://raw.githubusercontent.com/o/r/refs/heads/main/x/SKILL.md", { kind: "git", repo: G, ref: "main", subdirectory: "x" }],
    ["raw commit", `https://raw.githubusercontent.com/o/r/${HEX}/x/SKILL.md`, { kind: "git", repo: G, ref: HEX, subdirectory: "x" }],
    ["github archive zip", "https://github.com/o/r/archive/main.zip", { kind: "archive", url: "https://github.com/o/r/archive/main.zip" }],
    ["github archive tar.gz", "https://github.com/o/r/archive/refs/tags/v1.0.tar.gz", { kind: "archive", url: "https://github.com/o/r/archive/refs/tags/v1.0.tar.gz" }],
    ["codeload without extension", "https://codeload.github.com/o/r/zip/refs/heads/main", { kind: "archive", url: "https://codeload.github.com/o/r/zip/refs/heads/main" }],
    ["gitlab archive", "https://gitlab.com/g/r/-/archive/main/r-main.tar.gz", { kind: "archive", url: "https://gitlab.com/g/r/-/archive/main/r-main.tar.gz" }],
    ["scp style", "git@gitlab.com:g/r.git", { kind: "git", repo: "git@gitlab.com:g/r.git" }],
    ["ssh url", "ssh://git@github.com/o/r.git", { kind: "git", repo: "ssh://git@github.com/o/r.git" }],
  ];
  for (const [name, source, expected] of cases) {
    test(name, async () => {
      const result = shape(await parse(source));
      for (const [key, value] of Object.entries(expected)) expect((result as Record<string, unknown>)[key]).toEqual(value);
      for (const key of ["ref", "subdirectory"]) if (!(key in expected)) expect((result as Record<string, unknown>)[key] === undefined || (result as Record<string, unknown>)[key] === "").toBe(true);
    });
  }
  test("provenance names the source kind", async () => {
    expect((await parse("https://github.com/o/r/tree/main/x")).provenance).toEqual({ kind: "git", source: "https://github.com/o/r.git", ref: "main" });
    expect((await parse("https://github.com/o/r/archive/main.zip")).provenance.kind).toBe("archive");
  });
  test("explicit ref and subdirectory override the link", async () => {
    const result = await resolveSkillLink({ source: "https://github.com/o/r", ref: "dev", subdirectory: "s" }, { allowedHosts });
    expect(shape(result)).toEqual({ kind: "git", repo: "https://github.com/o/r.git", ref: "dev", subdirectory: "s" });
  });
  test("a commit link records the commit hint", async () => {
    const result = await parse(`https://github.com/o/r/tree/${HEX}`);
    expect(result.kind === "git" && result.commitHint).toBe(HEX);
  });
  test("commit links need no ref listing", async () => {
    const before = listed; await parse(`https://github.com/o/r/blob/${HEX}/x/SKILL.md`); expect(listed).toBe(before);
  });
});

describe("other whitelisted hosts", () => {
  const options = { allowedHosts: [...allowedHosts, "skills.corp.example"], listRemoteRefs };
  test("archives, single SKILL.md and generic git", async () => {
    expect((await resolveSkillLink({ source: "https://skills.corp.example/pack.tgz" }, options)).kind).toBe("archive");
    expect((await resolveSkillLink({ source: "https://skills.corp.example/pack.tar.gz" }, options)).kind).toBe("archive");
    const md = await resolveSkillLink({ source: "https://skills.corp.example/a/SKILL.md" }, options);
    expect(md).toMatchObject({ kind: "skill_md", url: "https://skills.corp.example/a/SKILL.md", provenance: { kind: "raw" } });
    expect(await resolveSkillLink({ source: "https://skills.corp.example/team/repo.git" }, options)).toMatchObject({ kind: "git", repo: "https://skills.corp.example/team/repo.git", generic: true });
  });
  test("a raw link degrades to a single file when refs cannot be listed", async () => {
    const result = await resolveSkillLink({ source: "https://raw.githubusercontent.com/o/r/main/x/SKILL.md" }, { allowedHosts, listRemoteRefs: async () => { throw new Error("private"); } });
    expect(result).toMatchObject({ kind: "skill_md", url: "https://raw.githubusercontent.com/o/r/main/x/SKILL.md", provenance: { kind: "raw" } });
  });
  test("raw git results keep the single-file fallback", async () => {
    const result = await parse("https://raw.githubusercontent.com/o/r/main/x/SKILL.md");
    expect(result.kind === "git" && result.fallbackSkillMd).toBe("https://raw.githubusercontent.com/o/r/main/x/SKILL.md");
  });
});

describe("failures", () => {
  const cases: Array<[string, string, string]> = [
    ["empty", "   ", "skill_link_invalid"],
    ["not a url", "hello world", "skill_link_invalid"],
    ["control character", "https://github.com/o/r\u0007", "skill_link_invalid"],
    ["github repo with extra segments", "https://github.com/o/r/issues/1", "skill_link_invalid"],
    ["github owner only", "https://github.com/o", "skill_link_invalid"],
    ["tree without ref", "https://github.com/o/r/tree", "skill_link_invalid"],
    ["gitlab dash without tree", "https://gitlab.com/g/r/-/merge_requests/1", "skill_link_invalid"],
    ["traversal segment", "https://github.com/o/r/tree/main/a%2F..%2Fb", "skill_link_invalid"],
    ["blob to a non SKILL.md file", "https://github.com/o/r/blob/main/README.md", "skill_link_not_skill_md"],
    ["blob to directory only", "https://github.com/o/r/blob/main", "skill_link_not_skill_md"],
    ["raw to a non SKILL.md file", "https://raw.githubusercontent.com/o/r/main/x/README.md", "skill_link_not_skill_md"],
    ["unknown branch", "https://github.com/o/r/tree/nope/skills", "skill_ref_not_found"],
    ["unknown branch on blob", "https://github.com/o/r/blob/nope/x/SKILL.md", "skill_ref_not_found"],
    ["host not whitelisted", "https://evil.example/o/r", "skill_source_denied"],
    ["archive host not whitelisted", "https://evil.example/a.zip", "skill_source_denied"],
    ["SKILL.md host not whitelisted", "https://evil.example/SKILL.md", "skill_source_denied"],
    ["scp host not whitelisted", "git@evil.example:o/r.git", "skill_source_denied"],
    ["ssh host not whitelisted", "ssh://git@evil.example/o/r.git", "skill_source_denied"],
    ["lookalike host", "https://github.com.evil.example/o/r", "skill_source_denied"],
    ["subdomain is not implied", "https://api.github.com/o/r", "skill_source_denied"],
    ["http", "http://github.com/o/r", "skill_source_denied"],
    ["http archive", "http://github.com/o/r/archive/main.zip", "skill_source_denied"],
    ["file scheme", "file:///etc/passwd", "skill_source_denied"],
    ["https credentials", "https://user:pw@github.com/o/r", "skill_source_denied"],
    ["https username only", "https://token@github.com/o/r", "skill_source_denied"],
    ["ssh password", "ssh://git:pw@github.com/o/r.git", "skill_source_denied"],
    ["explicit port", "https://github.com:8443/o/r", "skill_source_denied"],
  ];
  for (const [name, source, expected] of cases) test(name, async () => expect(await code(() => parse(source))).toBe(expected));
  test("an unreachable ref listing for a tree link is skill_source_unreachable", async () => {
    expect(await code(() => resolveSkillLink({ source: "https://github.com/o/r/tree/main/x" }, { allowedHosts, listRemoteRefs: async () => { throw new Error("nope"); } }))).toBe("skill_source_unreachable");
    expect(await code(() => resolveSkillLink({ source: "https://github.com/o/r/tree/main/x" }, { allowedHosts }))).toBe("skill_source_unreachable");
  });
  test("an operator list that omits a default host denies it, and an empty list denies everything", async () => {
    expect(await code(() => resolveSkillLink({ source: "https://github.com/o/r" }, { allowedHosts: ["gitlab.com"] }))).toBe("skill_source_denied");
    expect(await code(() => resolveSkillLink({ source: "https://gitlab.com/o/r" }, { allowedHosts: [] }))).toBe("skill_source_denied");
    expect(await code(() => resolveSkillLink({ source: "https://codeload.github.com/o/r/zip/main" }, { allowedHosts: ["gitlab.com"] }))).toBe("skill_source_denied");
  });
  test("messages are Chinese and carry the fixed code", async () => {
    try { await parse("https://evil.example/o/r"); } catch (error) { expect((error as SkillLinkError).code).toBe("skill_source_denied"); expect((error as Error).message).toMatch(/[一-鿿]/u); return; }
    throw new Error("expected failure");
  });
});

describe("helpers", () => {
  test("matchRef prefers the longest segment-wise prefix", () => {
    expect(matchRef(["release", "1.2", "x"], REFS)).toEqual({ ref: "release/1.2", remainder: ["x"] });
    expect(matchRef(["release", "1.20", "x"], REFS)).toEqual({ ref: "release", remainder: ["1.20", "x"] });
    expect(matchRef(["mainx", "a"], REFS)).toBeNull();
  });
  test("redirects: same host, github.com to codeload only, never anywhere else", () => {
    const u = (value: string) => new URL(value);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("https://codeload.github.com/b"), allowedHosts)).toBe(true);
    expect(skillRedirectAllowed(u("https://codeload.github.com/a"), u("https://github.com/b"), allowedHosts)).toBe(false);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("https://github.com/b"), allowedHosts)).toBe(true);
    expect(skillRedirectAllowed(u("https://gitlab.com/a"), u("https://github.com/b"), allowedHosts)).toBe(false);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("https://objects.githubusercontent.com/b"), allowedHosts)).toBe(false);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("https://codeload.github.com/b"), ["gitlab.com"])).toBe(false);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("https://codeload.github.com/b"), allowedHosts, false)).toBe(false);
    expect(skillRedirectAllowed(u("https://github.com/a"), u("http://github.com/b"), allowedHosts)).toBe(false);
  });
});
