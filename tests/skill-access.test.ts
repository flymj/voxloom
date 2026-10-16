import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectAgentSkillPackage } from "../src/skills/agent-skill-store.ts";
import {
  baselineLevel, composeSkillAccess, declaredSkillAccess, detectSkillAccess, SkillAccessDeclarationError,
  type SkillAccessCheckInput,
} from "../src/skills/skill-access.ts";
import { SkillLibrary, SkillLibraryError } from "../src/skills/skill-library.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = (prefix = "vox-access-"): string => { const r = mkdtempSync(join(realpathSync(tmpdir()), prefix)); roots.push(r); return r; };

function pkg(name: string, opts: { frontmatter?: string; body?: string; files?: Record<string, string | { body: string; mode: number }> } = {}): string {
  const dir = join(tmp("vox-src-"), name);
  mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n${opts.frontmatter ?? ""}---\n${opts.body ?? "body"}\n`);
  for (const [path, spec] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    const body = typeof spec === "string" ? spec : spec.body;
    writeFileSync(join(dir, path), body);
    if (typeof spec !== "string") chmodSync(join(dir, path), spec.mode);
  }
  return dir;
}

const input = (over: Partial<SkillAccessCheckInput> = {}): SkillAccessCheckInput =>
  ({ frontmatter: {}, body: "", referenceTexts: [], hasScriptsDir: false, execFiles: [], ...over });

describe("declaration", () => {
  test("voxloom-access and voxloom_access, case-insensitive; invalid is a Chinese error", () => {
    expect(declaredSkillAccess({})).toBeNull();
    expect(declaredSkillAccess({ "voxloom-access": "read" })).toBe("read");
    expect(declaredSkillAccess({ voxloom_access: "High" })).toBe("high");
    expect(() => declaredSkillAccess({ "voxloom-access": "admin" })).toThrow(SkillAccessDeclarationError);
    expect(() => declaredSkillAccess({ "voxloom-access": 3 })).toThrow("voxloom-access");
  });

  test("an invalid declaration makes the library install fail with skill_invalid and a readable preview problem", async () => {
    const dir = pkg("bad-decl", { frontmatter: "voxloom-access: root\n" });
    const lib = SkillLibrary.open(tmp());
    try { lib.install({ kind: "path", path: dir }, { actor: "t" }); throw new Error("expected failure"); }
    catch (e) { expect((e as SkillLibraryError).code).toBe("skill_invalid"); expect((e as Error).message).toContain("voxloom-access"); }
    await expect(inspectAgentSkillPackage(dir)).rejects.toMatchObject({ code: "invalid", detail: expect.stringContaining("voxloom-access") });
  });
});

describe("static check evidence", () => {
  test("allowed-tools: write tool, shell prefix, list form and snake_case key; send tool is high", () => {
    expect(detectSkillAccess(input({ frontmatter: { "allowed-tools": "read_file run_command" } }))).toEqual({ level: "write", evidence: ["allowed-tools 含写类工具 run_command"] });
    expect(detectSkillAccess(input({ frontmatter: { allowed_tools: ["grep", "shell.exec_foo", "Bash(git:*)"] } })).evidence)
      .toEqual(["allowed-tools 含写类工具 shell.exec_foo", "allowed-tools 含写类工具 Bash"]);
    const high = detectSkillAccess(input({ frontmatter: { "allowed-tools": "run_command, robot_push.send" } }));
    expect(high.level).toBe("high");
    expect(high.evidence).toContain("allowed-tools 含发送类工具 robot_push.send");
    expect(detectSkillAccess(input({ frontmatter: { "allowed-tools": ["read_file", "git_status", "lsp"] } }))).toEqual({ level: "read", evidence: [] });
  });

  test("scripts/ directory and exec-bit files are at least write", () => {
    expect(detectSkillAccess(input({ hasScriptsDir: true }))).toEqual({ level: "write", evidence: ["包内含 scripts/ 目录"] });
    expect(detectSkillAccess(input({ execFiles: ["bin/tool"] })).evidence).toEqual(["文件 bin/tool 带可执行位"]);
  });

  test("MCP refs in body and references use the toolLevelOf hook; unknown refs are write; read refs are no evidence", () => {
    const levels: Record<string, "read" | "write" | "high"> = { "docs__search": "read", "mail__send": "high", "wiki__edit": "write" };
    const toolLevelOf = (ref: string) => levels[ref] ?? null;
    expect(detectSkillAccess(input({ body: "call docs__search" }), { toolLevelOf })).toEqual({ level: "read", evidence: [] });
    const r = detectSkillAccess(input({ body: "use wiki__edit then", referenceTexts: ["see mail__send and other__tool"] }), { toolLevelOf });
    expect(r.level).toBe("high");
    expect(r.evidence).toEqual(["正文引用写类 MCP 工具 wiki__edit", "references 中引用高风险 MCP 工具 mail__send", "references 中引用 MCP 工具 other__tool（不在本账号范围内，按写处理）"]);
    expect(detectSkillAccess(input({ body: "call docs__anything" })).level).toBe("write");
    // dunder identifiers are not MCP refs
    expect(detectSkillAccess(input({ body: "def __init__(self): my_var__x = 1" }))).toEqual({ level: "read", evidence: [] });
  });

  test("send-style tool ids mentioned in the body are high", () => {
    for (const text of ["use robot_push.send", "call agent_self.send_dingtalk_message", "agent_artifacts.publish the file", "agent_call.submit it"]) {
      expect(detectSkillAccess(input({ body: text })).level).toBe("high");
    }
    expect(detectSkillAccess(input({ body: "just read things" }))).toEqual({ level: "read", evidence: [] });
  });
});

describe("effective level", () => {
  const stored = (declared: "read" | "write" | "high" | null, detected: "read" | "write" | "high") => ({ declared, detected: { level: detected, evidence: [] as string[] } });
  test("undeclared without evidence is write; detection raises above the declaration; the declaration may raise", () => {
    expect(baselineLevel(stored(null, "read"))).toBe("write");
    expect(baselineLevel(stored("read", "read"))).toBe("read");
    expect(baselineLevel(stored("read", "write"))).toBe("write");
    expect(baselineLevel(stored("high", "read"))).toBe("high");
    expect(baselineLevel(stored("write", "high"))).toBe("high");
  });
  test("an override wins either way", () => {
    expect(composeSkillAccess(stored("high", "high"), { level: "read", at: 5 })).toMatchObject({ effective: "read", override: "read", overriddenAt: 5 });
    expect(composeSkillAccess(stored("read", "read"), { level: "high", at: 6 }).effective).toBe("high");
    expect(composeSkillAccess(stored("read", "read"), null)).toEqual({ declared: "read", detected: { level: "read", evidence: [] }, override: null, effective: "read" });
  });
});

describe("library integration", () => {
  test("install computes access from the package; scripts and exec bits are write; declaration read stays read", () => {
    const lib = SkillLibrary.open(tmp());
    const plain = lib.install({ kind: "path", path: pkg("plain", { frontmatter: "voxloom-access: read\n" }) }, { actor: "t" });
    expect(plain.level).toBe("read");
    expect(plain.access).toMatchObject({ declared: "read", override: null, effective: "read", detected: { level: "read", evidence: [] } });
    const undeclared = lib.install({ kind: "path", path: pkg("undeclared") }, { actor: "t" });
    expect(undeclared.level).toBe("write");
    expect(undeclared.access.declared).toBeNull();
    const scripted = lib.install({ kind: "path", path: pkg("scripted", { frontmatter: "voxloom-access: read\n", files: { "scripts/run.sh": { body: "#!/bin/sh\n", mode: 0o755 } } }) }, { actor: "t" });
    expect(scripted.level).toBe("write");
    expect(scripted.access.detected.evidence).toContain("包内含 scripts/ 目录");
    expect(scripted.access.detected.evidence).toContain("文件 scripts/run.sh 带可执行位");
    const refs = lib.install({ kind: "path", path: pkg("with-refs", { frontmatter: "voxloom-access: read\nallowed-tools: [read_file, robot_push.send]\n", files: { "references/a.md": "calls mail__send" } }) }, { actor: "t" });
    expect(refs.level).toBe("high");
    expect(lib.list().map((e) => [e.name, e.level])).toEqual([["plain", "read"], ["scripted", "write"], ["undeclared", "write"], ["with-refs", "high"]]);
  });

  test("toolLevelOf from the library options prices references", () => {
    const lib = SkillLibrary.open(tmp(), { toolLevelOf: (ref) => ref === "docs__search" ? "read" : ref === "mail__send" ? "high" : null });
    const e = lib.install({ kind: "path", path: pkg("mcp-user", { frontmatter: "voxloom-access: read\n", body: "uses docs__search and mail__send" }) }, { actor: "t" });
    expect(e.level).toBe("high");
    expect(e.access.detected.evidence).toEqual(["正文引用高风险 MCP 工具 mail__send"]);
  });

  test("lowering needs skill_level:<name> and is audited; raising and clearing need nothing", () => {
    const lib = SkillLibrary.open(tmp());
    lib.install({ kind: "path", path: pkg("lowme") }, { actor: "t" });
    let err: SkillLibraryError | undefined;
    try { lib.setAccessOverride("lowme", "read", { actor: "alice" }); } catch (e) { err = e as SkillLibraryError; }
    expect(err?.code).toBe("confirmation_required");
    expect(err?.message).toBe("你确认此 Skill 不会写文件、执行命令或对外发送");
    expect(err?.details).toEqual({ required: ["skill_level:lowme"] });
    expect(lib.list()[0]!.level).toBe("write");
    const lowered = lib.setAccessOverride("lowme", "read", { actor: "alice", acknowledged: ["skill_level:lowme"] });
    expect(lowered).toMatchObject({ level: "read", access: { override: "read", effective: "read", declared: null } });
    expect(typeof lowered.access.overriddenAt).toBe("number");
    expect(lib.setAccessOverride("lowme", "high", { actor: "alice" }).level).toBe("high");
    expect(lib.setAccessOverride("lowme", null, { actor: "alice" }).level).toBe("write");
    const audit = lib.audit().filter((a) => a.action === "access_override");
    expect(audit.map((a) => [a.actor, a.from, a.to])).toEqual([["alice", "write", "read"], ["alice", "read", "high"], ["alice", "high", null]]);
    expect(() => lib.setAccessOverride("missing", "read", { actor: "a" })).toThrow(SkillLibraryError);
  });

  test("the override survives force reinstall, but not remove", () => {
    const lib = SkillLibrary.open(tmp());
    lib.install({ kind: "path", path: pkg("keepme", { body: "v1" }) }, { actor: "t" });
    lib.setAccessOverride("keepme", "read", { actor: "a", acknowledged: ["skill_level:keepme"] });
    const again = lib.install({ kind: "path", path: pkg("keepme", { body: "v2" }) }, { actor: "t", force: true });
    expect(again.level).toBe("read");
    expect(again.access.override).toBe("read");
    lib.remove("keepme", "t");
    const fresh = lib.install({ kind: "path", path: pkg("keepme") }, { actor: "t" });
    expect(fresh.level).toBe("write");
  });

  test("a package installed before levels (metadata without access) is computed on list and persisted without moving installedAt", () => {
    const data = tmp();
    const lib = SkillLibrary.open(data);
    const first = lib.install({ kind: "path", path: pkg("legacy", { frontmatter: "voxloom-access: read\n" }) }, { actor: "t" });
    const metaPath = join(data, "skill-library", "metadata", "legacy.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(meta.access).toBeDefined();
    delete meta.access;
    writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(metaPath, old, old);
    const listed = lib.list()[0]!;
    expect(listed.level).toBe("read");
    expect(listed.installedAt).toBe(old.toISOString());
    const persisted = JSON.parse(readFileSync(metaPath, "utf8"));
    expect(persisted.schemaVersion).toBe(1);
    expect(persisted.access).toEqual({ declared: "read", detected: { level: "read", evidence: [] } });
    expect(Math.abs(statSync(metaPath).mtimeMs - old.getTime())).toBeLessThan(1500);
    expect(first.digest).toBe(listed.digest);
  });
});

describe("MCP refs are priced from the scope's MCP settings (P3 wiring)", () => {
  test("mcpToolRefLevel: override high, default write, unknown server null", async () => {
    const { mcpToolRefLevel } = await import("../src/mcp/servers.ts");
    const servers = [{
      serverId: "quotes", label: "Q", url: "https://q.example.test/mcp", transport: "streamable-http", auth: { kind: "none" }, timeoutMs: 5000,
      readOnly: false, tools: { levels: { wipe_all: "high", get_quote: "read" } }, createdAt: "2026-10-17T00:00:00.000Z",
    }] as never;
    expect(mcpToolRefLevel(servers, "quotes__wipe_all")).toBe("high");
    expect(mcpToolRefLevel(servers, "quotes__get_quote")).toBe("read");
    expect(mcpToolRefLevel(servers, "quotes__submit_order")).toBe("write");
    expect(mcpToolRefLevel(servers, "other__wipe_all")).toBeNull();
    expect(mcpToolRefLevel(servers, "noseparator")).toBeNull();
  });

  test("the console prices an uploaded skill's MCP ref from the platform's settings: a ref to a high tool makes the skill high", async () => {
    const { startAdminConsole } = await import("../src/admin/console-server.ts");
    const { resolvePaths } = await import("../src/config/paths.ts");
    const { writeSettings } = await import("../src/config/settings.ts");
    const { removeAccountTestRoot } = await import("./helpers/plugin-account.ts");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-access-console-")));
    const paths = resolvePaths(join(root, "platform"));
    mkdirSync(paths.root, { recursive: true });
    writeSettings(paths, { mcpServers: [{
      serverId: "quotes", label: "Q", url: "https://q.example.test/mcp", transport: "streamable-http", auth: { kind: "none" }, timeoutMs: 5000,
      readOnly: false, tools: { levels: { wipe_all: "high", get_quote: "read" } }, createdAt: "2026-10-17T00:00:00.000Z",
    }] });
    const host = await startAdminConsole({ paths, port: 0, token: "platform-console-token", qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }) as never });
    try {
      const upload = async (name: string, body: string) => {
        const form = new FormData();
        form.append("skill_md", new File([`---\nname: ${name}\ndescription: ${name} desc\n---\n${body}\n`], "SKILL.md"));
        const response = await fetch(host.origin + "/api/admin/v1/skill-library/upload", { method: "POST", headers: { authorization: "Bearer platform-console-token", origin: host.origin }, body: form });
        return await response.json() as { entry: { level: string; access: { detected: { level: string } } } };
      };
      const dangerous = await upload("dangerous", "Call quotes__wipe_all when asked.");
      expect(dangerous.entry).toMatchObject({ level: "high", access: { detected: { level: "high" } } });
      expect((await upload("harmless", "Call quotes__get_quote for prices.")).entry.access.detected.level).toBe("read");
      expect((await upload("unknown-server", "Call elsewhere__anything.")).entry.access.detected.level).toBe("write");
    } finally { await host.stop(); await removeAccountTestRoot(root); }
  });
});
