import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildZip } from "./helpers/archive-builders.ts";
import { fixture, skillMd } from "./helpers/skill-git-fixture.ts";

const TREE = { source: "https://github.com/org/repo/tree/main/skills" };
const previewDirs = (f: ReturnType<typeof fixture>) => { try { return readdirSync(f.previewDirs()).filter((n) => n.startsWith("preview-")); } catch { return []; } };
const form = (entries: Array<[string, string | File]>) => { const f = new FormData(); for (const [k, v] of entries) f.append(k, v); return f; };

describe("link preview", () => {
  test("a parent-directory tree link previews every nested skill; a subset installs; the preview is consumed", async () => {
    const f = fixture();
    const preview = await f.call("/import/preview", "POST", TREE);
    expect(preview.status).toBe(200);
    expect(preview.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Date.parse(preview.body.expiresAt)).toBeGreaterThan(Date.now());
    expect(preview.body.source).toMatchObject({ kind: "git", repo: "https://github.com/org/repo.git", ref: "main" });
    expect(preview.body.source.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(preview.body.skills.map((s: any) => s.path)).toEqual(["devops/ci", "devops/deploy", "writing/blog"]);
    expect(preview.body.skills[0]).toMatchObject({ name: "ci", description: "ci skill", valid: true, conflict: null, files: 1 });
    expect(preview.body.skills[0].digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.body.skills[0].sizeBytes).toBeGreaterThan(0);
    expect(preview.text).not.toContain(f.base);
    expect(f.library.list()).toEqual([]);
    expect(previewDirs(f)).toHaveLength(1);

    const installed = await f.call("/import", "POST", { token: preview.body.token, select: [{ path: "devops/ci" }, { path: "writing/blog" }] });
    expect(installed.status).toBe(201);
    expect(installed.body.entries.map((e: any) => e.name).sort()).toEqual(["blog", "ci"]);
    expect(f.library.list().map((e) => e.name)).toEqual(["blog", "ci"]);
    expect(previewDirs(f)).toEqual([]);
    // the token is single use
    const again = await f.call("/import", "POST", { token: preview.body.token, select: [{ path: "devops/deploy" }] });
    expect([again.status, again.body.code]).toEqual([410, "preview_expired"]);
  });

  test("an expired token is refused with 410 and its directory removed; unknown tokens too", async () => {
    let clock = 1_000_000;
    const f = fixture({ now: () => clock });
    const preview = await f.call("/import/preview", "POST", TREE);
    clock += 5 * 60_000 + 1;
    const late = await f.call("/import", "POST", { token: preview.body.token, select: [{ path: "devops/ci" }] });
    expect([late.status, late.body.code]).toEqual([410, "preview_expired"]);
    expect(previewDirs(f)).toEqual([]);
    const unknown = await f.call("/import", "POST", { token: "A".repeat(43), select: [{ path: "x" }] });
    expect([unknown.status, unknown.body.code]).toEqual([410, "preview_expired"]);
    const malformed = await f.call("/import", "POST", { token: "../../etc", select: [{ path: "x" }] });
    expect(malformed.status).toBe(400);
  });

  test("expired previews are swept at the next preview, and every leftover at the first request of a new handler", async () => {
    let clock = 1_000_000;
    const f = fixture({ now: () => clock });
    await f.call("/import/preview", "POST", TREE);
    clock += 6 * 60_000;
    await f.call("/import/preview", "POST", TREE);
    expect(previewDirs(f)).toHaveLength(1);
    const stale = join(f.previewDirs(), "preview-" + "B".repeat(43));
    mkdirSync(stale, { recursive: true });
    expect(existsSync(stale)).toBe(true);
    const { createSkillLibraryHandler } = await import("../src/skills/skill-library-http.ts");
    const handler = createSkillLibraryHandler({ kind: "worker", root: f.data, accountId: "alice", sourceResolver: f.resolver, now: () => clock });
    await handler(new Request("http://console.test/api/admin/v1/skill-library"));
    expect(previewDirs(f)).toEqual([]);
  });

  test("changed content after the preview is refused with 409 and installs nothing", async () => {
    const f = fixture();
    const preview = await f.call("/import/preview", "POST", TREE);
    const dir = readdirSync(f.previewDirs()).find((n) => n.startsWith("preview-"))!;
    writeFileSync(join(f.previewDirs(), dir, "package", "devops", "ci", "SKILL.md"), skillMd("ci", "tampered"));
    const response = await f.call("/import", "POST", { token: preview.body.token, select: [{ path: "devops/deploy" }, { path: "devops/ci" }] });
    expect([response.status, response.body.code]).toEqual([409, "preview_changed"]);
    expect(f.library.list()).toEqual([]);
  });

  test("conflicts are reported per skill; overwrite is decided per skill", async () => {
    const f = fixture({ agentConflict: (_owner, name) => name === "blog" ? { where: "agent:writer", digest: "d".repeat(64) } : null });
    await f.call("/import", "POST", { source: "https://github.com/org/repo/tree/main/skills/devops/ci" });
    const existing = f.library.list()[0]!;
    f.git("rm", "-q", "-r", "skills/devops/ci"); // keep the repo moving
    f.commit();
    write(f.repo, "skills/devops/ci/SKILL.md", skillMd("ci", "ci v2"));
    f.commit();
    const preview = await f.call("/import/preview", "POST", TREE);
    const byName = Object.fromEntries(preview.body.skills.map((s: any) => [s.name, s]));
    expect(byName.ci.conflict).toEqual({ where: "library", digest: existing.digest });
    expect(byName.blog.conflict).toEqual({ where: "agent:writer", digest: "d".repeat(64) });
    expect(byName.deploy.conflict).toBeNull();
    const skipped = await f.call("/import", "POST", { token: preview.body.token, select: [{ path: "devops/ci" }, { path: "devops/deploy" }] });
    expect(skipped.status).toBe(207);
    expect(skipped.body.entries.map((e: any) => e.name)).toEqual(["deploy"]);
    expect(skipped.body.failures[0]).toMatchObject({ code: "skill_exists" });
    const second = await f.call("/import/preview", "POST", TREE);
    const overwritten = await f.call("/import", "POST", { token: second.body.token, select: [{ path: "devops/ci", overwrite: true }] });
    expect(overwritten.status).toBe(201);
    expect(f.library.list().find((e) => e.name === "ci")!.description).toBe("ci v2");
  });

  test("a link that is not allowed or unreachable keeps its fixed code", async () => {
    const f = fixture();
    const denied = await f.call("/import/preview", "POST", { source: "https://evil.example.com/o/r" });
    expect([denied.status, denied.body.code]).toEqual([403, "skill_source_denied"]);
  });
});

describe("upload preview", () => {
  const zip = () => buildZip([
    { name: "pack/alpha/SKILL.md", data: skillMd("alpha") },
    { name: "pack/beta/SKILL.md", data: skillMd("beta") },
    { name: "pack/broken/SKILL.md", data: "---\nname: broken\n---\nno description\n" },
  ]);

  test("multipart to /import/preview and /upload?preview=1, install by token, invalid entries flagged", async () => {
    const f = fixture();
    for (const path of ["/import/preview", "/upload?preview=1"]) {
      const preview = await f.call(path, "POST", form([["archive", new File([zip() as never], "pack.zip")]]));
      expect(preview.status).toBe(200);
      expect(preview.body.source).toEqual({ kind: "upload" });
      const byName = Object.fromEntries(preview.body.skills.map((s: any) => [s.name, s]));
      expect(Object.keys(byName).sort()).toEqual(["alpha", "beta", "broken"]);
      expect(byName.broken.valid).toBe(false);
      expect(byName.broken.problem).toContain("SKILL.md");
      expect(preview.text).not.toContain(f.base);
      expect(f.library.list()).toEqual([]);
      const result = await f.call(path.startsWith("/upload") ? "/upload" : "/import", "POST", {
        token: preview.body.token, select: [{ path: byName.alpha.path }, { path: byName.broken.path }],
      });
      expect(result.status).toBe(207);
      expect(result.body.entries.map((e: any) => e.name)).toEqual(["alpha"]);
      expect(result.body.failures).toHaveLength(1);
      expect(f.library.list().map((e) => e.source)).toEqual(["upload:pack.zip"]);
      await f.call("/alpha", "DELETE");
    }
    expect(previewDirs(f)).toEqual([]);
  });

  test("a bare SKILL.md and a folder preview too", async () => {
    const f = fixture();
    const md = await f.call("/import/preview", "POST", form([["skill_md", new File([skillMd("solo")], "SKILL.md")]]));
    expect(md.body.skills).toHaveLength(1);
    expect(md.body.skills[0]).toMatchObject({ name: "solo", path: ".", valid: true });
    const folder = await f.call("/import/preview", "POST", form([
      ["files", new File([skillMd("fold")], "SKILL.md")], ["paths", "fold/SKILL.md"],
      ["files", new File(["n"], "notes.md")], ["paths", "fold/refs/notes.md"],
    ]));
    expect(folder.body.skills[0]).toMatchObject({ name: "fold", files: 2 });
  });
});

function write(repo: string, path: string, content: string) { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), content); }

describe("access levels in previews", () => {
  const md = (name: string, extra = "") => `---\nname: ${name}\ndescription: ${name} d\n${extra}---\nbody\n`;
  test("each previewed skill carries its declaration, evidence and level; an invalid declaration is a readable problem", async () => {
    const f = fixture();
    const zip = buildZip([
      { name: "pack/reader/SKILL.md", data: md("reader", "voxloom-access: read\n") },
      { name: "pack/plain/SKILL.md", data: md("plain") },
      { name: "pack/sender/SKILL.md", data: md("sender", "voxloom-access: read\nallowed-tools: robot_push.send\n") },
      { name: "pack/runner/SKILL.md", data: md("runner", "voxloom-access: read\n") },
      { name: "pack/runner/scripts/go.sh", data: "#!/bin/sh\n" },
      { name: "pack/odd/SKILL.md", data: md("odd", "voxloom-access: nope\n") },
    ]);
    const preview = await f.call("/import/preview", "POST", form([["archive", new File([zip as never], "pack.zip")]]));
    expect(preview.status).toBe(200);
    const byName = Object.fromEntries(preview.body.skills.map((s: any) => [s.name === "(根目录)" ? s.path : s.name, s]));
    expect(byName.reader).toMatchObject({ level: "read", access: { declared: "read", detected: { level: "read", evidence: [] } } });
    expect(byName.plain).toMatchObject({ level: "write", access: { declared: null } });
    expect(byName.sender).toMatchObject({ level: "high" });
    expect(byName.sender.access.detected.evidence).toEqual(["allowed-tools 含发送类工具 robot_push.send"]);
    expect(byName.runner.access.detected.evidence).toEqual(["包内含 scripts/ 目录"]);
    expect(byName.runner.level).toBe("write");
    expect(byName["pack/odd"] ?? byName.odd).toMatchObject({ valid: false, problem: expect.stringContaining("voxloom-access") });
  });
});
