import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { accountWorkerEnvironment, prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService, type AdminServiceOptions } from "../src/admin/admin-service.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-integrations-"));
  roots.push(root);
  return resolvePaths(root, {});
}
async function integrationModule() {
  const module = await import("../src/config/account-integrations.ts").catch(() => null);
  expect(module?.readAccountIntegrationSettings).toBeFunction();
  return module!;
}
const EMPTY = { qcaEndpoint: "", qcaTokenConfigured: false, exaApiKeyConfigured: false, braveApiKeyConfigured: false };
const sandboxExecutable = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : process.platform === "linux" ? "/usr/bin/bwrap" : "";
let supportsSandbox = false;
try { fs.accessSync(sandboxExecutable, fs.constants.X_OK); supportsSandbox = sandboxExecutable !== ""; } catch {}

test("missing integration file returns empty public settings, environment and stable empty fingerprint", async () => {
  const mod = await integrationModule(); const paths = fixture();
  expect(mod.readAccountIntegrationSettings(paths)).toEqual(EMPTY);
  expect(mod.accountIntegrationEnvironment(paths.root)).toEqual({});
  expect(mod.accountIntegrationDigest(paths.root)).toMatch(/^[a-f0-9]{64}$/);
  expect(mod.accountIntegrationDigest(paths.root)).toBe(mod.accountIntegrationDigest(fixture().root));
  expect(lstatSync(paths.root).isDirectory()).toBe(true);
});

test("strict own-account updates redact secrets, retain omissions, clear empty values and write mode 0600", async () => {
  const mod = await integrationModule(); const paths = fixture(); const other = fixture();
  const result = mod.writeAccountIntegrationSettings(paths, { qcaEndpoint: "https://qca.example/api/", qcaToken: "private-pat", exaApiKey: "private-exa", braveApiKey: "private-brave" });
  expect(result).toEqual({ qcaEndpoint: "https://qca.example/api", qcaTokenConfigured: true, exaApiKeyConfigured: true, braveApiKeyConfigured: true });
  expect(JSON.stringify(result)).not.toContain("private-");
  expect(mod.accountIntegrationEnvironment(paths.root)).toEqual({ VOXLOOM_QCA_ENDPOINT: result.qcaEndpoint, VOXLOOM_QCA_PAT: "private-pat", VOXLOOM_EXA_API_KEY: "private-exa", VOXLOOM_BRAVE_API_KEY: "private-brave" });
  expect(mod.readAccountIntegrationSettings(other)).toEqual(EMPTY);
  const digest = mod.accountIntegrationDigest(paths.root);
  mod.writeAccountIntegrationSettings(paths, {});
  expect(mod.accountIntegrationDigest(paths.root)).toBe(digest);
  mod.writeAccountIntegrationSettings(paths, { qcaToken: "replacement" });
  expect(mod.accountIntegrationDigest(paths.root)).not.toBe(digest);
  expect(mod.readAccountIntegrationSettings(paths).exaApiKeyConfigured).toBe(true);
  mod.writeAccountIntegrationSettings(paths, { qcaEndpoint: "", qcaToken: "", exaApiKey: "", braveApiKey: "" });
  expect(mod.readAccountIntegrationSettings(paths)).toEqual(EMPTY);
  expect(mod.accountIntegrationDigest(paths.root)).toBe(mod.accountIntegrationDigest(other.root));
  expect(lstatSync(join(paths.root, "integrations.json")).mode & 0o777).toBe(0o600);
});

for (const invalid of [null, [], { HOME: "/root" }, { qcaToken: 3 }, { exaApiKey: null }, { qcaToken: "x".repeat(8193) }, { qcaToken: "nul\u0000secret" }, { qcaToken: "line\nbreak" }, ...["http://qca.example", "https://user:secret@qca.example", "https://qca.example?secret=pat", "https://qca.example#secret", "https://qca.example?", "https://qca.example#"].map(qcaEndpoint => ({ qcaEndpoint }))]) {
  test("invalid integration patch fails generically without modifying own settings", async () => {
    const mod = await integrationModule(); const paths = fixture();
    mod.writeAccountIntegrationSettings(paths, { qcaToken: "retained" });
    const before = readFileSync(join(paths.root, "integrations.json"), "utf8");
    expect(() => mod.writeAccountIntegrationSettings(paths, invalid as never)).toThrow("Invalid account integration settings");
    expect(readFileSync(join(paths.root, "integrations.json"), "utf8")).toBe(before);
  });
}

test("on-disk config is strict, bounded, regular and fails closed for reads and writes", async () => {
  const mod = await integrationModule(); const paths = fixture(); const file = join(paths.root, "integrations.json");
  for (const content of ["not-json-secret", JSON.stringify({ PATH: "root-secret" }), " ".repeat(65537), JSON.stringify({ braveApiKey: "x".repeat(8193) })]) {
    writeFileSync(file, content);
    for (const read of [() => mod.readAccountIntegrationSettings(paths), () => mod.accountIntegrationEnvironment(paths.root), () => mod.accountIntegrationDigest(paths.root), () => mod.writeAccountIntegrationSettings(paths, {})]) expect(read).toThrow("Invalid account integration settings");
  }
  rmSync(file); mkdirSync(file);
  expect(() => mod.accountIntegrationEnvironment(paths.root)).toThrow("Invalid account integration settings");
});

test("readonly symlink and hardlink files never disclose or modify another root", async () => {
  const mod = await integrationModule(); const paths = fixture(); const other = fixture();
  mod.writeAccountIntegrationSettings(other, { qcaToken: "other-account-secret" });
  const source = join(other.root, "integrations.json"); const target = join(paths.root, "integrations.json");
  chmodSync(source, 0o400);
  for (const link of [symlinkSync, linkSync]) {
    link(source, target);
    for (const operation of [() => mod.readAccountIntegrationSettings(paths), () => mod.accountIntegrationEnvironment(paths.root), () => mod.accountIntegrationDigest(paths.root), () => mod.writeAccountIntegrationSettings(paths, { qcaToken: "new" })]) expect(operation).toThrow("Invalid account integration settings");
    expect(lstatSync(source).mode & 0o777).toBe(0o400);
    expect(readFileSync(source, "utf8")).toContain("other-account-secret");
    rmSync(target);
  }
});

test("symlink ancestors, dangling links and noncanonical roots are rejected, even without a file", async () => {
  const mod = await integrationModule(); const paths = fixture(); const other = fixture();
  const link = join(paths.root, "linked"); symlinkSync(other.root, link);
  for (const root of [link, `${paths.root}/../${paths.root.split("/").at(-1)}`, `${paths.root}/`, "relative"]) {
    expect(() => mod.accountIntegrationEnvironment(root)).toThrow("Invalid account integration settings");
  }
  symlinkSync(join(other.root, "absent"), join(paths.root, "integrations.json"));
  expect(() => mod.readAccountIntegrationSettings(paths)).toThrow("Invalid account integration settings");
});

test("tenant environment adds only its own integration whitelist after root secret scrub", async () => {
  const mod = await integrationModule(); const paths = fixture(); const layout = prepareAccountTenant(paths, crypto.randomUUID());
  mod.writeAccountIntegrationSettings(paths, { qcaToken: "platform-secret", exaApiKey: "platform-exa" });
  expect(accountWorkerEnvironment(layout)).not.toHaveProperty("VOXLOOM_QCA_PAT");
  mod.writeAccountIntegrationSettings(layout.paths, { qcaEndpoint: "https://own.example", qcaToken: "own-pat", exaApiKey: "own-exa", braveApiKey: "own-brave" });
  expect(accountWorkerEnvironment(layout)).toMatchObject({ HOME: layout.home, VOXLOOM_PLATFORM_ROOT: paths.root, VOXLOOM_QCA_ENDPOINT: "https://own.example", VOXLOOM_QCA_PAT: "own-pat", VOXLOOM_EXA_API_KEY: "own-exa", VOXLOOM_BRAVE_API_KEY: "own-brave" });
});

test.each(["read", "write"] as const)("%s stays pinned to the own root during an ancestor symlink swap", async operation => {
  const mod = await integrationModule(); const parent = fixture(); const other = fixture();
  const root = join(parent.root, "account"); mkdirSync(root);
  const paths = resolvePaths(root, {});
  mod.writeAccountIntegrationSettings(paths, { qcaToken: "own" });
  mod.writeAccountIntegrationSettings(other, { qcaToken: "foreign" });
  const original = fs.realpathSync;
  const moved = join(parent.root, "moved"); let swapped = false;
  const hook = spyOn(fs, "realpathSync").mockImplementation(((path: string, options?: never) => {
    const result = original(path, options);
    if (path === root && !swapped) { swapped = true; fs.renameSync(root, moved); symlinkSync(other.root, root); }
    return result;
  }) as typeof fs.realpathSync);
  try {
    if (operation === "read") expect(mod.accountIntegrationEnvironment(root).VOXLOOM_QCA_PAT).toBe("own");
    else mod.writeAccountIntegrationSettings(paths, { qcaToken: "updated-own" });
    expect(swapped).toBe(true);
  } finally { hook.mockRestore(); }
  expect(mod.accountIntegrationEnvironment(other.root).VOXLOOM_QCA_PAT).toBe("foreign");
  expect(mod.accountIntegrationEnvironment(moved).VOXLOOM_QCA_PAT).toBe(operation === "read" ? "own" : "updated-own");
  expect(() => mod.accountIntegrationEnvironment(root)).toThrow("Invalid account integration settings");
});

test("atomic replacement creates a private file before writing credentials and leaves the previous descriptor intact", async () => {
  const mod = await integrationModule(); const paths = fixture();
  mod.writeAccountIntegrationSettings(paths, { qcaToken: "old" });
  const old = fs.openSync(join(paths.root, "integrations.json"), "r");
  const original = fs.fchmodSync; let observed = false;
  const hook = spyOn(fs, "fchmodSync").mockImplementation((fd, mode) => {
    observed = true;
    expect(fs.fstatSync(fd).mode & 0o777).toBe(0o600);
    expect(fs.fstatSync(fd).size).toBe(0);
    return original(fd, mode);
  });
  try {
    mod.writeAccountIntegrationSettings(paths, { qcaToken: "new" });
    expect(observed).toBe(true);
    expect(readFileSync(old, "utf8")).toContain('"old"');
    expect(fs.readdirSync(paths.root)).toEqual(["integrations.json"]);
  } finally { hook.mockRestore(); fs.closeSync(old); }
});

test.skipIf(!supportsSandbox)("sandboxed personal worker can read and atomically update only its own integration file", async () => {
  const mod = await integrationModule(); const platform = fixture();
  const layout = prepareAccountTenant(platform, crypto.randomUUID());
  mod.writeAccountIntegrationSettings(layout.paths, { qcaToken: "personal" });
  const { accountWorkerCommand } = await import("../src/accounts/tenant-layout.ts");
  const command = accountWorkerCommand(layout, "console", { sandbox: true });
  const separator = command.indexOf("--");
  const prefix = separator === -1 ? command.slice(0, 3) : command.slice(0, separator + 1);
  const child = Bun.spawn({
    cmd: [...prefix, process.execPath, "-e", `import {readAccountIntegrationSettings,writeAccountIntegrationSettings} from ${JSON.stringify(new URL("../src/config/account-integrations.ts", import.meta.url).pathname)}; const paths = {root:${JSON.stringify(layout.root)}}; if (!readAccountIntegrationSettings(paths).qcaTokenConfigured) process.exit(2); if (!writeAccountIntegrationSettings(paths,{exaApiKey:"personal-exa"}).exaApiKeyConfigured) process.exit(3);`],
    cwd: layout.root, env: accountWorkerEnvironment(layout), stdout: "pipe", stderr: "pipe",
  });
  const code = await child.exited;
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toBe("");
  expect(code).toBe(0);
  expect(mod.readAccountIntegrationSettings(layout.paths).exaApiKeyConfigured).toBe(true);
});

test("admin integration methods require own paths and return only the public DTO", () => {
  const paths = fixture();
  // These methods must depend only on #requirePaths(), not model or credential dispatch.
  const service = new AdminService({ paths } as AdminServiceOptions);
  expect(service.integrations).toBeFunction(); expect(service.updateIntegrations).toBeFunction();
  expect(service.integrations()).toEqual(EMPTY);
  expect(service.updateIntegrations({ qcaToken: "secret" })).toEqual({ ...EMPTY, qcaTokenConfigured: true });
  expect(new AdminService({ paths: fixture() } as AdminServiceOptions).integrations()).toEqual(EMPTY);
  expect(() => new AdminService({} as AdminServiceOptions).integrations()).toThrow("unavailable");
});
