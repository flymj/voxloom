import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { listExternalSkillsStrict } from "../../flyclaw-runtime/agent-core/src/rpc-server/skill-roots.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  roots.push(root);
  return root;
}

function skillSource(
  root: string,
  name: string,
  body: string,
  extras: Record<string, { body: string; mode?: number }> = {},
): string {
  const source = join(root, `${name}-${crypto.randomUUID()}`);
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`,
  );
  for (const [relative, file] of Object.entries(extras)) {
    const path = join(source, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, file.body);
    if (file.mode !== undefined) chmodSync(path, file.mode);
  }
  return source;
}

const AGENT_A = "00000000-0000-4000-8000-000000000001";
const AGENT_B = "00000000-0000-4000-8000-000000000002";

test.each(["voxloom-self-management", "voxloom-product-guide", "voxloom-connected-accounts", "voxloom-coding-delivery"])("rejects reserved builtin %s before user installation or selection", async name => {
  const root = temporary("voxloom-reserved-skill-");
  const source = skillSource(root, name, "A user package must not occupy a builtin identity.");
  const data = join(root, "data");
  const store = new AgentSkillStore(data);
  expect(() => store.install(AGENT_A, source)).toThrow(/reserved builtin/i);
  expect(() => store.stage(AGENT_A, source)).toThrow(/reserved builtin/i);
  expect(() => store.select(AGENT_A, [name])).toThrow(/reserved builtin/i);
  const ref = { name, digest: "a".repeat(64) };
  expect(() => store.scope(AGENT_A, [ref])).toThrow(/reserved builtin/i);
  expect(() => store.installPrepared(AGENT_A, { ...ref, description: "Reserved", source })).toThrow(/reserved builtin/i);
  expect(store.list(AGENT_A)).toEqual([]);
  expect(existsSync(data)).toBe(false);
  const inspect = await inspector();
  await expect(inspect(source)).rejects.toMatchObject({ code: "invalid" });
});

async function inspector() {
  const module = await import("../src/skills/agent-skill-store.ts");
  expect(module.inspectAgentSkillPackage).toBeFunction();
  return module.inspectAgentSkillPackage;
}

describe("read-only Agent Skill inspection", () => {
  test("rejects Runtime-invalid permissions without scanning unselected siblings", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-inspect-runtime-parity-");
    const source = skillSource(root, "research", "Read only");
    writeFileSync(join(source, "SKILL.md"),
      "---\nname: research\ndescription: Research\npermissions:\n  filesystem:\n    read: 123\n---\nBody\n");
    const sibling = skillSource(root, "unselected", "Must not be read");
    const store = new AgentSkillStore(join(root, "data"));
    expect(() => store.install(AGENT_A, source)).toThrow(/permissions\.filesystem\.read/i);
    const original = fs.openSync;
    const reads: string[] = [];
    const opens = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      reads.push(String(args[0]));
      return Reflect.apply(original, fs, args);
    }) as typeof fs.openSync);
    try {
      const result = await inspect(source).catch(error => error);
      expect(reads.some(path => path.startsWith(sibling))).toBe(false);
      // Runtime validation consumes already-read input, not sibling discovery
      // or a second filesystem preflight outside the request's read budget.
      expect(result).toMatchObject({ code: "invalid" });
    } finally { opens.mockRestore(); }
  });

  test("rejects an explicit Runtime ID that differs from the canonical Agent Skill identity", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-inspect-runtime-id-");
    const source = skillSource(root, "release-notes", "Read only");
    expect((await inspect(source)).name).toBe("release-notes");
    writeFileSync(join(source, "SKILL.md"),
      "---\nname: release-notes\nid: release.notes\ndescription: Release notes\n---\nBody\n");
    expect((await inspect(source)).name).toBe("release-notes");
    writeFileSync(join(source, "SKILL.md"),
      "---\nname: release-notes\nid: another-skill\ndescription: Release notes\n---\nBody\n");
    const result = await inspect(source).catch(error => error);
    expect(result).toMatchObject({ code: "invalid", inspectedBytes: statSync(join(source, "SKILL.md")).size });
    expect(String(result)).not.toContain(root);
  });

  test.each(["metadata", "resource-path"])("rejects invalid %s in read-only inspection", async (invalid) => {
    const inspect = await inspector();
    const root = temporary("voxloom-inspect-runtime-resources-");
    const source = skillSource(root, "research", "Read only");
    if (invalid === "metadata") writeFileSync(join(source, "SKILL.md"),
      `---\nname: research\ndisplay_name: ${"x".repeat(2049)}\ndescription: Research\n---\nBody\n`);
    else writeFileSync(join(source, "bad\\resource.txt"), "Invalid Runtime resource path");
    const result = await inspect(source).catch(error => error);
    expect({ ...result }).toMatchObject({ code: "invalid" });
    expect(String(result)).not.toContain(root);
  });

  test("matches independent golden digests when only executable mode changes", async () => {
    const inspect = await inspector();
    const source = temporary("voxloom-inspect-mode-");
    const manifest = join(source, "SKILL.md");
    writeFileSync(manifest, "---\nname: research\ndescription: Research guidance\n---\nUse synthetic fixtures only.\n");
    chmodSync(manifest, 0o600);
    expect((await inspect(source)).digest).toBe("fc12ed825b6904b70e0781fb19382f9e4bfe38b7e9ac2e796dd2c5c4502f9bff");
    chmodSync(manifest, 0o700);
    expect((await inspect(source)).digest).toBe("b8b44c68ebf31e966b87acd8e85fa472f3ed9cd94ea89f71e6fde58138e40890");
  });

  test("observes cancellation during resource byte reads, accounting for the bytes already read", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-inspect-reading-abort-");
    const source = skillSource(root, "research", "Read only");
    const resource = join(source, "resource.bin");
    writeFileSync(resource, Buffer.alloc(1024 * 1024));
    const controller = new AbortController();
    const originalOpen = fs.openSync;
    const originalRead = fs.readSync;
    let resourceFd = -1;
    let readBytes = 0;
    let resourceReads = 0;
    const opens = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = Reflect.apply(originalOpen, fs, args);
      if (String(args[0]) === resource) resourceFd = fd;
      return fd;
    }) as typeof fs.openSync);
    const reads = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const count = Reflect.apply(originalRead, fs, args);
      readBytes += count;
      if (args[0] === resourceFd) {
        resourceReads++;
        setImmediate(() => controller.abort(new Error(`private ${root}`)));
      }
      return count;
    }) as typeof fs.readSync);
    try {
      const error = await inspect(source, { signal: controller.signal }).catch(error => error);
      expect(resourceReads).toBe(1);
      expect(readBytes).toBeGreaterThan(statSync(join(source, "SKILL.md")).size);
      expect(error).toMatchObject({ code: "cancelled", inspectedBytes: readBytes });
      expect(String(error)).not.toContain(root);
    } finally { reads.mockRestore(); opens.mockRestore(); }
  });

  test("binds an opened resource to its current identity before reading any bytes", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-inspect-open-swap-");
    const source = skillSource(root, "research", "Read only");
    const resource = join(source, "resource.bin");
    writeFileSync(resource, "original");
    const originalOpen = fs.openSync;
    const originalRead = fs.readSync;
    let resourceFd = -1;
    let resourceReads = 0;
    const opens = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = Reflect.apply(originalOpen, fs, args);
      if (String(args[0]) === resource) {
        resourceFd = fd;
        fs.renameSync(resource, join(root, "old-resource"));
        writeFileSync(resource, "replacement");
      }
      return fd;
    }) as typeof fs.openSync);
    const reads = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      if (args[0] === resourceFd) resourceReads++;
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync);
    try {
      const error = await inspect(source).catch(error => error);
      expect(error).toMatchObject({ code: "changed" });
      expect(resourceReads).toBe(0);
      expect(String(error)).not.toContain(root);
    } finally { reads.mockRestore(); opens.mockRestore(); }
  });

  test("preserves safe callback failure categories and consumption", async () => {
    const inspect = await inspector();
    const source = skillSource(temporary("voxloom-inspect-callback-"), "research", "Read only");
    for (const code of ["denied", "unreadable"] as const) {
      const error = await inspect(source, {
        validatePath() { throw Object.assign(new Error(`private ${source}`), { code }); },
      }).catch(error => error);
      expect(error).toMatchObject({ code, inspectedBytes: 0 });
      expect(String(error)).not.toContain(source);
    }
  });

  test("returns canonical metadata and the installed full-package digest without creating state", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-skill-inspection-");
    const source = skillSource(root, "research", "Read only", {
      "scripts/run.sh": { body: "#!/bin/sh\nexit 1\n", mode: 0o700 },
    });
    const expectedBytes = statSync(join(source, "SKILL.md")).size + statSync(join(source, "scripts/run.sh")).size;
    const result = await inspect(join(source, "SKILL.md"), { maxTotalBytes: expectedBytes });
    expect(result).toEqual({
      name: "research", description: "research description", source,
      totalBytes: expectedBytes, digest: expect.stringMatching(/^[a-f0-9]{64}$/), access: expect.anything(),
    });
    const data = join(root, "absent-data");
    expect(existsSync(data)).toBe(false);
    expect(new AgentSkillStore(data).install(AGENT_A, source).digest).toBe(result.digest);
  });

  test("bounds reads and reports consumption even when manifest validation fails", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-skill-inspection-budget-");
    const source = skillSource(root, "research", "Read only");
    const size = statSync(join(source, "SKILL.md")).size;
    const limited = await inspect(source, { maxTotalBytes: size - 1 }).catch(error => error);
    expect(limited).toMatchObject({ code: "byte-limit", inspectedBytes: 0 });
    writeFileSync(join(source, "SKILL.md"), "not YAML frontmatter");
    const invalid = await inspect(source).catch(error => error);
    expect(invalid).toMatchObject({ code: "invalid", inspectedBytes: 20 });
    expect(String(invalid)).not.toContain(root);
  });

  test("observes cancellation inside a single package and never exposes the abort cause", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-skill-inspection-abort-");
    const source = skillSource(root, "research", "Read only");
    for (let index = 0; index < 100; index++) writeFileSync(join(source, `resource-${index}`), "resource");
    const controller = new AbortController();
    const pending = inspect(source, { signal: controller.signal });
    setImmediate(() => controller.abort(new Error(`private ${root}`)));
    const error = await pending.catch(error => error);
    expect(error).toMatchObject({ code: "cancelled", inspectedBytes: expect.any(Number) });
    expect(String(error)).not.toContain(root);
  });

  test("rejects symlink ancestors instead of canonicalizing them into authority", async () => {
    const inspect = await inspector();
    const root = temporary("voxloom-skill-inspection-links-");
    const source = skillSource(root, "research", "Read only");
    symlinkSync(root, join(root, "alias"));
    const alias = join(root, "alias", source.slice(root.length + 1));
    await expect(inspect(alias)).rejects.toThrow();
    await expect(inspect(join(alias, "SKILL.md"))).rejects.toThrow();
  });
});

describe("AgentSkillStore", () => {
  test("installs, lists, selects and scopes a package inside the supplied tenant data directory", () => {
    const dataDir = temporary("voxloom-agent-skill-data-");
    const sourceRoot = temporary("voxloom-agent-skill-source-");
    const unrelatedHome = temporary("voxloom-agent-skill-home-");
    const previousHome = process.env.HOME;
    process.env.HOME = unrelatedHome;
    try {
      const source = skillSource(sourceRoot, "release-notes", "Use the release workflow.", {
        "scripts/run.sh": { body: "#!/bin/sh\necho ok\n", mode: 0o755 },
      });
      const store = new AgentSkillStore(dataDir);
      const installed = store.install(AGENT_A, source);

      expect(installed).toMatchObject({
        name: "release-notes",
        description: "release-notes description",
        source,
      });
      expect(installed.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(installed.path.startsWith(join(dataDir, "agents", AGENT_A, "skills"))).toBe(true);
      expect(installed.path.startsWith(unrelatedHome)).toBe(false);
      expect(statSync(join(installed.path, "scripts", "run.sh")).mode & 0o111).toBe(0o111);
      expect(store.list(AGENT_A)).toEqual([installed]);

      const selected = store.select(AGENT_A, ["release-notes"]);
      expect(selected).toEqual([{ name: installed.name, digest: installed.digest }]);
      const scope = store.scope(AGENT_A, selected);
      expect(scope).toEqual({
        schema_version: "flyclaw.runtime.skill-scope.v1",
        roots: [join(dataDir, "agents", AGENT_A, "skill-snapshots", installed.digest)],
      });
      expect(readFileSync(join(scope.roots[0]!, "release-notes", "SKILL.md"), "utf8"))
        .toContain("Use the release workflow.");
      expect(store.scope(AGENT_A, [])).toEqual({
        schema_version: "flyclaw.runtime.skill-scope.v1",
        roots: [],
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test("isolates same-name packages by Agent and produces deterministic full-package digests", () => {
    const dataDir = temporary("voxloom-agent-skill-isolation-");
    const sourceRoot = temporary("voxloom-agent-skill-sources-");
    const store = new AgentSkillStore(dataDir);
    const shared = skillSource(sourceRoot, "shared-workflow", "Agent A");
    const sameBytes = skillSource(sourceRoot, "shared-workflow", "Agent A");
    const different = skillSource(sourceRoot, "shared-workflow", "Agent B");

    const a = store.install(AGENT_A, shared);
    const b = store.install(AGENT_B, different);
    expect(a.digest).not.toBe(b.digest);
    expect(readFileSync(join(a.path, "SKILL.md"), "utf8")).toContain("Agent A");
    expect(readFileSync(join(b.path, "SKILL.md"), "utf8")).toContain("Agent B");

    store.remove(AGENT_B, "shared-workflow");
    const deterministic = store.install(AGENT_B, sameBytes);
    expect(deterministic.digest).toBe(a.digest);
  });

  test("force replacement retains immutable old bytes and remove leaves snapshots available", () => {
    const dataDir = temporary("voxloom-agent-skill-revision-");
    const sourceRoot = temporary("voxloom-agent-skill-revisions-");
    const store = new AgentSkillStore(dataDir);
    const oldPackage = store.install(
      AGENT_A,
      skillSource(sourceRoot, "release-notes", "old instructions"),
    );
    const oldRef = { name: oldPackage.name, digest: oldPackage.digest };
    const replacement = store.install(
      AGENT_A,
      skillSource(sourceRoot, "release-notes", "new instructions"),
      { force: true },
    );

    expect(replacement.digest).not.toBe(oldPackage.digest);
    expect(readFileSync(join(replacement.path, "SKILL.md"), "utf8")).toContain("new instructions");
    const oldRoot = store.scope(AGENT_A, [oldRef]).roots[0]!;
    expect(readFileSync(join(oldRoot, "release-notes", "SKILL.md"), "utf8"))
      .toContain("old instructions");

    store.remove(AGENT_A, "release-notes");
    expect(store.list(AGENT_A)).toEqual([]);
    expect(existsSync(join(oldRoot, "release-notes", "SKILL.md"))).toBe(true);
    expect(store.scope(AGENT_A, [oldRef]).roots).toEqual([oldRoot]);
  });

  test("rejects missing or duplicate selection and blocks removal of a selected package", () => {
    const dataDir = temporary("voxloom-agent-skill-selection-");
    const sourceRoot = temporary("voxloom-agent-skill-selection-source-");
    const store = new AgentSkillStore(dataDir);
    const installed = store.install(
      AGENT_A,
      skillSource(sourceRoot, "release-notes", "instructions"),
    );
    const ref = { name: installed.name, digest: installed.digest };

    expect(() => store.select(AGENT_A, ["missing"])).toThrow(/missing/i);
    expect(() => store.select(AGENT_A, ["release-notes", "release-notes"]))
      .toThrow(/duplicate/i);
    expect(() => store.remove(AGENT_A, "release-notes", [ref])).toThrow(/selected/i);
    expect(store.list(AGENT_A)).toHaveLength(1);
    expect(() => store.scope(AGENT_A, [{ ...ref, digest: "f".repeat(64) }]))
      .toThrow(/snapshot|digest/i);
  });

  test("selects the Runtime maximum of 64 installed Skill snapshots", () => {
    const dataDir = temporary("voxloom-agent-skill-max-selection-");
    const sourceRoot = temporary("voxloom-agent-skill-max-selection-source-");
    const store = new AgentSkillStore(dataDir);
    const names = Array.from({ length: 64 }, (_, index) => `skill-${index}`);
    for (const name of names) {
      store.install(AGENT_A, skillSource(sourceRoot, name, `${name} instructions`));
    }

    const refs = store.select(AGENT_A, names);
    expect(refs).toHaveLength(64);
    expect(store.scope(AGENT_A, refs).roots).toHaveLength(64);
  });

  test("rejects invalid identities, manifest names, links, special destinations and oversized files", () => {
    const dataDir = temporary("voxloom-agent-skill-validation-");
    const sourceRoot = temporary("voxloom-agent-skill-validation-source-");
    const store = new AgentSkillStore(dataDir);
    const valid = skillSource(sourceRoot, "release-notes", "instructions");
    expect(() => store.install("agent-display-name", valid)).toThrow(/uuid/i);
    expect(() => store.install(AGENT_A, valid, { name: "different-name" }))
      .toThrow(/manifest/i);

    const invalid = join(sourceRoot, "invalid");
    mkdirSync(invalid);
    writeFileSync(join(invalid, "SKILL.md"), "---\nname: ../escape\ndescription: bad\n---\n");
    expect(() => store.install(AGENT_A, invalid)).toThrow(/name/i);

    const malformed = join(sourceRoot, "malformed");
    mkdirSync(malformed);
    writeFileSync(join(malformed, "SKILL.md"), "---\nname: malformed-skill\n---\n");
    expect(() => store.install(AGENT_A, malformed)).toThrow(/description/i);

    const linked = skillSource(sourceRoot, "linked-skill", "instructions");
    symlinkSync(join(linked, "SKILL.md"), join(linked, "linked.md"));
    expect(() => store.install(AGENT_A, linked)).toThrow(/symbolic link/i);

    const oversized = skillSource(sourceRoot, "oversized-skill", "instructions");
    writeFileSync(join(oversized, "large.bin"), Buffer.alloc(64 * 1024 * 1024 + 1));
    expect(() => store.install(AGENT_A, oversized)).toThrow(/large|size/i);

    const tooDeep = skillSource(sourceRoot, "too-deep", "instructions");
    let deepDirectory = tooDeep;
    for (let depth = 0; depth < 33; depth += 1) {
      deepDirectory = join(deepDirectory, `depth-${depth}`);
      mkdirSync(deepDirectory);
    }
    writeFileSync(join(deepDirectory, "resource.txt"), "too deep");
    expect(() => store.install(AGENT_A, tooDeep)).toThrow(/depth|32/i);

    const outside = temporary("voxloom-agent-skill-outside-");
    const agentRoot = join(dataDir, "agents", AGENT_B);
    mkdirSync(agentRoot, { recursive: true });
    symlinkSync(outside, join(agentRoot, "skills"));
    expect(() => store.install(AGENT_B, valid)).toThrow(/symbolic link/i);
  });

  test("failed force validation preserves the installed package and its snapshot", () => {
    const dataDir = temporary("voxloom-agent-skill-rollback-");
    const sourceRoot = temporary("voxloom-agent-skill-rollback-source-");
    const store = new AgentSkillStore(dataDir);
    const installed = store.install(
      AGENT_A,
      skillSource(sourceRoot, "release-notes", "known good"),
    );
    const broken = skillSource(sourceRoot, "release-notes", "broken replacement");
    symlinkSync(join(broken, "SKILL.md"), join(broken, "escape.md"));

    expect(() => store.install(AGENT_A, broken, { force: true })).toThrow(/symbolic link/i);
    expect(store.list(AGENT_A)).toEqual([installed]);
    expect(readFileSync(join(installed.path, "SKILL.md"), "utf8")).toContain("known good");
    expect(store.scope(AGENT_A, [{ name: installed.name, digest: installed.digest }]).roots)
      .toHaveLength(1);
  });

  test("rejects a Runtime-invalid manifest before replacement and preserves the current package", () => {
    const dataDir = temporary("voxloom-agent-skill-manifest-parity-");
    const sourceRoot = temporary("voxloom-agent-skill-manifest-parity-source-");
    const store = new AgentSkillStore(dataDir);
    const installed = store.install(
      AGENT_A,
      skillSource(sourceRoot, "release-notes", "known good"),
    );
    const invalid = skillSource(sourceRoot, "release-notes", "invalid replacement");
    writeFileSync(
      join(invalid, "SKILL.md"),
      "---\nname: release-notes\ndescription: invalid permissions\npermissions:\n  filesystem:\n    read: 123\n---\nBody\n",
    );

    expect(() => store.install(AGENT_A, invalid, { force: true }))
      .toThrow(/permissions\.filesystem\.read/i);
    expect(store.list(AGENT_A)).toEqual([installed]);
    expect(readFileSync(join(installed.path, "SKILL.md"), "utf8")).toContain("known good");
  });

  test("rejects resource paths that Runtime cannot freeze", () => {
    const dataDir = temporary("voxloom-agent-skill-resource-path-");
    const sourceRoot = temporary("voxloom-agent-skill-resource-path-source-");
    const store = new AgentSkillStore(dataDir);
    const invalid = skillSource(sourceRoot, "invalid-resource-path", "instructions");
    writeFileSync(join(invalid, "bad\\resource.txt"), "invalid on Runtime");

    expect(() => store.install(AGENT_A, invalid)).toThrow(/resource path|backslash/i);
  });

  test("rejects manifest metadata that Runtime cannot freeze", () => {
    const dataDir = temporary("voxloom-agent-skill-runtime-metadata-");
    const sourceRoot = temporary("voxloom-agent-skill-runtime-metadata-source-");
    const store = new AgentSkillStore(dataDir);
    const installed = store.install(
      AGENT_A,
      skillSource(sourceRoot, "invalid-metadata", "known good"),
    );
    const invalid = skillSource(sourceRoot, "invalid-metadata", "instructions");
    writeFileSync(
      join(invalid, "SKILL.md"),
      `---\nname: invalid-metadata\ndisplay_name: ${"x".repeat(2049)}\ndescription: invalid metadata\n---\nBody\n`,
    );

    expect(() => store.install(AGENT_A, invalid, { force: true })).toThrow(/name|metadata|2048/i);
    expect(store.list(AGENT_A)).toEqual([installed]);
    expect(readFileSync(join(installed.path, "SKILL.md"), "utf8")).toContain("known good");
  });

  test("produces a selected snapshot accepted by strict Runtime discovery", () => {
    const dataDir = temporary("voxloom-agent-skill-runtime-roundtrip-");
    const sourceRoot = temporary("voxloom-agent-skill-runtime-roundtrip-source-");
    const source = skillSource(sourceRoot, "release-notes", "Use the release workflow.");
    writeFileSync(
      join(source, "SKILL.md"),
      "---\nname: release-notes\ndescription: Release notes\npermissions:\n  filesystem:\n    read:\n      - ./references\n    write: false\nrequires_tools:\n  - shell\n---\nUse the release workflow.\n",
    );
    const store = new AgentSkillStore(dataDir);
    const installed = store.install(AGENT_A, source);
    const scope = store.scope(AGENT_A, [{ name: installed.name, digest: installed.digest }]);

    const discovered = listExternalSkillsStrict(scope.roots, {
      requiredManifestRoots: scope.roots,
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      qualified_skill_id: "release-notes",
      name: "release-notes",
      description: "Release notes",
    });
  });

  test("rejects a scope whose distinct package names collapse to one Runtime Skill id", () => {
    const dataDir = temporary("voxloom-agent-skill-runtime-identity-");
    const sourceRoot = temporary("voxloom-agent-skill-runtime-identity-source-");
    const store = new AgentSkillStore(dataDir);
    const alpha = skillSource(sourceRoot, "alpha-skill", "Alpha");
    const beta = skillSource(sourceRoot, "beta-skill", "Beta");
    for (const [source, name] of [[alpha, "alpha-skill"], [beta, "beta-skill"]] as const) {
      writeFileSync(
        join(source, "SKILL.md"),
        `---\nid: shared-runtime-id\nname: ${name}\ndescription: ${name}\n---\nBody\n`,
      );
      store.install(AGENT_A, source);
    }

    expect(() => store.select(AGENT_A, ["alpha-skill", "beta-skill"]))
      .toThrow(/Runtime|identity|discover/i);
  });
});
