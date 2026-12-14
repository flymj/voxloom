import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stageEmbeddedPluginPackageSync, stagePluginPackage, verifyPluginPackage, verifyPluginPackageSync } from "../src/plugins/package-store.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, { recursive: true, force: true }); } });
function temporary(): string { const root = mkdtempSync(join(tmpdir(), "voxloom-plugin-store-")); roots.push(root); return root; }
function changeManifest(source: string, edit: (value: any) => void): void {
  const file = join(source, "plugin.json"); const value = JSON.parse(readFileSync(file, "utf8")); edit(value); writeFileSync(file, JSON.stringify(value));
}
function overwrite(file: string, bytes: string): void { chmodSync(file, 0o644); writeFileSync(file, bytes); chmodSync(file, 0o444); }

test("copying does not execute adapter; input mutation cannot alter stored bytes", async () => {
  const root = temporary(); const sentinel = join(root, "adapter-executed");
  const source = writePluginPackage(root, { id: "example", files: { "auth/adapter.js": `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'executed');` } });
  changeManifest(source, value => { value.auth = { adapter: "auth/adapter.js", allowedAuthorizationOrigins: ["https://example.com"], kinds: ["device_code"] }; });
  const originalSkill = readFileSync(join(source, "skills/guide/SKILL.md"), "utf8");
  const stored = await stagePluginPackage(source, join(root, "packages"));
  expect(existsSync(sentinel)).toBe(false);
  writeFileSync(join(source, "skills/guide/SKILL.md"), "changed source");
  expect(readFileSync(join(stored.root, "skills/guide/SKILL.md"), "utf8")).toBe(originalSkill);
  expect(stored.ref).toMatchObject({ pluginId: "example", version: "1.0.0" });
  expect(stored.ref.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(statSync(join(stored.root, "plugin.json")).mode & 0o222).toBe(0);
  await verifyPluginPackage(stored);
  verifyPluginPackageSync(stored);
});

test("publishes packages at the ID/version/digest root used by consumers", async () => {
  const root = temporary(); const packages = join(root, "packages");
  const stored = await stagePluginPackage(writePluginPackage(root, { id: "example" }), packages);
  const versionRoot = join(realpathSync(packages), "example", "1.0.0");
  expect(stored.root).toBe(join(versionRoot, stored.ref.digest));
  expect(readdirSync(versionRoot)).toEqual([stored.ref.digest]);
  expect(existsSync(join(versionRoot, stored.ref.digest, "plugin.json"))).toBe(true);
  await verifyPluginPackage(stored);
  verifyPluginPackageSync(stored);
});

test.each(["skills/guide/SKILL.md", "skills/guide/references/api.md", "scripts/run.js", "plugin.json"])("digest covers bytes of %s", async path => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example", files: { "skills/guide/references/api.md": "original reference", "scripts/run.js": "original script" } });
  changeManifest(source, value => { value.skills[0].resources = ["skills/guide/references/api.md"]; value.scripts = ["scripts/run.js"]; });
  const first = await stagePluginPackage(source, join(root, "first"));
  writeFileSync(join(source, path), path === "plugin.json" ? readFileSync(join(source, path), "utf8").replace("Example plugin", "New display") : "modified bytes");
  const second = await stagePluginPackage(source, join(root, "second"));
  expect(second.ref.digest).not.toBe(first.ref.digest);
});

test("same id and version cannot overwrite different content; identical staging is idempotent", async () => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example" }); const packages = join(root, "packages");
  const first = await stagePluginPackage(source, packages);
  expect((await stagePluginPackage(source, packages)).ref).toEqual(first.ref);
  writeFileSync(join(source, "skills/guide/SKILL.md"), "new bytes");
  await expect(stagePluginPackage(source, packages)).rejects.toThrow();
  await verifyPluginPackage(first);
});

test.each(["file", "directory", "root", "hardlink"])("rejects linked resources (%s)", async kind => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example" });
  const outside = join(root, "outside.md"); writeFileSync(outside, "outside");
  let selected = source;
  if (kind === "file" || kind === "hardlink") {
    const path = join(source, "skills/guide/SKILL.md"); rmSync(path);
    if (kind === "file") symlinkSync(outside, path); else linkSync(outside, path);
  } else if (kind === "directory") {
    rmSync(join(source, "skills/guide"), { recursive: true }); symlinkSync(root, join(source, "skills/guide"));
  } else { selected = join(root, "linked-package"); symlinkSync(source, selected); }
  await expect(stagePluginPackage(selected, join(root, "packages"))).rejects.toThrow();
});

test("rejects empty packages, missing declarations and nonregular files", async () => {
  const root = temporary(); const empty = join(root, "empty"); mkdirSync(empty);
  await expect(stagePluginPackage(empty, join(root, "packages"))).rejects.toThrow();
  const source = writePluginPackage(root, { id: "example" });
  changeManifest(source, value => { value.scripts = ["scripts/missing.js"]; });
  await expect(stagePluginPackage(source, join(root, "packages"))).rejects.toThrow();
  const fifo = writePluginPackage(root, { id: "fifo" }); execFileSync("mkfifo", [join(fifo, "unexpected-pipe")]);
  await expect(stagePluginPackage(fifo, join(root, "packages"))).rejects.toThrow();
});

test("checks package dependencies but allows absent declared managed assets until activation", async () => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example", files: { "cli/tool": "#!/bin/sh\nexit 0\n", "cli/adapter.js": "export default {};" } });
  const sha256 = createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex"); chmodSync(join(source, "cli/tool"), 0o755);
  changeManifest(source, value => {
    value.dependencies = [{ id: "cli", source: "package", path: "cli/tool", sha256, executable: true }, { id: "interpreter", source: "managed", path: "node/22/bin/node", sha256: "b".repeat(64), executable: true }];
    value.commands = [{ alias: "example", adapter: "cli/adapter.js", executable: "cli", platforms: ["linux"] }];
  });
  const stored = await stagePluginPackage(source, join(root, "packages")); await verifyPluginPackage(stored);
  expect(statSync(join(stored.root, "cli/tool")).mode & 0o111).toBe(0o111);
  writeFileSync(join(source, "cli/tool"), "tampered binary");
  await expect(stagePluginPackage(source, join(root, "other"))).rejects.toThrow();
});

test.each(["content", "manifest", "mode", "extra-file", "extra-directory", "removed-file", "symlink", "definition", "ref", "inventory", "inventory-mode", "special-mode"])("verification rejects stored %s tampering", async kind => {
  const root = temporary(); const stored = await stagePluginPackage(writePluginPackage(root, { id: "example" }), join(root, "packages"));
  const skill = join(stored.root, "skills/guide/SKILL.md");
  if (kind === "content") overwrite(skill, "tampered skill");
  if (kind === "manifest") overwrite(join(stored.root, "plugin.json"), readFileSync(join(stored.root, "plugin.json"), "utf8").replace("Example plugin", "Tampered name"));
  if (kind === "mode") chmodSync(skill, 0o755);
  if (kind === "extra-file" || kind === "extra-directory") { chmodSync(stored.root, 0o755); if (kind === "extra-file") writeFileSync(join(stored.root, "extra.md"), "extra"); else mkdirSync(join(stored.root, "extra")); chmodSync(stored.root, 0o555); }
  if (kind === "removed-file" || kind === "symlink") { chmodSync(dirname(skill), 0o755); rmSync(skill); if (kind === "symlink") symlinkSync(join(root, "outside"), skill); chmodSync(dirname(skill), 0o555); }
  if (kind === "inventory") {
    const path = join(stored.root, ".voxloom-package.json");
    const value = JSON.parse(readFileSync(path, "utf8"));
    value.entries = value.entries.filter((entry: { path: string }) => entry.path !== "skills/guide/SKILL.md");
    overwrite(path, JSON.stringify(value));
  }
  if (kind === "inventory-mode") chmodSync(join(stored.root, ".voxloom-package.json"), 0o644);
  if (kind === "special-mode") execFileSync("chmod", ["4444", skill]);
  if (kind === "definition") stored.definition.display.name = "Tampered view";
  if (kind === "ref") stored.ref.pluginId = "another";
  await expect(verifyPluginPackage(stored)).rejects.toThrow();
  expect(() => verifyPluginPackageSync(stored)).toThrow();
});

test("failed staging leaves no partial saved package", async () => {
  const root = temporary(); const packages = join(root, "packages"); const source = writePluginPackage(root, { id: "example" });
  changeManifest(source, value => { value.scripts = ["scripts/missing.js"]; });
  await expect(stagePluginPackage(source, packages)).rejects.toThrow();
  if (existsSync(packages)) expect(readdirSync(packages, { recursive: true }).filter(name => String(name).includes(".stage-"))).toEqual([]);
});


test("concurrent different contents cannot publish the same ID and version", async () => {
  const root = temporary(); const packages = join(root, "packages");
  const first = writePluginPackage(root, { id: "example" });
  const second = writePluginPackage(root, { id: "example", files: { "skills/guide/SKILL.md": "different bytes" } });
  const results = await Promise.allSettled([stagePluginPackage(first, packages), stagePluginPackage(second, packages)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
  for (const result of results) if (result.status === "fulfilled") {
    await verifyPluginPackage(result.value);
    expect(readdirSync(join(packages, "example", "1.0.0"))).toEqual([result.value.ref.digest]);
  }
  expect(readdirSync(join(packages, "example"))).toEqual(["1.0.0"]);
});

test("concurrent identical installs converge on the same verified package", async () => {
  const root = temporary(); const packages = join(root, "packages"); const source = writePluginPackage(root, { id: "example" });
  const [first, second] = await Promise.all([stagePluginPackage(source, packages), stagePluginPackage(source, packages)]);
  expect(first).toEqual(second); await verifyPluginPackage(first);
  expect(readdirSync(join(packages, "example", "1.0.0"))).toEqual([first.ref.digest]);
  expect(readdirSync(join(packages, "example"))).toEqual(["1.0.0"]);
});

test("digest normalizes write and ownership permissions but covers executable intent", async () => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example" }); const skill = join(source, "skills/guide/SKILL.md");
  chmodSync(skill, 0o600); const first = await stagePluginPackage(source, join(root, "first"));
  chmodSync(skill, 0o644); const second = await stagePluginPackage(source, join(root, "second"));
  expect(second.ref.digest).toBe(first.ref.digest);
  chmodSync(skill, 0o755); const executable = await stagePluginPackage(source, join(root, "executable"));
  expect(executable.ref.digest).not.toBe(first.ref.digest);
});

test("reserves private inventory and refuses corrupt existing versions", async () => {
  const root = temporary(); const source = writePluginPackage(root, { id: "example", files: { ".voxloom-package.json": "untrusted inventory" } });
  await expect(stagePluginPackage(source, join(root, "packages"))).rejects.toThrow(/Reserved/);
  rmSync(join(source, ".voxloom-package.json"));
  const stored = await stagePluginPackage(source, join(root, "packages"));
  chmodSync(stored.root, 0o755); rmSync(join(stored.root, ".voxloom-package.json")); chmodSync(stored.root, 0o555);
  await expect(stagePluginPackage(source, join(root, "packages"))).rejects.toThrow();
  expect(existsSync(join(stored.root, ".voxloom-package.json"))).toBe(false);
});

test("publishes version containers as read-only 0o555 after rename for both async and embedded staging", async () => {
  const root = temporary();
  const asyncPackages = join(root, "async-packages");
  const stored = await stagePluginPackage(writePluginPackage(root, { id: "example" }), asyncPackages);
  const asyncVersionDir = join(realpathSync(asyncPackages), "example", "1.0.0");
  expect(statSync(asyncVersionDir).mode & 0o777).toBe(0o555);
  expect(statSync(stored.root).mode & 0o777).toBe(0o555);

  const syncPackages = join(root, "sync-packages");
  const asset = {
    files: {
      "plugin.json": {
        text: JSON.stringify({
          id: "embedded-example",
          version: "0.2.2",
          hostApiVersion: 1,
          display: { name: "Embedded", description: "Embedded fixture", icon: "package" },
          configFields: [],
          auth: null,
          capabilities: [],
          skills: [{ name: "guide", description: "Guide", entry: "skills/guide/SKILL.md", resources: [] }],
          scripts: [],
          commands: [],
          dependencies: [],
          credentialFormat: "v1",
        }),
        executable: false,
      },
      "skills/guide/SKILL.md": { text: "---\nname: guide\ndescription: Guide\n---\nGuide\n", executable: false },
    },
  };
  const embedded = stageEmbeddedPluginPackageSync(asset, syncPackages);
  const syncVersionDir = join(realpathSync(syncPackages), "embedded-example", "0.2.2");
  expect(statSync(syncVersionDir).mode & 0o777).toBe(0o555);
  expect(statSync(embedded.root).mode & 0o777).toBe(0o555);
  expect(stageEmbeddedPluginPackageSync(asset, syncPackages)).toEqual(embedded);
});
