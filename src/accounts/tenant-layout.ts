import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

import { BUILD_INFO } from "../build-info.ts";
import { accountIntegrationEnvironment } from "../config/account-integrations.ts";
import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { GIT_HOSTS_ENV, REPO_CACHE_ENV } from "../config/git-hosts.ts";
import { SHARED_SKILL_ROOTS_ENV, SKILL_SOURCE_HOSTS_ENV, type SkillRootEntry } from "../config/skill-roots.ts";
import { platformGitHosts, platformRepoCache, platformSharedSkillRoots, platformSkillSourceHosts } from "./shared-skill-roots.ts";
import { WEB_ACCESS_DEFAULT_ENV, platformWebAccessSnapshot } from "../web/platform-web-access.ts";

export type AccountWorkerKind = "console" | "serve";

export interface AccountTenantLayout {
  accountId: string;
  platformRoot: string;
  root: string;
  home: string;
  temporary: string;
  paths: VoxLoomPaths;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function validateAccountId(accountId: string): void {
  if (accountId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(accountId)) {
    throw new Error("Account ID must be a UUID");
  }
}

// Validate every existing component before any mkdir, chmod, or settings creation.
function validatePath(path: string, file = false): void {
  if (!isAbsolute(path) || resolve(path) !== path || /[\\\u0000-\u001f\u007f]/u.test(path)) {
    throw new Error("Account paths must be canonical absolute paths without traversal");
  }
  const base = parse(path).root;
  let current = base;
  for (const part of path.slice(base.length).split("/")) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error(`Account path contains a symlink: ${current}`);
    if (current === path && file ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`Account path has an unexpected file type: ${current}`);
    }
    if (realpathSync(current) !== current) throw new Error(`Account path is not canonical: ${current}`);
  }
}

export function prepareAccountTenant(platformPaths: VoxLoomPaths, accountId: string): AccountTenantLayout {
  validateAccountId(accountId);
  validatePath(platformPaths.root);
  const root = join(platformPaths.root, "users", accountId);
  const home = join(root, "home");
  const temporary = join(root, "tmp");
  const projects = join(root, "projects");
  const settings = join(root, "settings.json");
  validatePath(home);
  validatePath(temporary);
  validatePath(projects);
  validatePath(settings, true);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const directory of [root, home, temporary, projects]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    validatePath(directory);
    if ((lstatSync(directory).mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  }
  const platformRoot = realpathSync(platformPaths.root);
  if (realpathSync(root) !== join(platformRoot, "users", accountId)) {
    throw new Error("Account root escaped its canonical platform root");
  }
  try {
    writeFileSync(settings, `${JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "", webAccessEnabled: true })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    validatePath(settings, true);
  }
  return { accountId, platformRoot, root, home, temporary, paths: resolvePaths(root, {}) };
}

/**
 * Removes `users/<accountId>` only while it is exactly the seeded skeleton (`home/`, `tmp/`, `projects/` empty, and
 * `settings.json`). Anything else, or any unexpected file type, keeps the directory: "kept". "absent": nothing to remove.
 */
export function removeSeededTenant(platformPaths: VoxLoomPaths, accountId: string): "removed" | "kept" | "absent" {
  validateAccountId(accountId);
  const root = join(platformPaths.root, "users", accountId);
  let info;
  try { info = lstatSync(root); } catch (error) { if (isMissing(error)) return "absent"; return "kept"; }
  if (!info.isDirectory() || info.isSymbolicLink()) return "kept";
  try {
    for (const name of readdirSync(root)) {
      const entry = lstatSync(join(root, name));
      if (name === "settings.json") { if (!entry.isFile()) return "kept"; continue; }
      if (!["home", "tmp", "projects"].includes(name) || !entry.isDirectory() || entry.isSymbolicLink()
        || readdirSync(join(root, name)).length > 0) return "kept";
    }
    rmSync(root, { recursive: true, force: true });
    return "removed";
  } catch { return "kept"; }
}

export function accountWorkerEnvironment(layout: AccountTenantLayout, options?: { sharedSkillRoots?: readonly SkillRootEntry[]; skillSourceHosts?: readonly string[]; gitHosts?: readonly string[]; webAccessDefault?: "1" | "0"; hostEnv?: boolean }, sourceEnv: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const environment: Record<string, string> = {};
  const personalHostEnv = options?.hostEnv === true && !accountSandboxEnabled(sourceEnv);
  const inherited = [
    "PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
    "VOXLOOM_A1_HTTP_PROXY", "VOXLOOM_DWS_HTTP_PROXY", "VOXLOOM_GITHUB_HTTP_PROXY", "VOXLOOM_WEB_HTTP_PROXY",
    ...(personalHostEnv ? [
      "SSH_AUTH_SOCK", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
      "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    ] : []),
  ];
  for (const key of inherited) {
    const value = sourceEnv[key];
    if (value !== undefined) environment[key] = value;
  }
  const hostHome = personalHostEnv ? (sourceEnv.HOME?.trim() || undefined) : undefined;
  return {
    ...environment,
    ...accountIntegrationEnvironment(layout.root),
    HOME: layout.home,
    XDG_CONFIG_HOME: join(layout.home, ".config"),
    XDG_DATA_HOME: join(layout.home, ".local", "share"),
    XDG_CACHE_HOME: join(layout.home, ".cache"),
    TMPDIR: layout.temporary,
    TMP: layout.temporary,
    TEMP: layout.temporary,
    VOXLOOM_ACCOUNT_WORKER: "1",
    VOXLOOM_ACCOUNT_ID: layout.accountId,
    VOXLOOM_PLATFORM_ROOT: layout.platformRoot,
    ...(personalHostEnv ? { VOXLOOM_HOST_ENV_WORKER: "1", ...(hostHome ? { VOXLOOM_HOST_HOME: hostHome } : {}) } : {}),
    [SHARED_SKILL_ROOTS_ENV]: JSON.stringify(options?.sharedSkillRoots ?? platformSharedSkillRoots(layout.platformRoot)),
    [SKILL_SOURCE_HOSTS_ENV]: JSON.stringify(options?.skillSourceHosts ?? platformSkillSourceHosts(layout.platformRoot)),
    [GIT_HOSTS_ENV]: JSON.stringify(options?.gitHosts ?? platformGitHosts(layout.platformRoot)),
    [REPO_CACHE_ENV]: JSON.stringify(platformRepoCache(layout.platformRoot)),
    [WEB_ACCESS_DEFAULT_ENV]: options?.webAccessDefault ?? platformWebAccessSnapshot(layout.platformRoot),
  };
}

export function assertAccountResourcePath(paths: VoxLoomPaths, candidate: string): string {
  const canonical = realpathSync(candidate);
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") {
    // Service state and credentials share the tenant sandbox, but are never
    // user repository/knowledge roots. Compare against the literal projects
    // child so symlinking that child to private state cannot grant authority.
    const tenantRoot = realpathSync(paths.root);
    const projects = join(tenantRoot, "projects");
    const agentHomes = join(tenantRoot, "agent-homes");
    const inside = (root: string) => canonical === root || canonical.startsWith(`${root}/`);
    if (!inside(projects) && !inside(agentHomes)) {
      throw new Error("Resource path must be inside the account projects directory");
    }
  }
  return canonical;
}

function addApplicationReadPaths(allowRead: (path: string, directory?: boolean) => void): void {
  allowRead(process.execPath, false);
  if (BUILD_INFO.binaryMode === "compiled") return;
  const application = resolve(import.meta.dir, "../..");
  const packageCode = (root: string) => {
    allowRead(root, false);
    for (const part of ["src", "assets", "contracts", "skills", "node_modules", "sdk/agent-client/src"]) allowRead(join(root, part));
    for (const part of ["package.json", "tsconfig.json"]) allowRead(join(root, part), false);
  };
  packageCode(application);
  for (const provider of ["a1", "dws"]) allowRead(join(application, "plugins", provider, "auth/protocol.ts"), false);
  const core = join(application, "node_modules/@aerie/agent-core");
  packageCode(core);
  try {
    const actualCore = resolve(realpathSync(join(core, "src/index.ts")), "../..");
    packageCode(actualCore);
    const fixtures = resolve(actualCore, "../migration_fixtures/data/intent_prospective");
    allowRead(fixtures, false);
    for (const file of ["effects_view.json", "readonly_view.json"]) allowRead(join(fixtures, file), false);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  allowRead(resolve(application, "../aerie/agent-packs/aerie.coding"));
  // Source workers import the IME dictionaries; compiled workers embed them.
  for (const dictionary of ["pinyin", "wubi", "pinyin-ice", "pinyin-bigram"]) {
    allowRead(resolve(application, "../aerie/packaging", dictionary));
  }
}

function accountFilePolicy(layout: AccountTenantLayout, sharedSkillRoots: readonly SkillRootEntry[]): string[] {
  const readable = new Set<string>();
  const metadata = new Set<string>(["/etc", "/var", "/tmp"]);
  const ancestors = (path: string) => {
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      metadata.add(parent);
      if (parent === dirname(parent)) break;
    }
  };
  const allowRead = (path: string, directory = true) => {
    try {
      const canonical = realpathSync(path);
      readable.add(`(${directory ? "subpath" : "literal"} ${JSON.stringify(canonical)})`);
      ancestors(path);
      ancestors(canonical);
      if (path !== canonical) metadata.add(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  for (const path of ["/System", "/usr/lib", "/usr/bin", "/usr/sbin", "/usr/share", "/bin", "/sbin",
    "/Library/Developer/CommandLineTools",
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/opt/homebrew/lib", "/opt/homebrew/share", "/opt/homebrew/Cellar", "/opt/homebrew/opt",
    "/usr/local/bin", "/usr/local/sbin", "/usr/local/lib", "/usr/local/share", "/usr/local/Cellar", "/usr/local/opt"]) allowRead(path);
  for (const path of ["/private/etc/hosts", "/private/etc/resolv.conf", "/private/etc/localtime", "/private/etc/protocols", "/private/etc/services", "/private/etc/ssl/cert.pem"]) allowRead(path, false);
  // dyld opens the root directory; the shell and xcrun read these public selector links.
  for (const path of ["/", "/private/var/select/sh", "/private/var/select/developer_dir", "/private/var/db/xcode_select_link"]) {
    readable.add(`(literal ${JSON.stringify(path)})`);
    ancestors(path);
  }
  addApplicationReadPaths(allowRead);
  for (const root of sharedSkillRoots) allowRead(root.path);
  ancestors(layout.root);
  return [
    "(deny file-read* file-write*)",
    `(allow file-read* ${[...readable].join(" ")})`,
    `(allow file-read-metadata ${[...metadata].map(path => `(literal ${JSON.stringify(path)})`).join(" ")})`,
    `(allow file-read* file-write* (subpath ${JSON.stringify(layout.root)}))`,
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))',
  ];
}

const BUBBLEWRAP = "/usr/bin/bwrap";
const BUBBLEWRAP_ISOLATION = [
  "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
  "--die-with-parent", "--cap-drop", "ALL",
] as const;
let bubblewrapProbed = false;

function assertBubblewrapAvailable(): void {
  if (bubblewrapProbed) return;
  try {
    accessSync(BUBBLEWRAP, constants.X_OK);
  } catch {
    throw new Error("Linux account workers require executable /usr/bin/bwrap; refusing unsandboxed startup");
  }
  const libraries = ["/lib", "/lib64"].flatMap((path) => {
    try {
      realpathSync(path);
      return ["--ro-bind", path, path];
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  });
  const probe = spawnSync(BUBBLEWRAP, [
    ...BUBBLEWRAP_ISOLATION,
    "--ro-bind", "/usr", "/usr",
    ...libraries, "--proc", "/proc", "--dev", "/dev", "--", "/usr/bin/true",
  ], { stdio: "ignore", timeout: 5_000, killSignal: "SIGKILL" });
  if (probe.error !== undefined || probe.status !== 0) {
    throw new Error("Linux account workers require Bubblewrap user and PID namespaces; refusing unsandboxed startup");
  }
  bubblewrapProbed = true;
}

function bubblewrapCommand(layout: AccountTenantLayout, invocation: string[], sharedSkillRoots: readonly SkillRootEntry[]): string[] {
  assertBubblewrapAvailable();
  const bindings = new Map<string, string>();
  const skeletons = new Set<string>();
  const resolveReadable = (path: string): { source: string; directory: boolean } | null => {
    if (!isAbsolute(path) || resolve(path) !== path || /[\\\u0000-\u001f\u007f]/u.test(path)) {
      throw new Error("Account sandbox paths must be canonical absolute paths");
    }
    try {
      const source = realpathSync(path);
      const info = lstatSync(source);
      if (!info.isFile() && !info.isDirectory()) {
        throw new Error(`Account sandbox path has an unexpected file type: ${path}`);
      }
      return { source, directory: info.isDirectory() };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };
  const bindSystemPath = (path: string) => {
    const resolved = resolveReadable(path);
    if (resolved !== null) bindings.set(path, resolved.source);
  };
  const allowApplicationRead = (path: string, directory = true) => {
    const resolved = resolveReadable(path);
    if (resolved === null) return;
    if (resolved.directory && !directory) skeletons.add(resolved.source);
    else bindings.set(resolved.source, resolved.source);
    if (path === process.execPath) bindings.set(path, resolved.source);
  };
  for (const path of [
    "/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl", "/etc/pki",
    "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/host.conf", "/etc/gai.conf", "/etc/passwd", "/etc/group",
    "/etc/protocols", "/etc/services", "/etc/localtime", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
    "/sys/devices/system/cpu", "/sys/devices/system/node",
  ]) bindSystemPath(path);
  for (const name of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
    const path = process.env[name];
    if (path !== undefined && path !== "") bindSystemPath(path);
  }
  addApplicationReadPaths(allowApplicationRead);
  for (const root of sharedSkillRoots) allowApplicationRead(root.path);
  const directories = new Set<string>(skeletons);
  for (const path of [...bindings.keys(), layout.root, "/dev", "/proc"]) {
    for (let parent = dirname(path); parent !== "/"; parent = dirname(parent)) directories.add(parent);
  }
  const command = [BUBBLEWRAP, ...BUBBLEWRAP_ISOLATION];
  for (const path of [...directories].sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right))) {
    command.push("--dir", path);
  }
  for (const [destination, source] of [...bindings].sort(([left], [right]) => left.localeCompare(right))) {
    command.push("--ro-bind", source, destination);
  }
  command.push(
    "--dev", "/dev",
    "--proc", "/proc",
    "--bind", layout.root, layout.root,
    "--remount-ro", "/",
    "--chdir", layout.root,
    "--",
    ...invocation,
  );
  return command;
}

function validateWorkerLayout(layout: AccountTenantLayout, kind: AccountWorkerKind): void {
  if (kind !== "console" && kind !== "serve") throw new Error("Unknown account worker kind");
  validateAccountId(layout.accountId);
  if (layout.root !== join(layout.platformRoot, "users", layout.accountId) ||
      layout.home !== join(layout.root, "home") || layout.temporary !== join(layout.root, "tmp") ||
      layout.paths.root !== layout.root) {
    throw new Error("Account root does not match its canonical tenant layout");
  }
  validatePath(layout.home);
  validatePath(layout.temporary);
  if (realpathSync(layout.root) !== layout.root) throw new Error("Account root is not canonical");
}

export function accountSandboxEnabled(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = environment.VOXLOOM_ACCOUNT_SANDBOX?.trim().toLowerCase() ?? "";
  if (raw === "" || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  throw new Error("VOXLOOM_ACCOUNT_SANDBOX must be 1 or 0");
}

export function accountWorkerCommand(
  layout: AccountTenantLayout,
  kind: AccountWorkerKind,
  options?: { sandbox?: boolean; sharedSkillRoots?: readonly SkillRootEntry[] },
): string[] {
  validateWorkerLayout(layout, kind);
  const args = ["--data-dir", layout.root, "account-worker", "--kind", kind];
  const invocation = BUILD_INFO.binaryMode === "compiled"
    ? [process.execPath, ...args]
    : [process.execPath, resolve(import.meta.dir, "../main.ts"), ...args];
  if (!(options?.sandbox ?? accountSandboxEnabled())) return invocation;
  const sharedSkillRoots = options?.sharedSkillRoots ?? platformSharedSkillRoots(layout.platformRoot);
  if (process.platform === "linux") return bubblewrapCommand(layout, invocation, sharedSkillRoots);
  if (process.platform !== "darwin") throw new Error("Account workers are unsupported on this platform");
  const sandbox = "/usr/bin/sandbox-exec";
  try {
    accessSync(sandbox, constants.X_OK);
  } catch {
    throw new Error("Account workers require executable /usr/bin/sandbox-exec; refusing unsandboxed startup");
  }
  const profile = [
    "(version 1)",
    "(allow default)",
    ...accountFilePolicy(layout, sharedSkillRoots),
    "(deny process-info* signal (require-not (target same-sandbox)))",
  ].join("\n");
  return [sandbox, "-p", profile, ...invocation];
}
