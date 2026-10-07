import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

export type PersonalIsolationPlatform = "darwin" | "linux";
/** Reserved host request: exact-address loopback is currently unsupported on both backends. */
export interface PersonalLoopbackEndpoint { host: "127.0.0.1"; port: number }
interface CommonInput {
  platform?: PersonalIsolationPlatform;
  executable: string;
  argv: readonly string[];
  temporaryRoot: string;
  codeReadPaths?: readonly string[];
  certificateFiles?: readonly string[];
}
/**
 * HOST ONLY: never deserialize this from model/worker parameters. The host pins
 * the executable, argv (including no secrets/endpoint overrides), and code inventory.
 * Paths must already exist, be canonical and link-free. Auth layout is
 * <private-host-root>/<account-id>/{a1|dws}/generation-<positive integer>.
 */
export type PersonalIsolationInput = CommonInput & (
  | { kind: "runtime"; authRoot?: never; modelProxyEndpoints?: readonly PersonalLoopbackEndpoint[]; authLoopbackListener?: never; codeAliases?: readonly (readonly string[])[] }
  | { kind: "credential-cli"; authRoot: string; modelProxyEndpoints?: never; authLoopbackListener?: PersonalLoopbackEndpoint }
);
export interface PreparedPersonalIsolation { command: string[]; environment: Record<string, string>; cwd: string }
export interface PersonalIsolationCapabilities {
  platform: string;
  backend: "seatbelt" | "bubblewrap" | null;
  backendAvailable: boolean;
  status: "requires-host-verification" | "unsupported";
  executablePolicy: "literal-executable" | "unavailable";
  networkPolicy: "deny-runtime-network-or-dns-https-ports" | "unrestricted-host-network" | "unavailable";
  liveVerified: false;
  activationReady: false;
  blockers: string[];
  requiredHostChecks: string[];
}

const MAC_LIBRARIES = ["/usr/lib", "/System/Library/Frameworks", "/System/Library/PrivateFrameworks", "/System/Library/dyld", "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld"];
const LINUX_LIBRARIES = ["/usr/lib", "/usr/lib64", "/lib", "/lib64"];
const INPUT_KEYS = new Set(["kind", "platform", "executable", "argv", "temporaryRoot", "authRoot", "codeReadPaths", "codeAliases", "certificateFiles", "modelProxyEndpoints", "authLoopbackListener"]);
const UNSAFE_PATH = /[\x00-\x1f\x7f-\x9f"\\();]/;
const PRIVATE_COMPONENT = /^(users|chat-sandboxes|control|personal-auth|machine-auth|auth|\.ssh|\.aws|\.config|\.gnupg|\.kube|Keychains|ncs)$/i;
function invalid(): never { throw new Error("Invalid personal isolation input or filesystem layout"); }
function unsupported(): never { throw new Error("Unsupported personal isolation policy"); }
function contains(root: string, path: string) { return path === root || path.startsWith(root + "/"); }
function overlaps(a: string, b: string) { return contains(a, b) || contains(b, a); }
function publicPath(path: string) {
  if (typeof path !== "string") invalid();
  // Root/category/home directories are not code inventories. /Users itself is
  // allowed only as an ancestor of a narrower reviewed code path, never a grant.
  if (path.split("/").filter(Boolean).length < 3) invalid();
  if (path.split("/").slice(2).some((part) => PRIVATE_COMPONENT.test(part))) invalid();
  if (["/proc", "/dev", "/run", "/private/var", "/var/run"].some((root) => contains(root, path))) invalid();
}
function canonical(path: string, kind: "file" | "directory" | "either", privateMode = false) {
  if (typeof path !== "string" || path.length > 4096 || UNSAFE_PATH.test(path) || !isAbsolute(path) || normalize(path) !== path || path === "/") invalid();
  try {
    if (realpathSync(path) !== path) invalid();
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) invalid();
    if ((kind === "file" && !stat.isFile()) || (kind === "directory" && !stat.isDirectory())) invalid();
    if (stat.isFile() && stat.nlink !== 1) invalid();
    if ((stat.mode & 0o022) !== 0 || (stat.mode & 0o6000) !== 0) invalid();
    if (stat.uid !== 0 && stat.uid !== process.getuid?.()) invalid();
    if (privateMode && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) invalid();
    return stat;
  } catch { invalid(); }
}
function checkedTree(path: string, privateMode: boolean) {
  let remaining = 20_000;
  function visit(current: string, depth: number) {
    if (--remaining < 0 || depth > 64) unsupported();
    const stat = canonical(current, "either", privateMode);
    if (stat.isDirectory()) for (const name of readdirSync(current)) visit(join(current, name), depth + 1);
  }
  visit(path, 0);
}
function paths(value: readonly string[] | undefined) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || value.some((path) => typeof path !== "string")) invalid();
  return [...new Set(value)];
}
function endpoint(value: PersonalLoopbackEndpoint) {
  if (!value || Object.keys(value).some((key) => key !== "host" && key !== "port")) invalid();
  if (value.host !== "127.0.0.1") unsupported();
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) invalid();
  return `127.0.0.1:${value.port}`;
}

/**
 * Reports construction capabilities, NOT service readiness and NOT a live probe.
 * A same-UID unsandboxed model process can still steal the parent's files/memory.
 * Activation must independently establish the reverse sandbox topology, trusted
 * immutable path inventory (including ACLs/rename races), and descriptor hygiene.
 * Linux preparation is rejected for BOTH kinds: bwrap alone is neither an exec
 * allowlist nor a network/abstract-socket firewall. Diagnostics never authorize
 * a runnable plan without the missing OS exec/syscall and egress enforcement.
 */
export function getPersonalIsolationCapabilities(platform: string = process.platform): PersonalIsolationCapabilities {
  const backend = platform === "darwin" ? "seatbelt" : platform === "linux" ? "bubblewrap" : null;
  let backendAvailable = false;
  if (backend && platform === process.platform) {
    try { accessSync(platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap", constants.X_OK); backendAvailable = true; } catch { /* Unsupported, no fallback. */ }
  }
  const blockers: string[] = [];
  if (!backendAvailable) blockers.push("Sandbox backend unavailable on this host");
  if (platform === "darwin") blockers.push(
    "Exact-address loopback proxy/listener rules unavailable; requests fail closed, never widen to localhost",
    "Pinned CLIs requiring child processes are unsupported; never restore a process-fork grant",
  );
  if (platform === "linux") blockers.push("Separate OS exec/syscall enforcement unavailable, including abstract AF_UNIX host-network IPC", "Per-compartment network enforcement unavailable; bwrap alone preserves host networking");
  if (!backend) blockers.push("Unsupported platform");
  return {
    platform, backend, backendAvailable,
    status: platform === "darwin" && backendAvailable ? "requires-host-verification" : "unsupported",
    executablePolicy: platform === "darwin" ? "literal-executable" : "unavailable",
    networkPolicy: platform === "darwin" ? "deny-runtime-network-or-dns-https-ports" : platform === "linux" ? "unrestricted-host-network" : "unavailable",
    liveVerified: false, activationReady: false, blockers,
    requiredHostChecks: [
      "Verify reverse sandbox topology for ALL model-controlled execution, not only this child",
      "Pin trusted code and auth paths against same-UID substitution, hardlinks, ACL access and rename races",
      "Spawn with replacement environment, no inherited IPC/secret fds, bounded lifetime and parent-owned process-group cleanup",
      "Verify detached initial PID == PGID == SID and a parent-death watchdog; group exit/pipe EOF alone is not descendant proof",
      "Run fork-denial kernel canaries for both profiles (fork, vfork, posix_spawn, posix_spawnp); synthetic tests are not provider readiness",
      "Run platform canaries and provider conformance before activation; ports are NOT vendor hostname allowlists",
    ],
  };
}

/**
 * Builds a macOS plan and a new private invocation under temporaryRoot; does not
 * launch it or enable personal tools. Linux rejects before any filesystem work.
 * Host starts the initial executable as a detached session/group leader and owns
 * lifetime/removal. Both profiles deny child creation; fork-denial is exercised
 * by synthetic kernel canaries, not certified by this builder. A Runtime must use
 * parent IPC; a CLI requiring children stays unsupported. Parent-death supervision
 * and reverse containment remain separate activation prerequisites.
 * Validation never repairs modes or reads secrets.
 *
 * No arbitrary environment hook: process-host may later layer ONLY reviewed,
 * nonsecret, fixed provider auth-path variables pointing inside this authRoot.
 * Never merge process.env, token variables, loader flags, sockets, or model input.
 */
export function preparePersonalIsolation(input: PersonalIsolationInput): PreparedPersonalIsolation {
  if (!input || typeof input !== "object" || Object.keys(input).some((key) => !INPUT_KEYS.has(key))) invalid();
  if (input.kind !== "runtime" && input.kind !== "credential-cli") invalid();
  const platform = input.platform ?? process.platform;
  // Capability diagnostics are not an execution gate. Reject Linux for both
  // compartments before inspecting paths or creating any invocation directory.
  if (platform !== "darwin") unsupported();
  if (!Array.isArray(input.argv) || input.argv.length > 256 || input.argv.some((arg) => typeof arg !== "string" || /[\x00-\x1f\x7f]/.test(arg)) || input.argv.join("").length > 65_536) invalid();
  if (input.kind === "runtime" && ("authRoot" in input || "authLoopbackListener" in input)) invalid();
  if (input.kind === "credential-cli" && (typeof input.authRoot !== "string" || "modelProxyEndpoints" in input || "codeAliases" in input)) invalid();
  if (input.modelProxyEndpoints !== undefined && (!Array.isArray(input.modelProxyEndpoints) || input.modelProxyEndpoints.length > 16)) invalid();
  const proxies = (input.modelProxyEndpoints ?? []).map(endpoint);
  const listener = input.authLoopbackListener === undefined ? undefined : endpoint(input.authLoopbackListener);
  // Seatbelt accepts only '*' or 'localhost', not literal addresses. Do not
  // widen an exact IPv4 endpoint to all loopback addresses/families. Bubblewrap
  // has no network filter at all. An enforcing proxy/helper is future work.
  if (proxies.length || listener) unsupported();

  const executable = input.executable;
  publicPath(executable);
  const executableStat = canonical(executable, "file");
  if (!(executableStat.mode & 0o111) || /^ncs(?:[.-]|$)/i.test(basename(executable))) invalid();
  // This root is only an allocation parent, never a recursive sandbox grant.
  // Existing sibling caches/links do not belong to the new invocation's authority.
  canonical(input.temporaryRoot, "directory", true);
  const code = paths(input.codeReadPaths);
  const certificates = paths(input.certificateFiles);
  for (const path of code) { publicPath(path); checkedTree(path, false); }
  for (const path of certificates) { publicPath(path); canonical(path, "file"); }
  const readonly = [executable, ...code, ...certificates];
  if (readonly.some((path) => overlaps(path, input.temporaryRoot))) invalid();
  const aliasPairs = input.kind === "runtime" ? (input.codeAliases === undefined ? [] : input.codeAliases) : [];
  if (!Array.isArray(aliasPairs) || aliasPairs.length > 64) invalid();
  const aliases: string[] = [];
  for (const pair of aliasPairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some((part) => typeof part !== "string")) invalid();
    const [alias, target] = pair as [string, string];
    if (aliases.includes(alias) || UNSAFE_PATH.test(alias) || !isAbsolute(alias) || normalize(alias) !== alias) invalid();
    if (!code.includes(target) || !lstatSync(target).isFile()) invalid();
    try { if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== target) invalid(); } catch { invalid(); }
    publicPath(alias);
    if (overlaps(alias, input.temporaryRoot)) invalid();
    canonical(dirname(alias), "directory");
    aliases.push(alias);
  }
  const loaderDirs: string[] = [];
  if (input.kind === "runtime") {
    for (const path of code) if (lstatSync(path).isFile()) loaderDirs.push(dirname(path));
    for (const alias of aliases) loaderDirs.push(dirname(alias));
  }
  const loaders = [...new Set(loaderDirs)];
  for (const dir of loaders) { canonical(dir, "directory"); if (overlaps(dir, input.temporaryRoot)) invalid(); }
  const auth = input.kind === "credential-cli" ? input.authRoot : undefined;
  if (auth !== undefined) {
    if (!/\/[A-Za-z0-9_-]{1,128}\/(a1|dws)\/generation-[1-9][0-9]{0,14}$/.test(auth)) invalid();
    canonical(auth, "directory", true);
    checkedTree(auth, true);
    if (overlaps(auth, input.temporaryRoot) || readonly.some((path) => overlaps(path, auth))) invalid();
  }
  // Writable roots must never overlay implicitly allowed OS/library resources.
  for (const root of [input.temporaryRoot, ...(auth ? [auth] : [])]) {
    if ([...MAC_LIBRARIES, ...LINUX_LIBRARIES, "/dev", "/proc", "/run", "/System", "/usr", "/etc", "/private/etc"].some((system) => overlaps(system, root))) invalid();
  }

  const invocation = mkdtempSync(join(input.temporaryRoot, "invocation-"));
  try {
    const home = join(invocation, "home");
    const environment: Record<string, string> = {
      PATH: "/usr/bin:/bin", HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
      XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
      XDG_RUNTIME_DIR: join(home, ".run"), TMPDIR: join(invocation, "tmp"), LANG: "en_US.UTF-8",
    };
    const cwd = join(invocation, "work");
    for (const path of [home, ...Object.entries(environment).filter(([key]) => key.startsWith("XDG_")).map(([, path]) => path), environment.TMPDIR!, cwd]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const command = ["/usr/bin/sandbox-exec", "-p", macProfile(executable, code, certificates, invocation, auth, loaders, aliases), "--", executable, ...input.argv];
    try { if (process.env.VOX_DUMP_PROFILE) { const { writeFileSync } = require("node:fs"); writeFileSync(process.env.VOX_DUMP_PROFILE, command[2]); } } catch {}
    return { command, environment, cwd };
  } catch (error) {
    rmSync(invocation, { recursive: true, force: true });
    throw error;
  }
}

function macProfile(executable: string, code: string[], certificates: string[], invocation: string, auth: string | undefined, loaders: string[], aliases: string[]) {
  // All interpolated paths passed canonical validation; quotes/control characters
  // are rejected, not escaped. Never import a broad system/legacy allow profile.
  const literal = (path: string) => `(literal "${path}")`;
  const subpath = (path: string) => `(subpath "${path}")`;
  const filter = (path: string) => lstatSync(path).isDirectory() ? subpath(path) : literal(path);
  const writable = [invocation, ...(auth ? [auth] : [])];
  // dyld/libignition opens the root directory for openat; literal, not subpath.
  const resources = ["/", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/private/etc/localtime", "/System/Library/CoreServices/SystemVersion.plist"];
  const metadata = new Set<string>(["/System/Cryptexes/OS", "/System/Cryptexes/Rosetta", "/dev", "/dev/fd", ...aliases, ...loaders]);
  for (const path of [executable, ...code, ...certificates, ...writable, ...MAC_LIBRARIES, ...resources, ...aliases, ...loaders]) {
    for (let parent = dirname(path); ; parent = dirname(parent)) { metadata.add(parent); if (parent === "/") break; }
  }
  const rules = [
    "(version 1)", "(deny default)",
    '(allow file-read-data (subpath "/dev/fd"))',
    '(allow file-read-metadata (subpath "/dev/fd"))',
    `(allow process-exec ${literal(executable)})`,
    "(deny process-info* signal (target others))",
    "(allow process-info* (target self))", "(allow signal (target self))",
    `(allow file-read-metadata ${[...metadata].map(literal).join(" ")})`,
    `(allow file-read* file-map-executable ${[literal(executable), ...MAC_LIBRARIES.map(subpath)].join(" ")})`,
    '(allow file-read* (subpath "/usr/share/icu"))',
    ...(code.length ? [`(allow file-read* file-map-executable ${code.map(filter).join(" ")})`] : []),
    ...(loaders.length ? [`(allow file-read-data ${loaders.map(literal).join(" ")})`] : []),
    ...(certificates.length ? [`(allow file-read* ${certificates.map(literal).join(" ")})`] : []),
    `(allow file-read* file-write* ${writable.map(subpath).join(" ")})`,
    `(allow file-read* ${resources.map(literal).join(" ")})`,
    '(allow file-write-data (literal "/dev/null"))',
    `(allow sysctl-read ${["hw.ncpu", "hw.activecpu", "hw.logicalcpu", "hw.physicalcpu", "hw.pagesize", "hw.pagesize_compat", "hw.memsize", "kern.osrelease", "kern.ostype", "kern.osversion", "kern.osproductversion", "kern.version", "kern.maxfilesperproc"].map((name) => `(sysctl-name "${name}")`).join(" ")})`,
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.trustd"))',
  ];
  // No process-fork grant: only the host creates the initial fixed executable.
  // A child could setsid/setpgid and outlive group cleanup, even after closing
  // pipes. Runtime uses parent IPC; a pinned CLI needing children is unsupported.
  // No mach task ports, securityd/Keychain, NCS, or outside process-info/signals.
  if (auth) rules.push(
    '(allow network-outbound (remote tcp "*:443") (remote tcp "*:53") (remote udp "*:53"))',
    '(allow mach-lookup (global-name "com.apple.mDNSResponder"))',
  );
  return rules.join("\n");
}
