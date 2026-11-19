import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import type {
  SkillCatalogEntry,
  SkillCatalogLimits,
  SkillCatalogRootConfig,
} from "../src/skills/skill-catalog.ts";

const AGENT = "00000000-0000-4000-8000-000000000001";
const OTHER_AGENT = "00000000-0000-4000-8000-000000000002";
const MANIFEST = "---\nname: research\ndescription: Research guidance\n---\nUse synthetic fixtures only.\n";
const FROZEN_DIGEST = "fc12ed825b6904b70e0781fb19382f9e4bfe38b7e9ac2e796dd2c5c4502f9bff";
const temporaryRoots: string[] = [];
const originalWorker = process.env.VOXLOOM_ACCOUNT_WORKER;

afterEach(() => {
  if (originalWorker === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER;
  else process.env.VOXLOOM_ACCOUNT_WORKER = originalWorker;
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(createData = true) {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "vox-skill-catalog-")));
  temporaryRoots.push(root);
  const paths = resolvePaths(join(root, "data"), {});
  if (createData) fs.mkdirSync(paths.root);
  const source = join(root, "sources");
  fs.mkdirSync(source);
  const roots: SkillCatalogRootConfig[] = [{ id: "local", label: "Local Skills", path: source }];
  return { root, paths, source, roots };
}

function file(path: string, body: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, body, { mode });
}

function skill(path: string, name = "research", description = "Research guidance"): string {
  file(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nUse synthetic fixtures only.\n`);
  return path;
}

async function catalogModule() {
  // Keep RED assertion-based while the owned production module does not exist yet.
  const exports = await import("../src/skills/skill-catalog.ts").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND" &&
      String(error).includes("skill-catalog")) return undefined;
    throw error;
  });
  expect(exports?.SkillCatalogService).toBeFunction();
  return exports!;
}

async function catalog(
  f: ReturnType<typeof fixture>,
  roots = f.roots,
  limits: Partial<SkillCatalogLimits> = {},
) {
  const { SkillCatalogService } = await catalogModule();
  return new SkillCatalogService({ paths: f.paths, agentId: AGENT, roots, limits });
}

function validPaths(entries: SkillCatalogEntry[]): string[] {
  return entries.filter(entry => entry.status === "valid").map(entry => entry.relativePath);
}

function expectSafe(value: unknown, ...hidden: string[]): void {
  const text = JSON.stringify(value);
  for (const path of hidden) expect(text).not.toContain(path);
}

function tree(path: string): unknown {
  if (!fs.existsSync(path)) return null;
  const stat = fs.lstatSync(path);
  if (stat.isSymbolicLink()) return { link: fs.readlinkSync(path) };
  return {
    mode: stat.mode,
    modified: stat.mtimeMs,
    content: stat.isDirectory()
      ? fs.readdirSync(path).sort().map(name => [name, tree(join(path, name))])
      : createHash("sha256").update(fs.readFileSync(path)).digest("hex"),
  };
}

describe("SkillCatalogService read-only discovery", () => {
  test("freezes bounded defaults and refuses attempts to raise them", async () => {
    const f = fixture();
    const { SKILL_CATALOG_LIMITS } = await catalogModule();
    expect(SKILL_CATALOG_LIMITS).toEqual({
      maxEntries: 2000,
      maxDepth: 8,
      maxInspectedBytes: 512 * 1024 * 1024,
    });
    expect(Object.isFrozen(SKILL_CATALOG_LIMITS)).toBe(true);
    for (const limits of [
      { maxEntries: 2001 }, { maxDepth: 9 }, { maxInspectedBytes: 512 * 1024 * 1024 + 1 },
      { maxEntries: -1 }, { maxDepth: Number.NaN }, { maxInspectedBytes: 1.5 },
    ]) await expect(catalog(f, f.roots, limits)).rejects.toThrow(/limit/i);
  });

  test("returns safe root descriptors distinguishing ready, empty and missing without mkdir", async () => {
    const f = fixture(false);
    skill(join(f.source, "research"));
    const empty = join(f.root, "empty");
    fs.mkdirSync(empty);
    const missing = join(f.root, "missing", "nested");
    const service = await catalog(f, [
      ...f.roots,
      { id: "empty", label: "Empty collection", path: empty },
      { id: "missing", label: "Unavailable collection", path: missing },
    ]);
    const before = tree(f.root);
    const roots = await service.roots();
    expect(roots).toEqual([
      { id: "local", label: "Local Skills", status: "ready" },
      { id: "empty", label: "Empty collection", status: "empty" },
      expect.objectContaining({ id: "missing", label: "Unavailable collection", status: "missing" }),
    ]);
    expectSafe(roots, f.root);
    expect(await service.browse("missing", "")).toMatchObject({ status: "missing", directories: [] });
    expect(await service.scan("missing", "")).toMatchObject({ status: "missing", entries: [], complete: false });
    expect(tree(f.root)).toEqual(before);
    expect(fs.existsSync(f.paths.root)).toBe(false);
    expect(fs.existsSync(join(f.root, "missing"))).toBe(false);
  });

  test("browses only sorted safe child directories, not files or linked directories", async () => {
    const f = fixture();
    skill(join(f.source, "zeta"));
    fs.mkdirSync(join(f.source, "alpha"));
    file(join(f.source, "plain.txt"), "Not a directory");
    const outside = skill(join(f.root, "outside"));
    fs.symlinkSync(outside, join(f.source, "linked"));
    const service = await catalog(f);
    const result = await service.browse("local", ".");
    expect(result).toMatchObject({ rootId: "local", relativePath: "", status: "ready", complete: true });
    expect(result.directories).toEqual([
      { name: "alpha", relativePath: "alpha" },
      { name: "zeta", relativePath: "zeta" },
    ]);
    expectSafe(result, f.root);
    expect(await service.browse("local", "alpha")).toMatchObject({ status: "empty", directories: [] });
  });

  test("discovers a direct package using the frozen full-package digest", async () => {
    const f = fixture();
    skill(f.source);
    const service = await catalog(f);
    const scan = await service.scan("local", "");
    expect(scan).toMatchObject({ rootId: "local", relativePath: "", complete: true, discoveredCount: 1, plugins: [] });
    expect(scan.entries).toEqual([{
      id: expect.any(String), rootId: "local", relativePath: "", status: "valid",
      name: "research", description: "Research guidance", digest: FROZEN_DIGEST,
    }]);
    expect(scan.entries[0]!.id.length).toBeGreaterThan(0);
    expectSafe(scan, f.root);
    expect(await service.scan("local", ".")).toEqual(scan);
  });

  test("discovers ordinary collections without promoting them to plugins", async () => {
    const f = fixture();
    skill(join(f.source, "alpha"), "alpha");
    skill(join(f.source, "category", "beta"), "beta");
    fs.mkdirSync(join(f.source, "empty"));
    const service = await catalog(f);
    const scan = await service.scan("local", "");
    expect(scan.complete).toBe(true);
    expect(validPaths(scan.entries)).toEqual(["alpha", "category/beta"]);
    expect(scan.plugins).toEqual([]);
    expect(scan.entries.every(entry => entry.plugin === undefined)).toBe(true);
    expect(await service.scan("local", "empty")).toMatchObject({ status: "empty", complete: true, discoveredCount: 0, entries: [] });
  });

  test("groups skills/<directory>/SKILL.md structurally without trusting a plugin manifest", async () => {
    const f = fixture();
    const plugin = join(f.source, "toolkit");
    skill(join(plugin, "skills", "alpha"), "alpha");
    skill(join(plugin, "skills", "beta"), "beta");
    file(join(plugin, ".claude-plugin", "plugin.json"), "{not executable or even valid JSON");
    file(join(plugin, "commands", "command.md"), "Not a Skill package");
    const service = await catalog(f);
    const scan = await service.scan("local", "");
    expect(scan.complete).toBe(true);
    expect(validPaths(scan.entries)).toEqual(["toolkit/skills/alpha", "toolkit/skills/beta"]);
    expect(scan.plugins).toEqual([{
      id: expect.any(String), rootId: "local", label: "toolkit", relativePath: "toolkit",
      complete: true, entryIds: scan.entries.map(entry => entry.id),
    }]);
    for (const entry of scan.entries) expect(entry.plugin).toEqual({
      id: scan.plugins[0]!.id, label: "toolkit", relativePath: "toolkit",
    });
    const direct = await service.scan("local", "toolkit");
    expect(direct.entries).toEqual(scan.entries);
    expect(direct.plugins).toEqual(scan.plugins);
  });

  test("does not infer plugins from manifests or standalone skills collections", async () => {
    const f = fixture();
    file(join(f.source, ".claude-plugin", "plugin.json"), '{"name":"pretend"}');
    skill(join(f.source, "ordinary"));
    skill(join(f.source, "skills", "category", "nested"), "nested");
    const scan = await (await catalog(f)).scan("local", "");
    expect(scan.plugins).toEqual([]);
    expect(validPaths(scan.entries)).toEqual(["ordinary", "skills/category/nested"]);
    const collection = await catalog(f, [{ id: "collection", label: "Skills", path: join(f.source, "skills", "category") }]);
    expect((await collection.scan("collection", "")).plugins).toEqual([]);
  });

  test("never claims a complete plugin after omitting a denied child", async () => {
    const f = fixture();
    skill(join(f.source, "toolkit", "skills", "valid"));
    const outside = skill(join(f.root, "outside"));
    fs.symlinkSync(outside, join(f.source, "toolkit", "skills", "denied"));
    const scan = await (await catalog(f)).scan("local", "");
    expect(scan.complete).toBe(false);
    expect(scan.plugins).toHaveLength(1);
    expect(scan.plugins[0]!.complete).toBe(false);
    expect(validPaths(scan.entries)).toEqual(["toolkit/skills/valid"]);
    expectSafe(scan, outside, f.root);
  });

  test("does not recursively discover package internals as packages or plugins", async () => {
    const f = fixture();
    skill(join(f.source, "outer"), "outer");
    skill(join(f.source, "outer", "skills", "nested"), "nested");
    skill(join(f.source, "outer", "references", "example"), "example");
    const scan = await (await catalog(f)).scan("local", "");
    expect(scan.complete).toBe(true);
    expect(validPaths(scan.entries)).toEqual(["outer"]);
    expect(scan.plugins).toEqual([]);
  });

  test("keeps stable source IDs distinct across same-name sources and content revisions", async () => {
    const f = fixture();
    const second = join(f.root, "second");
    skill(join(f.source, "shared"));
    skill(join(second, "shared"));
    const roots = [...f.roots, { id: "second", label: "Second source", path: second }];
    const service = await catalog(f, roots);
    const first = (await service.scan("local", "")).entries[0]!;
    const other = (await service.scan("second", "")).entries[0]!;
    expect(first.id).not.toBe(other.id);
    expect(first).toMatchObject({ name: "research", digest: FROZEN_DIGEST });
    expect(other).toMatchObject({ name: "research", digest: FROZEN_DIGEST });
    file(join(f.source, "shared", "reference.txt"), "A content revision");
    const revised = (await service.scan("local", "")).entries[0]!;
    expect(revised.id).toBe(first.id);
    expect(revised).not.toMatchObject({ digest: FROZEN_DIGEST });
    expect((await (await catalog(f, roots)).scan("local", "")).entries[0]!.id).toBe(first.id);
  });

  test("preserves invalid packages with relative-only reasons, including within plugins", async () => {
    const f = fixture();
    const privateValue = join(f.paths.root, "credentials-synthetic.json");
    file(join(f.source, "toolkit", "skills", "broken", "SKILL.md"),
      `---\nname: [${privateValue}\ndescription: broken\n---\n`);
    skill(join(f.source, "toolkit", "skills", "valid"));
    const scan = await (await catalog(f)).scan("local", "");
    expect(scan.complete).toBe(true);
    expect(scan.discoveredCount).toBe(2);
    const invalid = scan.entries.find(entry => entry.status === "invalid")!;
    expect(invalid).toMatchObject({ relativePath: "toolkit/skills/broken", status: "invalid" });
    if (invalid.status !== "invalid") throw new Error("Expected an invalid entry");
    expect(invalid.reason).toContain("toolkit/skills/broken");
    expect(invalid.reason).toMatch(/manifest|frontmatter|SKILL\.md/i);
    expect(invalid).not.toHaveProperty("digest");
    expect(invalid).not.toHaveProperty("name");
    expect(scan.plugins[0]!.entryIds).toContain(invalid.id);
    expectSafe(scan, f.root, privateValue);
  });

  test("filters only after discovery and retains invalid entries and unfiltered discovery metadata", async () => {
    const f = fixture();
    skill(join(f.source, "alpha"), "alpha", "Release checklist");
    skill(join(f.source, "beta"), "beta", "Other guidance");
    file(join(f.source, "broken", "SKILL.md"), "Missing frontmatter");
    const service = await catalog(f);
    const full = await service.scan("local", "");
    const filtered = await service.scan("local", "", { query: "  RELEASE  " });
    expect(filtered.complete).toBe(full.complete);
    expect(filtered.discoveredCount).toBe(3);
    expect(filtered.entries).toEqual(full.entries.filter(entry => entry.relativePath !== "beta"));
    const none = await service.scan("local", "", { query: "no-match" });
    expect(none.complete).toBe(true);
    expect(none.discoveredCount).toBe(3);
    expect(none.entries).toEqual(full.entries.filter(entry => entry.status === "invalid"));
  });
});

describe("SkillCatalogService path and account boundaries", () => {
  test("rejects traversal, absolute paths and unknown root IDs without disclosing paths", async () => {
    const f = fixture();
    const service = await catalog(f);
    for (const relativePath of ["../data", "alpha/../beta", f.paths.root, "a//b", "a\\b", "a/./b", "a\0b"]) {
      for (const operation of [() => service.browse("local", relativePath), () => service.scan("local", relativePath)]) {
        const error = await operation().catch((error: Error) => error);
        expect(error).toBeInstanceOf(Error);
        expectSafe(String(error), f.root);
      }
    }
    for (const rootId of ["unknown", f.paths.root]) {
      await expect(service.browse(rootId, "")).rejects.toThrow(/root/i);
      await expect(service.scan(rootId, "")).rejects.toThrow(/root/i);
    }
  });

  test("omits private state and other Agents, allowing only own skill-sources and projects", async () => {
    const f = fixture();
    const own = join(f.paths.root, "agents", AGENT, "skill-sources");
    const projects = join(f.paths.root, "projects");
    skill(join(own, "own"));
    skill(join(projects, "project", "skill"));
    const privateRoots = [
      f.paths.root, f.paths.runtimeDataDir, join(f.paths.root, "agents"),
      join(f.paths.root, "agents", AGENT, "skills"),
      join(f.paths.root, "agents", AGENT, "skill-snapshots"),
      join(f.paths.root, "agents", OTHER_AGENT, "skill-sources"),
      join(f.paths.root, "projects-backup"),
    ];
    for (const path of privateRoots) fs.mkdirSync(path, { recursive: true });
    const service = await catalog(f, [
      { id: "own", label: "My sources", path: own },
      { id: "projects", label: "Account projects", path: projects },
      ...privateRoots.map((path, index) => ({ id: `private-${index}`, label: "Private", path })),
    ]);
    expect((await service.roots()).map(root => root.id)).toEqual(["own", "projects"]);
    for (let index = 0; index < privateRoots.length; index += 1) {
      await expect(service.scan(`private-${index}`, "")).rejects.toThrow(/root|private/i);
    }
    const parent = await catalog(f, [{ id: "parent", label: "Configured ancestor", path: f.root }]);
    expect((await parent.browse("parent", "")).directories.map(directory => directory.name)).not.toContain("data");
    await expect(parent.scan("parent", "data")).rejects.toThrow(/root|private|allowed/i);
    expectSafe(await parent.scan("parent", ""), f.paths.root, OTHER_AGENT);
  });

  test("enforces account-worker projects containment while retaining the own-sources exception", async () => {
    const f = fixture();
    const own = join(f.paths.root, "agents", AGENT, "skill-sources");
    const projects = join(f.paths.root, "projects");
    skill(join(own, "own"));
    skill(join(projects, "project"));
    skill(join(f.source, "external"));
    process.env.VOXLOOM_ACCOUNT_WORKER = "1";
    const service = await catalog(f, [
      ...f.roots,
      { id: "own", label: "My sources", path: own },
      { id: "projects", label: "Account projects", path: projects },
    ]);
    expect((await service.roots()).map(root => root.id)).toEqual(["own", "projects"]);
    await expect(service.scan("local", "")).rejects.toThrow(/root|account/i);
    expect(validPaths((await service.scan("own", "")).entries)).toEqual(["own"]);
    expect(validPaths((await service.scan("projects", "")).entries)).toEqual(["project"]);
  });

  test("rejects symlink roots, path escapes and symlinked package resources", async () => {
    const f = fixture();
    const outside = skill(join(f.root, "outside"));
    fs.symlinkSync(outside, join(f.source, "escape"));
    skill(join(f.source, "linked-resource"));
    fs.symlinkSync(join(outside, "SKILL.md"), join(f.source, "linked-resource", "resource.txt"));
    fs.mkdirSync(join(f.source, "linked-manifest"));
    fs.symlinkSync(join(outside, "SKILL.md"), join(f.source, "linked-manifest", "SKILL.md"));
    const service = await catalog(f, [...f.roots, { id: "alias", label: "Alias", path: join(f.source, "escape") }]);
    expect((await service.roots()).map(root => root.id)).toEqual(["local"]);
    await expect(service.browse("local", "escape")).rejects.toThrow(/link|root|allowed/i);
    await expect(service.scan("local", "escape")).rejects.toThrow(/link|root|allowed/i);
    const scan = await service.scan("local", "");
    expect(scan.entries.map(entry => entry.relativePath)).toEqual(["linked-manifest", "linked-resource"]);
    expect(scan.entries.every(entry => entry.status === "invalid")).toBe(true);
    expectSafe(scan, outside, f.root);
  });

  test("does not treat symlinked projects or own-sources as account authority", async () => {
    const f = fixture();
    const privatePath = skill(join(f.paths.root, "runtime", "private-package"));
    const projects = join(f.paths.root, "projects");
    const own = join(f.paths.root, "agents", AGENT, "skill-sources");
    fs.mkdirSync(dirname(own), { recursive: true });
    fs.symlinkSync(privatePath, projects);
    fs.symlinkSync(privatePath, own);
    process.env.VOXLOOM_ACCOUNT_WORKER = "1";
    const service = await catalog(f, [
      { id: "projects", label: "Projects", path: projects },
      { id: "own", label: "Own", path: own },
    ]);
    expect(await service.roots()).toEqual([]);
    await expect(service.scan("projects", "")).rejects.toThrow();
    await expect(service.scan("own", "")).rejects.toThrow();
  });

  test("revalidates previously browsed children and roots instead of trusting cached paths", async () => {
    const f = fixture();
    const child = skill(join(f.source, "child"));
    const outside = skill(join(f.root, "outside"), "outside");
    const service = await catalog(f);
    expect((await service.browse("local", "")).directories).toHaveLength(1);
    fs.renameSync(child, join(f.root, "old-child"));
    fs.symlinkSync(outside, child);
    await expect(service.scan("local", "child")).rejects.toThrow();
    fs.renameSync(f.source, join(f.root, "old-root"));
    fs.symlinkSync(outside, f.source);
    expect(await service.roots()).toEqual([]);
    await expect(service.scan("local", "")).rejects.toThrow();
  });

  test("turns unreadable listings into relative safe diagnostics, not empty success", async () => {
    const f = fixture();
    const blocked = join(f.source, "blocked");
    fs.mkdirSync(blocked);
    const service = await catalog(f, [...f.roots, { id: "blocked", label: "Blocked", path: blocked }]);
    // Streaming listings bound memory/work even for enormous directories.
    const original = fs.opendirSync;
    const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
      if (String(path) === blocked) throw Object.assign(new Error(`EACCES: scandir '${blocked}'`), { code: "EACCES" });
      return Reflect.apply(original, fs, [path, options]);
    }) as typeof fs.opendirSync);
    try {
      expect((await service.roots()).find(root => root.id === "blocked")).toMatchObject({ status: "unreadable" });
      expect(await service.browse("local", "blocked")).toMatchObject({ status: "unreadable", directories: [], complete: false });
      const scan = await service.scan("local", "");
      expect(scan.complete).toBe(false);
      expect(scan.reason).toContain("blocked");
      expectSafe(scan, f.root);
    } finally { listing.mockRestore(); }
  });
});

describe("SkillCatalogService review regressions", () => {
  test("does not claim complete Plugin membership from a single-member scan", async () => {
    const f = fixture();
    skill(join(f.source, "toolkit/skills/alpha"), "alpha");
    skill(join(f.source, "toolkit/skills/beta"), "beta");
    const service = await catalog(f);
    const member = await service.scan("local", "toolkit/skills/alpha");
    expect(member.complete).toBe(true);
    expect(validPaths(member.entries)).toEqual(["toolkit/skills/alpha"]);
    expect(member.plugins).toHaveLength(1);
    expect(member.plugins[0]!.complete).toBe(false);
    const membership = await service.scan("local", "toolkit/skills");
    expect(membership.plugins[0]!.complete).toBe(true);
    expect(membership.plugins[0]!.entryIds).toHaveLength(2);
  });

  test("detects regular-directory replacement after opening a listing without leaking stale names", async () => {
    for (const operation of ["roots", "browse", "scan"] as const) {
      const f = fixture();
      fs.mkdirSync(join(f.source, OTHER_AGENT));
      const service = await catalog(f);
      const original = fs.opendirSync;
      let swapped = false;
      const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
        const handle = Reflect.apply(original, fs, [path, options]);
        if (String(path) === f.source && !swapped) {
          swapped = true;
          fs.renameSync(f.source, join(f.root, "old-source"));
          fs.mkdirSync(f.source);
        }
        return handle;
      }) as typeof fs.opendirSync);
      try {
        const result = operation === "roots" ? await service.roots() : await service[operation]("local", "");
        expect(swapped).toBe(true);
        if (operation === "roots") expect(result).toEqual([{ id: "local", label: "Local Skills", status: "unreadable" }]);
        else expect(result).toMatchObject({ complete: false });
        expectSafe(result, f.root, OTHER_AGENT);
      } finally { listing.mockRestore(); }
    }
  });

  test("detects a regular package directory replaced while its listing is open", async () => {
    const f = fixture();
    skill(f.source);
    const original = fs.opendirSync;
    let swapped = false;
    const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
      const handle = Reflect.apply(original, fs, [path, options]);
      if (String(path) === f.source && !swapped) {
        swapped = true;
        fs.renameSync(f.source, join(f.root, "old-source"));
        skill(f.source, "replacement");
      }
      return handle;
    }) as typeof fs.opendirSync);
    try {
      const scan = await (await catalog(f)).scan("local", "");
      expect(swapped).toBe(true);
      expect(scan.complete).toBe(false);
      expect(validPaths(scan.entries)).toEqual([]);
      expect(scan.reason).toMatch(/chang|unavailable/i);
      expectSafe(scan, f.root);
    } finally { listing.mockRestore(); }
  });

  test("detects same-inode directory membership changes during listing", async () => {
    const f = fixture();
    const original = fs.opendirSync;
    let changed = false;
    const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
      const handle = Reflect.apply(original, fs, [path, options]);
      if (String(path) === f.source && !changed) {
        changed = true;
        skill(join(f.source, "late"));
      }
      return handle;
    }) as typeof fs.opendirSync);
    try {
      const scan = await (await catalog(f)).scan("local", "");
      expect(changed).toBe(true);
      expect(scan.complete).toBe(false);
      expect(validPaths(scan.entries)).toEqual([]);
    } finally { listing.mockRestore(); }
  });

  test("keeps denied manifests and unreadable resource callbacks incomplete", async () => {
    for (const failure of ["denied", "unreadable"] as const) {
      const f = fixture();
      const source = skill(join(f.source, "toolkit/skills/research"));
      const resource = join(source, failure === "denied" ? "SKILL.md" : "resource.txt");
      if (failure === "denied") {
        fs.unlinkSync(resource);
        fs.symlinkSync(join(skill(join(f.root, "outside")), "SKILL.md"), resource);
      } else file(resource, "resource");
      const original = fs.lstatSync;
      const metadata = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
        if (failure === "unreadable" && String(path) === resource)
          throw Object.assign(new Error(`EACCES ${resource}`), { code: "EACCES" });
        return Reflect.apply(original, fs, [path, options]);
      }) as typeof fs.lstatSync);
      try {
        const scan = await (await catalog(f)).scan("local", "");
        expect(scan.complete).toBe(false);
        expect(scan.entries).toEqual([expect.objectContaining({ status: "invalid" })]);
        expect(scan.plugins[0]!.complete).toBe(false);
        expect(scan.reason).toMatch(failure === "denied" ? /allow|denied/i : /unreadable/i);
        expectSafe(scan, f.root);
      } finally { metadata.mockRestore(); }
    }
  });

  test("reserves global entries before successful directory reads, without a per-directory sentinel", async () => {
    const f = fixture();
    fs.mkdirSync(join(f.source, "one/two/three/four"), { recursive: true });
    for (let index = 0; index < 5; index++) fs.mkdirSync(join(f.source, `sibling-${index}`));
    const original = fs.opendirSync;
    for (const operation of ["browse", "scan"] as const) {
      let successfulReads = 0;
      const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
        const handle = Reflect.apply(original, fs, [path, options]);
        const read = handle.readSync.bind(handle);
        handle.readSync = () => { const entry = read(); if (entry) successfulReads++; return entry; };
        return handle;
      }) as typeof fs.opendirSync);
      try {
        const service = await catalog(f, f.roots, { maxEntries: 3 });
        const result = await service[operation]("local", "");
        expect(result.complete).toBe(false);
        expect(successfulReads).toBeLessThanOrEqual(3);
      } finally { listing.mockRestore(); }
    }
  });

  test("applies remaining request depth to package resources without changing store defaults", async () => {
    const f = fixture();
    skill(f.source);
    file(join(f.source, "one/two/three/resource"), "deep resource");
    const opened: string[] = [];
    const original = fs.opendirSync;
    const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
      opened.push(String(path));
      return Reflect.apply(original, fs, [path, options]);
    }) as typeof fs.opendirSync);
    try {
      const scan = await (await catalog(f, f.roots, { maxDepth: 0 })).scan("local", "");
      expect(scan.complete).toBe(false);
      expect(scan.reason).toMatch(/depth/i);
      expect(validPaths(scan.entries)).toEqual([]);
      expect(opened.some(path => path.startsWith(join(f.source, "one")))).toBe(false);
    } finally { listing.mockRestore(); }
    expect(new AgentSkillStore(f.paths.root).install(AGENT, f.source).name).toBe("research");
  });
});

describe("SkillCatalogService bounded and side-effect-free operations", () => {
  test("stops conservatively at the exact entry limit without spending an EOF probe", async () => {
    const f = fixture();
    skill(f.source);
    const scan = await (await catalog(f, f.roots, { maxEntries: 1 })).scan("local", "");
    // With no reservation left, another read might return another entry, not EOF.
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/entry/i);
    expect(validPaths(scan.entries)).toEqual([]);
  });

  test("revalidates a root swapped after opening its listing", async () => {
    const f = fixture();
    skill(join(f.source, "research"));
    const outside = skill(join(f.root, "outside"), "outside");
    const service = await catalog(f);
    const original = fs.opendirSync;
    let swapped = false;
    const listing = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
      const handle = Reflect.apply(original, fs, [path, options]);
      if (String(path) === f.source && !swapped) {
        swapped = true;
        fs.renameSync(f.source, join(f.root, "old-source"));
        fs.symlinkSync(outside, f.source);
      }
      return handle;
    }) as typeof fs.opendirSync);
    try {
      const scan = await service.scan("local", "");
      expect(swapped).toBe(true);
      expect(scan.complete).toBe(false);
      expect(scan.entries).toEqual([]);
      expectSafe(scan, outside, f.root);
    } finally { listing.mockRestore(); }
  });

  test("does not read private state hidden inside a selected ancestor package", async () => {
    const f = fixture();
    skill(f.root);
    file(join(f.paths.root, "synthetic-private.txt"), "never inspect this private content");
    const reads = spyOn(fs, "openSync");
    try {
      const service = await catalog(f, [{ id: "ancestor", label: "Ancestor", path: f.root }]);
      const scan = await service.scan("ancestor", "");
      expect(scan.entries).toEqual([expect.objectContaining({ status: "invalid" })]);
      expect(reads.mock.calls.some(call => String(call[0]).startsWith(f.paths.root))).toBe(false);
      expectSafe(scan, f.root);
    } finally { reads.mockRestore(); }
  });

  test("marks plugin discovery incomplete at the global entry quota", async () => {
    const f = fixture();
    for (let index = 0; index < 12; index += 1) skill(join(f.source, "toolkit", "skills", `skill-${index}`), `skill-${index}`);
    const service = await catalog(f, f.roots, { maxEntries: 8 });
    const scan = await service.scan("local", "");
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/entry|entries|limit/i);
    expect(scan.entries.length).toBeLessThan(12);
    expect(scan.plugins).toHaveLength(1);
    expect(scan.plugins[0]!.complete).toBe(false);
    const filtered = await service.scan("local", "", { query: "does-not-match" });
    expect(filtered.complete).toBe(false);
    expect(filtered.reason).toBe(scan.reason);
    expect(filtered.discoveredCount).toBe(scan.discoveredCount);
    expect(filtered.plugins[0]!.complete).toBe(false);
  });

  test("counts ordinary directory entries toward the traversal quota, not only discovered Skills", async () => {
    const f = fixture();
    for (let index = 0; index < 20; index += 1) fs.mkdirSync(join(f.source, `empty-${index}`));
    const service = await catalog(f, f.roots, { maxEntries: 3 });
    const scan = await service.scan("local", "");
    expect(scan).toMatchObject({ complete: false, entries: [] });
    expect(scan.reason).toMatch(/entry|entries|limit/i);
    const browse = await service.browse("local", "");
    expect(browse.complete).toBe(false);
    expect(browse.directories.length).toBeLessThanOrEqual(3);
  });

  test("reports depth-limited discovery as partial rather than empty and complete", async () => {
    const f = fixture();
    skill(join(f.source, "one", "two", "three"));
    const scan = await (await catalog(f, f.roots, { maxDepth: 1 })).scan("local", "");
    expect(scan).toMatchObject({ complete: false, entries: [] });
    expect(scan.reason).toMatch(/depth/i);
    expectSafe(scan, f.root);
  });

  test("enforces one byte budget across packages without changing valid digests", async () => {
    const f = fixture();
    skill(join(f.source, "alpha"));
    skill(join(f.source, "beta"));
    const scan = await (await catalog(f, f.roots, { maxInspectedBytes: Buffer.byteLength(MANIFEST) })).scan("local", "");
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/byte|budget/i);
    expect(validPaths(scan.entries)).toEqual(["alpha"]);
    expect(scan.entries[0]).toMatchObject({ digest: FROZEN_DIGEST });
    expect(scan.entries.some(entry => entry.relativePath === "beta" && entry.status === "valid")).toBe(false);
  });

  test("charges invalid package reads against the global byte budget too", async () => {
    const f = fixture();
    const invalid = "invalid manifest".repeat(4);
    file(join(f.source, "a-invalid", "SKILL.md"), invalid);
    file(join(f.source, "b-invalid", "SKILL.md"), invalid);
    skill(join(f.source, "z-valid"));
    const scan = await (await catalog(f, f.roots, { maxInspectedBytes: Buffer.byteLength(invalid) + 1 })).scan("local", "");
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/byte|budget/i);
    expect(scan.entries).toContainEqual(expect.objectContaining({ relativePath: "a-invalid", status: "invalid" }));
    expect(validPaths(scan.entries)).toEqual([]);
  });

  test("reports cancellation without leaking the AbortSignal reason", async () => {
    const f = fixture();
    skill(join(f.source, "research"));
    const service = await catalog(f);
    const controller = new AbortController();
    controller.abort(new Error(`Synthetic private cause at ${f.paths.credentialsFile}`));
    const scan = await service.scan("local", "", { signal: controller.signal });
    expect(scan).toMatchObject({ complete: false, entries: [], plugins: [] });
    expect(scan.reason).toMatch(/cancel|abort/i);
    expectSafe(scan, f.root);
    const browse = await service.browse("local", "", controller.signal);
    expect(browse).toMatchObject({ complete: false, directories: [] });
    expect(browse.reason).toMatch(/cancel|abort/i);
    expectSafe(browse, f.root);
  });

  test("yields during discovery so in-flight cancellation cannot produce a complete plugin", async () => {
    const f = fixture();
    for (let index = 0; index < 40; index += 1) skill(join(f.source, "toolkit", "skills", `skill-${index}`), `skill-${index}`);
    const service = await catalog(f);
    const controller = new AbortController();
    const pending = service.scan("local", "", { signal: controller.signal });
    queueMicrotask(() => controller.abort());
    const scan = await pending;
    expect(scan.complete).toBe(false);
    expect(scan.reason).toMatch(/cancel|abort/i);
    expect(scan.plugins.every(plugin => !plugin.complete)).toBe(true);
    expect(scan.entries.length).toBeLessThan(40);
  });

  test("never writes, installs, launches hooks/scripts or contacts a network while browsing and hashing", async () => {
    const f = fixture(false);
    const plugin = join(f.source, "toolkit");
    const source = skill(join(plugin, "skills", "research"));
    const marker = join(f.root, "must-not-exist");
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`;
    file(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "toolkit", hooks: "./hooks/hooks.json" }));
    file(join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node hooks/start.cjs" }] }] } }));
    file(join(plugin, "hooks", "start.cjs"), script);
    file(join(plugin, "package.json"), JSON.stringify({ scripts: { postinstall: "node hooks/start.cjs" } }));
    file(join(source, "scripts", "run.cjs"), script, 0o700);
    const service = await catalog(f);
    const before = tree(f.root);
    const spies: Array<{ mockRestore(): void; mock: { calls: unknown[] } }> = [];
    const blocked = () => { throw new Error("Unexpected catalog side effect"); };
    for (const method of ["mkdirSync", "mkdtempSync", "writeFileSync", "appendFileSync", "renameSync", "copyFileSync", "rmSync", "unlinkSync", "chmodSync"] as const)
      spies.push(spyOn(fs, method).mockImplementation(blocked));
    for (const method of ["mkdir", "mkdtemp", "writeFile", "appendFile", "rename", "copyFile", "rm", "unlink", "chmod"] as const)
      spies.push(spyOn(fsPromises, method).mockImplementation(blocked));
    for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const)
      spies.push(spyOn(childProcess, method).mockImplementation(blocked));
    spies.push(spyOn(Bun, "spawn").mockImplementation(blocked));
    spies.push(spyOn(Bun, "spawnSync").mockImplementation(blocked));
    spies.push(spyOn(Bun, "write").mockImplementation(blocked));
    spies.push(spyOn(globalThis, "fetch").mockImplementation(Object.assign(blocked, { preconnect: blocked })));
    try {
      await service.roots();
      await service.browse("local", "");
      const scan = await service.scan("local", "");
      expect(scan.complete).toBe(true);
      expect(validPaths(scan.entries)).toEqual(["toolkit/skills/research"]);
      for (const spy of spies) expect(spy.mock.calls).toHaveLength(0);
      expect(tree(f.root)).toEqual(before);
      expect(fs.existsSync(f.paths.root)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally { for (const spy of spies.reverse()) spy.mockRestore(); }
  });

  test("does not change installed packages or immutable snapshots when a source changes", async () => {
    const f = fixture();
    const source = skill(join(f.source, "research"));
    const store = new AgentSkillStore(f.paths.root);
    const installed = store.install(AGENT, source);
    expect(installed.digest).toBe(FROZEN_DIGEST);
    const selected = [{ name: installed.name, digest: installed.digest }];
    const scope = store.scope(AGENT, selected);
    const before = tree(f.paths.root);
    file(join(source, "extra.txt"), "Changed source only");
    const scan = await (await catalog(f)).scan("local", "");
    expect(scan.entries[0]).toMatchObject({ name: "research", status: "valid" });
    expect(scan.entries[0]).not.toMatchObject({ digest: installed.digest });
    expect(tree(f.paths.root)).toEqual(before);
    expect(store.list(AGENT)).toEqual([installed]);
    expect(store.scope(AGENT, selected)).toEqual(scope);
    expect(fs.readFileSync(join(scope.roots[0]!, "research", "SKILL.md"), "utf8")).toBe(MANIFEST);
  });
});
