import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePluginDefinition } from "../src/plugins/manifest.ts";
import { pluginIdSchema, pluginSkillIdSchema } from "../src/plugins/model.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";

const roots: string[] = [];
test('credential-only authentication needs no browser origin but browser authentication does', () => {
  const value = manifest();
  value.auth = { adapter: 'auth.js', allowedAuthorizationOrigins: [], kinds: ['credential_input'] };
  expect(parsePluginDefinition(value).auth?.kinds).toEqual(['credential_input']);
  value.auth.kinds.push('browser_authorization');
  expect(() => parsePluginDefinition(value)).toThrow();
});
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function manifest(): any {
  const root = mkdtempSync(join(tmpdir(), "voxloom-plugin-manifest-")); roots.push(root);
  return JSON.parse(readFileSync(join(writePluginPackage(root, { id: "example" }), "plugin.json"), "utf8"));
}

test("parses complete declarative manifest and typed personal configuration", () => {
  const value = manifest();
  value.configFields = [
    { key: "workspace", type: "text", label: "Workspace", required: false, default: "home" },
    { key: "verbose", type: "boolean", label: "Verbose", required: false, default: false },
    { key: "region", type: "select", label: "Region", required: true, default: "cn", options: [{ value: "cn", label: "China" }] },
  ];
  value.auth = { adapter: "auth/adapter.js", allowedAuthorizationOrigins: ["https://example.com"], kinds: ["device_code"] };
  value.capabilities = ["documents.read"];
  value.dependencies = [{ id: "cli", source: "managed", path: "example/cli", sha256: "a".repeat(64), executable: true }];
  value.commands = [{ alias: "example", adapter: "cli/adapter.js", executable: "cli", platforms: ["darwin", "linux"] }];
  expect(parsePluginDefinition(value)).toEqual(value);
  expect(pluginSkillIdSchema.parse("example:guide")).toBe("example:guide");
});

test.each(["", "Example", "../example", "a/b", "a:b", "a".repeat(65)])("rejects invalid plugin ID %j", id => {
  expect(() => pluginIdSchema.parse(id)).toThrow();
});
test.each(["1", "01.0.0", "1.0", "1.0.0-01", "v1.0.0", "../1.0.0"])("rejects invalid SemVer %j", version => {
  expect(() => parsePluginDefinition({ ...manifest(), version })).toThrow();
});
test.each(["1.0.0", "0.1.0-beta.1+build.2"])("accepts SemVer %j", version => {
  expect(parsePluginDefinition({ ...manifest(), version }).version).toBe(version);
});
test.each(["../outside.md", "/tmp/outside.md", "C:/outside.md", "skills/../outside.md", "skills\\outside.md", "./guide.md", "skills//guide.md", "skills/guide.md\0"])("rejects escaped or noncanonical resources %j", path => {
  const value = manifest(); value.skills[0].resources = [path];
  expect(() => parsePluginDefinition(value)).toThrow();
});
test.each(["voxloom-self-management", "voxloom-product-guide", "voxloom-connected-accounts", "voxloom-coding-delivery"])("rejects reserved builtin name %s", name => {
  const value = manifest(); value.skills[0].name = name;
  expect(() => parsePluginDefinition(value)).toThrow();
  expect(() => parsePluginDefinition({ ...manifest(), id: name })).toThrow();
});
test("rejects unknown fields at every manifest boundary", () => {
  expect(() => parsePluginDefinition({ ...manifest(), subcommands: [] })).toThrow();
  const value = manifest(); value.display.html = "<script>bad</script>";
  expect(() => parsePluginDefinition(value)).toThrow();
  const skill = manifest(); skill.skills[0].permissions = {};
  expect(() => parsePluginDefinition(skill)).toThrow();
});
test("rejects unsupported host API and empty manifest", () => {
  expect(() => parsePluginDefinition({})).toThrow();
  expect(() => parsePluginDefinition({ ...manifest(), hostApiVersion: 2 })).toThrow();
});
test("rejects duplicate aliases, skills, capabilities, config keys and dependency IDs", () => {
  const value = manifest();
  value.dependencies = [{ id: "cli", source: "managed", path: "example/cli", sha256: "a".repeat(64), executable: true }];
  value.commands = [{ alias: "example", adapter: "cli/adapter.js", executable: "cli", platforms: ["linux"] }];
  value.configFields = [{ key: "region", type: "text", label: "Region", required: false }];
  value.capabilities = ["documents.read"];
  for (const key of ["commands", "skills", "dependencies", "configFields", "capabilities"]) {
    expect(() => parsePluginDefinition({ ...value, [key]: [value[key][0], value[key][0]] })).toThrow();
  }
});
test("rejects duplicate resources and missing or nonexecutable command dependencies", () => {
  const value = manifest(); value.skills[0].resources = ["references/a.md", "references/a.md"];
  expect(() => parsePluginDefinition(value)).toThrow();
  const command = manifest(); command.commands = [{ alias: "example", adapter: "cli/adapter.js", executable: "cli", platforms: ["linux"] }];
  expect(() => parsePluginDefinition(command)).toThrow();
  command.dependencies = [{ id: "cli", source: "managed", path: "example/cli", sha256: "a".repeat(64), executable: false }];
  expect(() => parsePluginDefinition(command)).toThrow();
});
test("rejects secrets, malformed origins, invalid defaults and arbitrary frontend configuration", () => {
  const value = manifest();
  for (const field of [
    { key: "secret", type: "password", label: "Secret", required: true },
    { key: "flag", type: "boolean", label: "Flag", required: false, default: "yes" },
    { key: "region", type: "select", label: "Region", required: true, default: "other", options: [{ value: "cn", label: "China" }] },
    { key: "html", type: "text", label: "HTML", required: false, html: "<b>html</b>" },
  ]) expect(() => parsePluginDefinition({ ...value, configFields: [field] })).toThrow();
  for (const origin of ["javascript:alert(1)", "https://example.com/path", "https://user:pass@example.com", "http://example.com"]) {
    expect(() => parsePluginDefinition({ ...value, auth: { adapter: "auth.js", allowedAuthorizationOrigins: [origin], kinds: ["device_code"] } })).toThrow();
  }
});


test("rejects duplicate select values and resource declarations across Skills", () => {
  const value = manifest();
  value.configFields = [{ key: "region", type: "select", label: "Region", required: false, options: [{ value: "cn", label: "One" }, { value: "cn", label: "Two" }] }];
  expect(() => parsePluginDefinition(value)).toThrow();
  const duplicate = manifest(); duplicate.skills[0].resources = ["references/shared.md"];
  duplicate.skills.push({ name: "another", description: "Another", entry: "skills/another/SKILL.md", resources: ["references/shared.md"] });
  expect(() => parsePluginDefinition(duplicate)).toThrow();
});
