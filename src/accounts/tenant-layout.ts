import { accessSync, chmodSync, constants, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

import { BUILD_INFO } from "../build-info.ts";
import { accountIntegrationEnvironment } from "../config/account-integrations.ts";
import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";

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
    chmodSync(directory, 0o700);
  }
  const platformRoot = realpathSync(platformPaths.root);
  if (realpathSync(root) !== join(platformRoot, "users", accountId)) {
    throw new Error("Account root escaped its canonical platform root");
  }
  try {
    writeFileSync(settings, `${JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    validatePath(settings, true);
  }
  return { accountId, platformRoot, root, home, temporary, paths: resolvePaths(root, {}) };
}

export function accountWorkerEnvironment(layout: AccountTenantLayout): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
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
  };
}

export function assertAccountResourcePath(paths: VoxLoomPaths, candidate: string): string {
  const canonical = realpathSync(candidate);
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") {
    const root = realpathSync(paths.root);
    if (canonical !== root && !canonical.startsWith(`${root}/`)) {
      throw new Error("Resource path must be inside the account tenant root");
    }
  }
  return canonical;
}

function accountFilePolicy(layout: AccountTenantLayout): string[] {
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
  allowRead(process.execPath, false);
  if (BUILD_INFO.binaryMode !== "compiled") {
    const application = resolve(import.meta.dir, "../..");
    const packageCode = (root: string) => {
      // Bun enumerates package directories, but their unlisted files remain unreadable.
      allowRead(root, false);
      for (const part of ["src", "assets", "contracts", "skills", "node_modules"]) allowRead(join(root, part));
      for (const part of ["package.json", "tsconfig.json"]) allowRead(join(root, part), false);
    };
    packageCode(application);
    const core = join(application, "node_modules/@aerie/agent-core");
    packageCode(core);
    try {
      // Local file installs can symlink individual files rather than the package directory.
      const actualCore = resolve(realpathSync(join(core, "src/index.ts")), "../..");
      packageCode(actualCore);
      const fixtures = resolve(actualCore, "../migration_fixtures/data/intent_prospective");
      allowRead(fixtures, false);
      for (const file of ["effects_view.json", "readonly_view.json"]) allowRead(join(fixtures, file), false);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    allowRead(resolve(application, "../aerie/agent-packs/aerie.coding"));
  }
  ancestors(layout.root);
  return [
    "(deny file-read* file-write*)",
    `(allow file-read* ${[...readable].join(" ")})`,
    `(allow file-read-metadata ${[...metadata].map(path => `(literal ${JSON.stringify(path)})`).join(" ")})`,
    `(allow file-read* file-write* (subpath ${JSON.stringify(layout.root)}))`,
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))',
  ];
}

export function accountWorkerCommand(layout: AccountTenantLayout, kind: AccountWorkerKind): string[] {
  if (process.platform !== "darwin") {
    throw new Error("Account workers require macOS sandbox-exec; this platform is unsupported");
  }
  const sandbox = "/usr/bin/sandbox-exec";
  try {
    accessSync(sandbox, constants.X_OK);
  } catch {
    throw new Error("Account workers require executable /usr/bin/sandbox-exec; refusing unsandboxed startup");
  }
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
  // File access is default-deny; process/network capabilities remain, not a complete hostile-code container.
  const profile = [
    "(version 1)",
    "(allow default)",
    ...accountFilePolicy(layout),
    "(deny process-info* signal (require-not (target same-sandbox)))",
  ].join("\n");
  const args = ["--data-dir", layout.root, "account-worker", "--kind", kind];
  const invocation = BUILD_INFO.binaryMode === "compiled"
    ? [process.execPath, ...args]
    : [process.execPath, resolve(import.meta.dir, "../main.ts"), ...args];
  return [sandbox, "-p", profile, ...invocation];
}
