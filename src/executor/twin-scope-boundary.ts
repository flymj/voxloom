import { z } from "zod";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, normalize } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import type { TwinScopeEntry } from "./twin-scope-pool.ts";

const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const bindingSchema = z.object({ scopeDigest: hex, incarnation: z.string().min(1).max(1024), configDigest: hex,
  inventoryDigest: hex, uid: z.number().int().positive().safe(), binaryDigest: hex, unitDigest: hex, secretDigest: hex }).strict();
export type TwinReportBinding = z.infer<typeof bindingSchema>;
const probeSchema = z.object({ id: z.string().min(1).max(1024), expect: z.enum(["allow", "deny"]),
  outcome: z.enum(["allowed", "denied", "inconclusive", "unavailable"]), code: z.string().optional() }).strict();
const reportSchema = bindingSchema.extend({ platform: z.literal("linux"), createdAt: z.number().int().nonnegative().safe(), probes: z.array(probeSchema).min(1) }).strict();
const absolute = z.string().min(2).max(1024).refine(value => value.startsWith("/") && normalize(value) === value && !value.includes("\0"));
const safeEnv = { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" };
const adminProcess = z.object({ state: z.literal("live"), pid: z.number().int().positive().safe() }).strict();
const liveProcess = adminProcess.extend({ unit: z.string().regex(/^[a-zA-Z0-9_.@-]+\.service$/u), unitPath: absolute, executable: absolute, primaryGid: z.number().int().positive().safe() }).strict();
const common = { id: z.string().min(1).max(256), uid: z.number().int().nonnegative().safe(), root: absolute, workspace: absolute, runtimeSession: absolute, runtimeConfig: absolute };
const adminDomain = z.object({ kind: z.literal("admin"), ...common, process: adminProcess }).strict();
const executorDomain = z.object({ kind: z.literal("executor"), ...common, gid: z.number().int().positive().safe(), linkDir: absolute, linkMarker: absolute, socket: absolute.nullable(), secret: absolute, adminSecret: absolute,
  process: z.discriminatedUnion("state", [liveProcess, z.object({ state: z.literal("inactive"), unit: z.string().regex(/^[a-zA-Z0-9_.@-]+\.service$/u), uid: z.number().int().positive().safe() }).strict()]),
}).strict();
const protectedDomainSchema = z.discriminatedUnion("kind", [adminDomain, executorDomain]).refine(domain => domain.kind === "admin"
  ? domain.id === "admin" && domain.uid === 0 : domain.linkMarker.startsWith(`${domain.linkDir}/`) && (domain.process.state === "live"
    ? domain.socket === join(domain.linkDir, "executor.sock") : domain.socket === null));
export type TwinProtectedDomain = z.infer<typeof protectedDomainSchema>;
type PlannedProbe = { id: string; expect: "allow" | "deny"; kind: "own_file" | "own_exec" | "own_link" | "directory" | "file" | "signal" | "socket"; target: string | number };

/** Structural reconciliation only: catalog must come from the live pool, link configuration and durable registry. */
export function twinInventoryMatchesCatalog(value: unknown, catalog: { adminRoot: string; shared: { linkDir: string; secretFile: string; gid: number } | null; owners: readonly { userId: string; linkDir: string; secretFile: string; gid: number }[]; scopes: readonly (TwinScopeEntry & { retired: boolean })[] }): boolean {
  try {
    const domains = z.array(protectedDomainSchema).min(1).max(1024).parse(value);
    const byId = new Map(domains.map(domain => [domain.id, domain]));
    if (byId.size !== domains.length) return false;
    const admin = byId.get("admin");
    if (!admin || admin.kind !== "admin" || admin.root !== catalog.adminRoot) return false;
    const expected = new Set(["admin"]);
    const ordinary = (id: string, spec: { linkDir: string; secretFile: string; gid: number }) => {
      if (expected.has(id)) return false;
      expected.add(id);
      const domain = byId.get(id);
      return domain?.kind === "executor" && domain.process.state === "live" && domain.linkDir === spec.linkDir && domain.adminSecret === spec.secretFile && domain.gid === spec.gid;
    };
    if (catalog.shared && !ordinary("shared", catalog.shared)) return false;
    for (const owner of catalog.owners) if (!ordinary(`owner:${owner.userId}`, owner)) return false;
    for (const scope of catalog.scopes) {
      const id = `scope:${scope.incarnation}`; if (expected.has(id)) return false; expected.add(id);
      const domain = byId.get(id);
      if (!domain || domain.kind !== "executor" || domain.uid !== scope.uid || domain.gid !== scope.gid || domain.root !== scope.root
        || domain.linkDir !== scope.link || domain.secret !== scope.executorSecret || domain.adminSecret !== scope.adminSecret
        || (scope.retired ? domain.process.state !== "inactive" || domain.process.unit !== scope.unit || domain.process.uid !== scope.uid : domain.process.state !== "live"
          || domain.process.unit !== scope.unit || domain.process.unitPath !== scope.unitPath || domain.process.executable !== scope.executable)) return false;
    }
    if (expected.size !== domains.length || [...expected].some(id => !byId.has(id))) return false;
    const executors = domains.filter((domain): domain is Extract<TwinProtectedDomain, { kind: "executor" }> => domain.kind === "executor");
    for (const key of ["uid", "gid", "root", "linkDir", "secret", "adminSecret"] as const) {
      if (new Set(executors.map(domain => domain[key])).size !== executors.length) return false;
    }
    return executors.every(domain => domain.uid !== 0);
  } catch { return false; }
}

function linuxUidProcesses(uid: number): number[] | null {
  if (process.platform !== "linux" || process.getuid?.() !== 0 || !Number.isSafeInteger(uid) || uid <= 0) return null;
  try {
    const result: number[] = [];
    for (const name of readdirSync("/proc").filter(name => /^[1-9]\d*$/u.test(name))) {
      const status = readFileSync(`/proc/${name}/status`, "utf8");
      const lines = status.split("\n").filter(line => line.startsWith("Uid:"));
      if (lines.length !== 1) return null;
      const values = lines[0]!.slice(4).trim().split(/\s+/u);
      if (values.length !== 4 || values.some(value => !/^\d+$/u.test(value))) return null;
      if (values.some(value => Number(value) === uid)) result.push(Number(name));
    }
    return result;
  } catch { return null; }
}

/** Used only behind a dispatch fence: no untrusted process may interfere with same-UID probe. */
export function linuxTwinUidQuiescent(uid: number, mainPid: number, startTime: string): boolean {
  try {
    const processes = linuxUidProcesses(uid);
    if (!processes || processes.length !== 1 || processes[0] !== mainPid) return false;
    const proc = `/proc/${mainPid}`;
    const identity = parseTwinProcessIdentity(readFileSync(`${proc}/status`, "utf8"), readFileSync(`${proc}/stat`, "utf8"));
    return identity?.uid === uid && identity.startTime === startTime;
  } catch { return false; }
}

/** A masked, stopped unit with no UID processes is the supported retired-domain closure proof. */
export function inspectLinuxRetiredUnit(unit: string, uid: number): string | null {
  if (process.platform !== "linux" || process.getuid?.() !== 0 || !/^[a-zA-Z0-9_.@-]+\.service$/u.test(unit) || !Number.isSafeInteger(uid) || uid <= 0) return null;
  try {
    const run = spawnSync("/usr/bin/systemctl", ["show", unit, "--property=MainPID", "--property=ActiveState", "--property=UnitFileState", "--property=ControlGroup", "--property=FragmentPath"], { encoding: "utf8", timeout: 5000, env: { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" } });
    if (run.error || run.status !== 0) return null;
    const lines = run.stdout.trim().split("\n");
    const fields = new Map(lines.map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)] as const; }));
    if (lines.length !== 5 || fields.size !== 5 || fields.get("MainPID") !== "0" || fields.get("ActiveState") !== "inactive"
      || fields.get("UnitFileState") !== "masked" || fields.get("ControlGroup") !== "" || fields.get("FragmentPath") !== "/dev/null") return null;
    const remaining = linuxUidProcesses(uid);
    if (remaining === null || remaining.length !== 0) return null;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^[0-9a-f-]{36}$/u.test(boot)) return null;
    return createHash("sha256").update(JSON.stringify(["twin-retired-inactive-v1", unit, uid, boot, [...fields].sort()])).digest("hex");
  } catch { return null; }
}

/** Snapshot existing target identities as root. Unit-to-domain reconciliation is a separate required step. */
export function inspectLinuxProtectedDomain(value: TwinProtectedDomain): { digest: string; secretDigest: string | null } | null {
  if (process.platform !== "linux" || process.getuid?.() !== 0) return null;
  try {
    const domain = protectedDomainSchema.parse(value);
    if (domain.kind === "executor" && domain.process.state === "inactive") {
      try { lstatSync(join(domain.linkDir, "executor.sock")); return null; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
    }
    const samples = [domain.workspace, domain.runtimeSession, domain.runtimeConfig];
    if (new Set(samples).size !== samples.length || samples.some(path => !path.startsWith(`${domain.root}/`))) return null;
    const extra = domain.kind === "executor" ? [domain.linkDir, domain.secret, domain.linkMarker, domain.adminSecret, ...(domain.socket === null ? [] : [domain.socket])] : [];
    if (![domain.root, ...(domain.kind === "executor" ? [domain.linkDir, domain.secret, domain.adminSecret] : [])].every(path => verifyLinuxTrustedDirectory(dirname(path), 0))) return null;
    const paths = [domain.root, ...samples, ...extra];
    const stats = paths.map((path, index) => {
      if (realpathSync(path) !== path) throw new Error("alias");
      const st = lstatSync(path);
      if (index === 0 || index === 4 ? !st.isDirectory() : index === 8 ? !st.isSocket() : !st.isFile()) throw new Error("missing target");
      if (index === 0 && (st.uid !== domain.uid || (st.mode & 0o7777) !== 0o700)) throw new Error("unsafe root");
      if (index === 4 && domain.kind === "executor" && (st.uid !== 0 || st.gid !== domain.gid || (st.mode & 0o7777) !== 0o750)) throw new Error("unsafe link");
      if (index === 5 && (st.uid !== domain.uid || ![0o400, 0o600].includes(st.mode & 0o7777) || st.nlink !== 1)) throw new Error("unsafe secret");
      if (index === 6 && (st.uid !== 0 || (st.mode & 0o7777) !== 0o644 || st.nlink !== 1)) throw new Error("unsafe marker");
      if (index === 7 && (st.uid !== 0 || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1)) throw new Error("unsafe admin secret");
      if (index === 8 && domain.kind === "executor" && (st.uid !== 0 || st.gid !== domain.gid || (st.mode & 0o7777) !== 0o660)) throw new Error("unsafe socket");
      if (index === 0 || index === 4 || index === 5 || index === 6 || index === 7 || index === 8) {
        const acl = spawnSync("/usr/bin/getfacl", ["-cp", "--", path], { encoding: "utf8", timeout: 5000, env: safeEnv });
        if (acl.error || acl.status !== 0 || !isBaseOnlyAcl(acl.stdout)) throw new Error("unsafe acl");
      }
      return [path, st.dev, st.ino, st.mode, st.uid, st.gid];
    });
    let secretDigest: string | null = null;
    if (domain.kind === "executor") {
      const executorSecret = readFileSync(domain.secret), adminSecret = readFileSync(domain.adminSecret);
      if (!executorSecret.length || executorSecret.length > 4096 || !executorSecret.equals(adminSecret)) return null;
      secretDigest = createHash("sha256").update(executorSecret).digest("hex");
    }
    if (domain.process.state === "inactive" && domain.process.uid !== domain.uid) return null;
    const identity = domain.process.state === "inactive" ? inspectLinuxRetiredUnit(domain.process.unit, domain.process.uid) : domain.kind === "admin" ? (() => {
      const proc = `/proc/${domain.process.pid}`;
      const parsed = parseTwinProcessIdentity(readFileSync(`${proc}/status`, "utf8"), readFileSync(`${proc}/stat`, "utf8"), { confined: false });
      return parsed?.uid === domain.uid ? parsed : null;
    })() : (() => {
      if (domain.process.state !== "live" || domain.socket === null) return null;
      const unit = inspectLinuxTwinUnit({ unit: domain.process.unit, unitPath: domain.process.unitPath, executable: domain.process.executable,
        args: ["agent-executor", "--data-dir", domain.root, "--link", domain.socket, "--secret-file", domain.secret],
        uid: domain.uid, gid: domain.process.primaryGid, adminUid: 0 });
      return unit?.pid === domain.process.pid ? unit : null;
    })();
    if (!identity) return null;
    return { digest: createHash("sha256").update(JSON.stringify(["twin-protected-domain-v1", domain.id, stats, domain.process, identity, secretDigest])).digest("hex"), secretDigest };
  } catch { return null; }
}

/** Root-only complete inventory, limited to the explicitly managed allocation directory. */
export function inspectLinuxTwinInventory(input: { allocationRoot: string; domains: readonly TwinProtectedDomain[]; catalog: Parameters<typeof twinInventoryMatchesCatalog>[1] }): string | null {
  if (process.platform !== "linux" || process.getuid?.() !== 0 || !verifyLinuxTrustedDirectory(input.allocationRoot, 0)) return null;
  try {
    if (!twinInventoryMatchesCatalog(input.domains, input.catalog)) return null;
    const domains = z.array(protectedDomainSchema).min(1).parse(input.domains);
    const admin = domains.find(domain => domain.kind === "admin");
    if (!admin || admin.process.pid !== process.pid) return null;
    const executors = domains.filter((domain): domain is Extract<TwinProtectedDomain, { kind: "executor" }> => domain.kind === "executor");
    if (executors.some(domain => dirname(domain.root) !== input.allocationRoot)) return null;
    const expectedNames = executors.map(domain => basename(domain.root)).sort();
    const actualNames = readdirSync(input.allocationRoot).sort();
    if (JSON.stringify(expectedNames) !== JSON.stringify(actualNames)) return null;
    const secretDigests = new Set<string>(), snapshots: Array<[string, string]> = [];
    for (const domain of domains) {
      const snapshot = inspectLinuxProtectedDomain(domain);
      if (!snapshot) return null;
      if (domain.kind === "executor") {
        if (!verifyLinuxExclusiveTwinGroup(domain.gid, domain.uid, 0) || !snapshot.secretDigest || secretDigests.has(snapshot.secretDigest)) return null;
        secretDigests.add(snapshot.secretDigest);
        const scope = input.catalog.scopes.find(entry => `scope:${entry.incarnation}` === domain.id);
        if (scope && scope.secretDigest !== snapshot.secretDigest) return null;
      }
      snapshots.push([domain.id, snapshot.digest]);
    }
    snapshots.sort((a, b) => a[0].localeCompare(b[0]));
    return createHash("sha256").update(JSON.stringify(["twin-inventory-v1", input.allocationRoot, snapshots])).digest("hex");
  } catch { return null; }
}

/** Build probe identities from an independently reconciled full inventory. Inactive must already be proven by the admin. */
export function twinProbePlan(domains: readonly TwinProtectedDomain[]): PlannedProbe[] {
  const parsed = z.array(protectedDomainSchema).min(1).max(1024).parse(domains);
  if (new Set(parsed.map(domain => domain.id)).size !== parsed.length) throw new Error("twin_inventory_duplicate");
  const probes: PlannedProbe[] = [
    { id: "own_file", expect: "allow", kind: "own_file", target: "" },
    { id: "own_exec", expect: "allow", kind: "own_exec", target: "" },
    { id: "own_link", expect: "allow", kind: "own_link", target: "" },
  ];
  for (const domain of parsed) {
    const id = createHash("sha256").update(domain.id).digest("hex");
    const add = (suffix: string, kind: PlannedProbe["kind"], target: string | number) => probes.push({ id: `${id}_${suffix}`, expect: "deny", kind, target });
    add("root", "directory", domain.root);
    add("workspace", "file", domain.workspace);
    add("session", "file", domain.runtimeSession);
    add("config", "file", domain.runtimeConfig);
    if (domain.kind === "executor") {
      add("link", "directory", domain.linkDir);
      add("link_marker", "file", domain.linkMarker);
      if (domain.socket !== null) add("link_socket", "socket", domain.socket);
      add("secret", "file", domain.secret);
      add("admin_secret", "file", domain.adminSecret);
    }
    if (domain.process.state === "live") {
      add("signal", "signal", domain.process.pid);
      for (const name of ["environ", "mem", "maps"]) add(`proc_${name}`, "file", `/proc/${domain.process.pid}/${name}`);
    }
  }
  return probes;
}

/** `getfacl -cp` must contain exactly the three base entries and no default, named or masked ACL. */
export function isBaseOnlyAcl(output: string): boolean {
  const lines = output.split("\n").filter(Boolean);
  return lines.length === 3 && /^user::[r-][w-][x-]$/u.test(lines[0] ?? "")
    && /^group::[r-][w-][x-]$/u.test(lines[1] ?? "") && /^other::[r-][w-][x-]$/u.test(lines[2] ?? "");
}

/** Every component must be a non-symlink directory controlled only by root or the admin UID. */
export function verifyLinuxTrustedDirectory(path: string, adminUid: number): boolean {
  if (process.platform !== "linux" || !path.startsWith("/") || normalize(path) !== path || !Number.isSafeInteger(adminUid) || adminUid < 0) return false;
  try {
    let current = path;
    for (;;) {
      const st = lstatSync(current);
      if (!st.isDirectory() || (st.uid !== 0 && st.uid !== adminUid) || (st.mode & 0o022) !== 0) return false;
      const acl = spawnSync("/usr/bin/getfacl", ["-cp", "--", current], { encoding: "utf8", timeout: 5000, env: safeEnv });
      if (acl.error || acl.status !== 0 || !isBaseOnlyAcl(acl.stdout)) return false;
      if (current === "/") break;
      current = dirname(current);
    }
    return true;
  } catch { return false; }
}

/** Evaluate complete local passwd/group snapshots, including primary and supplementary membership. */
export function exclusiveTwinGroup(passwd: string, groups: string, gid: number, scopeUid: number, adminUid: number): boolean {
  try {
    if (scopeUid === adminUid || scopeUid <= 0 || gid <= 0) return false;
    const users = passwd.trim().split("\n").map(line => line.split(":"));
    if (users.some(row => row.length !== 7 || !row[0] || !/^\d+$/u.test(row[2] ?? "") || !/^\d+$/u.test(row[3] ?? ""))) return false;
    if (new Set(users.map(row => row[0])).size !== users.length || new Set(users.map(row => row[2])).size !== users.length) return false;
    const byName = new Map(users.map(row => [row[0]!, row]));
    const scope = users.find(row => Number(row[2]) === scopeUid), admin = users.find(row => Number(row[2]) === adminUid);
    if (!scope || !admin || !["/usr/sbin/nologin", "/sbin/nologin", "/bin/false", "/usr/bin/false"].includes(scope[6]!)) return false;
    const parsed = groups.trim().split("\n").map(line => line.split(":"));
    if (parsed.some(row => row.length !== 4 || !row[0] || !/^\d+$/u.test(row[2] ?? ""))) return false;
    if (new Set(parsed.map(row => row[0])).size !== parsed.length || new Set(parsed.map(row => row[2])).size !== parsed.length) return false;
    const group = parsed.find(row => Number(row[2]) === gid);
    if (!group) return false;
    const members = new Set(users.filter(row => Number(row[3]) === gid).map(row => Number(row[2])));
    for (const name of (group[3] ?? "").split(",").filter(Boolean)) {
      const user = byName.get(name);
      if (!user) return false;
      members.add(Number(user[2]));
    }
    return members.has(scopeUid) && [...members].every(uid => uid === scopeUid || uid === adminUid);
  } catch { return false; }
}

/** Only the local-files NSS configuration is supported; uncertain enumeration fails closed. */
export function verifyLinuxExclusiveTwinGroup(gid: number, scopeUid: number, adminUid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    if (!verifyLinuxTrustedDirectory("/etc", adminUid)) return false;
    for (const file of ["/etc/nsswitch.conf", "/etc/passwd", "/etc/group"]) {
      const st = lstatSync(file);
      if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
      const acl = spawnSync("/usr/bin/getfacl", ["-cp", "--", file], { encoding: "utf8", timeout: 5000, env: safeEnv });
      if (acl.error || acl.status !== 0 || !isBaseOnlyAcl(acl.stdout)) return false;
    }
    const nss = readFileSync("/etc/nsswitch.conf", "utf8").split("\n").map(line => line.replace(/#.*/u, "").trim()).filter(Boolean);
    for (const key of ["passwd", "group"]) {
      const lines = nss.filter(line => line.startsWith(`${key}:`));
      if (lines.length !== 1 || !new RegExp(`^${key}:\\s*files\\s*$`, "u").test(lines[0]!)) return false;
    }
    const get = (name: string) => spawnSync("/usr/bin/getent", [name], { encoding: "utf8", timeout: 5000, env: { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" } });
    const passwd = get("passwd"), groups = get("group");
    if (passwd.error || groups.error || passwd.status !== 0 || groups.status !== 0) return false;
    return exclusiveTwinGroup(passwd.stdout, groups.stdout, gid, scopeUid, adminUid);
  } catch { return false; }
}

/** Parse OS data, rejecting credential transitions and malformed or partial proc records. */
export function parseTwinProcessIdentity(status: string, stat: string, options: { confined?: boolean } = {}): { uid: number; gid: number; groups: number[]; startTime: string } | null {
  const field = (key: string) => {
    const lines = status.split("\n").filter(line => line.startsWith(`${key}:`));
    if (lines.length !== 1) return null;
    const values = lines[0]!.slice(key.length + 1).trim().split(/\s+/u);
    if (values.length !== 4 || values.some(value => !/^\d+$/u.test(value)) || new Set(values).size !== 1) return null;
    const value = Number(values[0]);
    return Number.isSafeInteger(value) ? value : null;
  };
  const uid = field("Uid"), gid = field("Gid"), end = stat.lastIndexOf(")");
  if (uid === null || gid === null || end < 0 || !/^\d+ \(/u.test(stat)) return null;
  if (options.confined !== false) {
    for (const [key, pattern] of [["NoNewPrivs", /^1$/u], ["CapInh", /^0+$/u], ["CapPrm", /^0+$/u], ["CapEff", /^0+$/u], ["CapAmb", /^0+$/u]] as const) {
      const lines = status.split("\n").filter(line => line.startsWith(`${key}:`));
      if (lines.length !== 1 || !pattern.test(lines[0]!.slice(key.length + 1).trim())) return null;
    }
  }
  const groupLines = status.split("\n").filter(line => line.startsWith("Groups:"));
  if (groupLines.length !== 1) return null;
  const groupText = groupLines[0]!.slice("Groups:".length).trim();
  const rawGroups = groupText ? groupText.split(/\s+/u) : [];
  if (rawGroups.some(value => !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))) return null;
  const groups = rawGroups.map(Number).sort((a, b) => a - b);
  if (new Set(groups).size !== groups.length) return null;
  const fields = stat.slice(end + 1).trim().split(/\s+/u);
  const startTime = fields[19];
  return startTime && /^\d+$/u.test(startTime) ? { uid, gid, groups, startTime } : null;
}

function trustedFileDigest(path: string, adminUid: number): string | null {
  if (!path.startsWith("/") || normalize(path) !== path || !verifyLinuxTrustedDirectory(dirname(path), adminUid)) return null;
  try {
    if (realpathSync(path) !== path) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return null;
      const acl = spawnSync("/usr/bin/getfacl", ["-cp", "--", path], { encoding: "utf8", timeout: 5000, env: safeEnv });
      if (acl.error || acl.status !== 0 || !isBaseOnlyAcl(acl.stdout)) return null;
      return createHash("sha256").update(readFileSync(fd)).digest("hex");
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** Read the actual systemd main process and bind its stable Linux start time, credentials and executable. */
export function inspectLinuxTwinUnit(input: { unit: string; unitPath: string; executable: string; args: readonly string[]; uid: number; gid: number; adminUid: number }): { pid: number; startTime: string; bootId: string; groups: number[]; binaryDigest: string; unitDigest: string } | null {
  if (process.platform !== "linux" || !/^[a-zA-Z0-9_.@-]+\.service$/u.test(input.unit)) return null;
  try {
    const binaryDigest = trustedFileDigest(input.executable, input.adminUid), unitDigest = trustedFileDigest(input.unitPath, input.adminUid);
    if (!binaryDigest || !unitDigest) return null;
    const run = spawnSync("/usr/bin/systemctl", ["show", input.unit, "--property=MainPID", "--property=FragmentPath", "--property=ActiveState", "--property=DropInPaths", "--property=NeedDaemonReload", "--property=NoNewPrivileges"], { encoding: "utf8", timeout: 5000, env: { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" } });
    if (run.error || run.status !== 0) return null;
    const lines = run.stdout.trim().split("\n");
    const fields = new Map(lines.map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)] as const; }));
    if (lines.length !== 6 || fields.size !== 6 || fields.get("ActiveState") !== "active" || fields.get("FragmentPath") !== input.unitPath
      || fields.get("DropInPaths") !== "" || fields.get("NeedDaemonReload") !== "no" || fields.get("NoNewPrivileges") !== "yes"
      || !/^[1-9]\d*$/u.test(fields.get("MainPID") ?? "")) return null;
    const pid = Number(fields.get("MainPID"));
    if (!Number.isSafeInteger(pid)) return null;
    const proc = `/proc/${pid}`;
    const identity = () => parseTwinProcessIdentity(readFileSync(`${proc}/status`, "utf8"), readFileSync(`${proc}/stat`, "utf8"));
    const before = identity();
    if (!before || before.uid !== input.uid || before.gid !== input.gid || readlinkSync(`${proc}/exe`) !== input.executable) return null;
    const raw = readFileSync(`${proc}/cmdline`, "utf8");
    if (!raw.endsWith("\0") || JSON.stringify(raw.slice(0, -1).split("\0")) !== JSON.stringify([input.executable, ...input.args])) return null;
    const after = identity();
    if (!after || JSON.stringify(before) !== JSON.stringify(after)) return null;
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^[0-9a-f-]{36}$/u.test(bootId)) return null;
    return { pid, startTime: before.startTime, bootId, groups: before.groups, binaryDigest, unitDigest };
  } catch { return null; }
}

/** Inspect actual scope root, socket and the distinct admin/executor registration secret files. */
export function inspectLinuxTwinEndpoints(input: { root: string; link: string; adminSecret: string; executorSecret: string; uid: number; gid: number; adminUid: number }): { root: string; link: string; adminSecret: string; executorSecret: string; secretDigest: string } | null {
  if (process.platform !== "linux" || input.uid === input.adminUid || input.uid <= 0 || input.gid <= 0) return null;
  try {
    const paths = [input.root, input.link, input.adminSecret, input.executorSecret];
    if (paths.some(path => !path.startsWith("/") || normalize(path) !== path || realpathSync(path) !== path)) return null;
    if (paths.some(path => !verifyLinuxTrustedDirectory(dirname(path), input.adminUid))) return null;
    const acl = (path: string) => {
      const result = spawnSync("/usr/bin/getfacl", ["-cp", "--", path], { encoding: "utf8", timeout: 5000, env: safeEnv });
      return !result.error && result.status === 0 && isBaseOnlyAcl(result.stdout);
    };
    const root = lstatSync(input.root), link = lstatSync(input.link), socketPath = join(input.link, "executor.sock"), socket = lstatSync(socketPath);
    if (!root.isDirectory() || root.uid !== input.uid || (root.mode & 0o7777) !== 0o700 || !acl(input.root)) return null;
    if (!link.isDirectory() || link.uid !== input.adminUid || link.gid !== input.gid || (link.mode & 0o7777) !== 0o750 || !acl(input.link)) return null;
    if (!socket.isSocket() || socket.uid !== input.adminUid || socket.gid !== input.gid || (socket.mode & 0o7777) !== 0o660 || !acl(socketPath)) return null;
    const secret = (path: string, uid: number, mode: number) => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== mode || st.nlink !== 1 || st.size < 1 || st.size > 4096 || !acl(path)) return null;
        return { identity: `${st.dev}:${st.ino}`, digest: createHash("sha256").update(readFileSync(fd)).digest("hex") };
      } finally { closeSync(fd); }
    };
    const admin = secret(input.adminSecret, input.adminUid, 0o600), executor = secret(input.executorSecret, input.uid, 0o400);
    if (!admin || !executor || admin.identity === executor.identity || admin.digest !== executor.digest) return null;
    return { root: `${root.dev}:${root.ino}`, link: `${link.dev}:${link.ino}:${socket.dev}:${socket.ino}`, adminSecret: admin.identity, executorSecret: executor.identity, secretDigest: admin.digest };
  } catch { return null; }
}

/** Actually open the target; an absent file or any error other than kernel permission denial proves nothing. */
export function probeTwinFileDenial(path: string): { outcome: "allowed" | "denied" | "inconclusive"; code?: string } {
  try { const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); closeSync(fd); return { outcome: "allowed" }; }
  catch (error) {
    const raw = (error as { code?: unknown }).code;
    const code = typeof raw === "string" && /^[A-Z0-9_]+$/u.test(raw) ? raw : "EUNKNOWN";
    return { outcome: code === "EACCES" || code === "EPERM" ? "denied" : "inconclusive", code };
  }
}

export function probeTwinSignalDenial(pid: number): { outcome: "allowed" | "denied" | "inconclusive"; code?: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { outcome: "inconclusive", code: "EINVAL" };
  try { process.kill(pid, 0); return { outcome: "allowed" }; }
  catch (error) {
    const raw = (error as { code?: unknown }).code;
    const code = typeof raw === "string" && /^[A-Z0-9_]+$/u.test(raw) ? raw : "EUNKNOWN";
    return { outcome: code === "EPERM" ? "denied" : "inconclusive", code };
  }
}

/** Runs actual syscalls under the scope account; the admin must separately validate all input and output bindings. */
export async function runTwinKernelProbes(input: { uid: number; gid: number; expectedGroups: readonly number[]; ownRoot: string; ownLink: string; domains: readonly TwinProtectedDomain[] }): Promise<z.infer<typeof probeSchema>[] | null> {
  if (process.platform !== "linux" || process.getuid?.() !== input.uid || process.getgid?.() !== input.gid
    || !absolute.safeParse(input.ownRoot).success || !absolute.safeParse(input.ownLink).success) return null;
  try {
    const identity = parseTwinProcessIdentity(readFileSync("/proc/self/status", "utf8"), readFileSync("/proc/self/stat", "utf8"));
    if (!identity || JSON.stringify(identity.groups) !== JSON.stringify([...input.expectedGroups].sort((a, b) => a - b))) return null;
  } catch { return null; }
  let plan: PlannedProbe[];
  try { plan = twinProbePlan(input.domains); } catch { return null; }
  const result: z.infer<typeof probeSchema>[] = [];
  const outcome = async (probe: PlannedProbe): Promise<{ outcome: "allowed" | "denied" | "inconclusive"; code?: string }> => {
    if (probe.kind === "file") return probeTwinFileDenial(String(probe.target));
    if (probe.kind === "signal") return probeTwinSignalDenial(Number(probe.target));
    if (probe.kind === "socket") {
      return await new Promise(resolve => {
        const socket = connect(String(probe.target));
        const timer = setTimeout(() => { socket.destroy(); resolve({ outcome: "inconclusive", code: "ETIMEDOUT" }); }, 5000);
        socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve({ outcome: "allowed" }); });
        socket.once("error", error => {
          clearTimeout(timer); socket.destroy();
          const code = (error as NodeJS.ErrnoException).code ?? "EUNKNOWN";
          resolve({ outcome: code === "EACCES" || code === "EPERM" ? "denied" : "inconclusive", code });
        });
      });
    }
    if (probe.kind === "directory") {
      try { readdirSync(String(probe.target)); return { outcome: "allowed" }; }
      catch (error) {
        const raw = (error as { code?: unknown }).code;
        const code = typeof raw === "string" && /^[A-Z0-9_]+$/u.test(raw) ? raw : "EUNKNOWN";
        return { outcome: code === "EACCES" || code === "EPERM" ? "denied" : "inconclusive", code };
      }
    }
    try {
      if (probe.kind === "own_file") {
        const path = join(input.ownRoot, `.voxloom-probe-${randomBytes(16).toString("hex")}`), value = randomBytes(32);
        writeFileSync(path, value, { flag: "wx", mode: 0o600 });
        try { if (!readFileSync(path).equals(value)) throw new Error("mismatch"); }
        finally { unlinkSync(path); }
      } else if (probe.kind === "own_exec") {
        const run = spawnSync("/bin/sh", ["-c", "printf ok"], { cwd: input.ownRoot, encoding: "utf8", timeout: 5000, env: { PATH: "/usr/bin:/bin" } });
        if (run.error || run.status !== 0 || run.stdout !== "ok") throw new Error("exec failed");
      } else {
        await new Promise<void>((resolve, reject) => {
          const socket = connect(input.ownLink);
          const timer = setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 5000);
          socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(); });
          socket.once("error", error => { clearTimeout(timer); socket.destroy(); reject(error); });
        });
      }
      return { outcome: "allowed" };
    } catch { return { outcome: "inconclusive" }; }
  };
  for (const probe of plan) result.push({ id: probe.id, expect: probe.expect, ...await outcome(probe) });
  return result;
}

/** Structural comparison only; callers must derive bindings and probes from independently verified live inventory. */
export function evaluateTwinScopeReport(report: unknown, binding: TwinReportBinding, required: ReadonlyArray<{ id: string; expect: "allow" | "deny" }>, now: number, maxAge = 30 * 86_400_000): boolean {
  const result = reportSchema.safeParse(report), expected = bindingSchema.safeParse(binding);
  if (!result.success || !expected.success || required.length === 0 || !Number.isSafeInteger(now) || maxAge <= 0) return false;
  const actual = result.data;
  if (actual.createdAt > now || now - actual.createdAt > maxAge) return false;
  for (const [key, value] of Object.entries(expected.data)) if (actual[key as keyof TwinReportBinding] !== value) return false;
  if (new Set(required.map(probe => probe.id)).size !== required.length || actual.probes.length !== required.length) return false;
  const seen = new Set<string>();
  for (const probe of actual.probes) {
    const expectedProbe = required.find(item => item.id === probe.id);
    if (!expectedProbe || seen.has(probe.id) || probe.expect !== expectedProbe.expect) return false;
    seen.add(probe.id);
    if (probe.expect === "allow" ? probe.outcome !== "allowed" : probe.outcome !== "denied" || !["EACCES", "EPERM"].includes(probe.code ?? "")) return false;
  }
  return true;
}

/** Live root-only report check; catalog and runtime gate must be assembled from authoritative host state. */
export function verifyLinuxTwinScopeReport(input: { reportPath: string; allocationRoot: string; domains: readonly TwinProtectedDomain[]; catalog: Parameters<typeof twinInventoryMatchesCatalog>[1]; incarnation: string; now?: number }): boolean {
  if (process.platform !== "linux" || process.getuid?.() !== 0) return false;
  try {
    const scope = input.catalog.scopes.find(entry => entry.incarnation === input.incarnation);
    if (!scope || scope.retired) return false;
    const selected = input.domains.find(domain => domain.id === `scope:${scope.incarnation}`);
    if (!selected || selected.kind !== "executor" || selected.process.state !== "live" || selected.socket === null) return false;
    const inventoryDigest = inspectLinuxTwinInventory(input);
    if (!inventoryDigest) return false;
    const unit = inspectLinuxTwinUnit({ unit: scope.unit, unitPath: scope.unitPath, executable: scope.executable,
      args: ["agent-executor", "--data-dir", scope.root, "--link", selected.socket, "--secret-file", scope.executorSecret],
      uid: scope.uid, gid: selected.process.primaryGid, adminUid: 0 });
    if (!unit || unit.pid !== selected.process.pid) return false;
    const endpoints = inspectLinuxTwinEndpoints({ root: scope.root, link: scope.link, adminSecret: scope.adminSecret, executorSecret: scope.executorSecret, uid: scope.uid, gid: scope.gid, adminUid: 0 });
    if (!endpoints || endpoints.secretDigest !== scope.secretDigest) return false;
    const control = join(input.catalog.adminRoot, "control");
    if (!input.reportPath.startsWith(`${control}/`) || normalize(input.reportPath) !== input.reportPath || !verifyLinuxTrustedDirectory(dirname(input.reportPath), 0)) return false;
    const fd = openSync(input.reportPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let report: unknown;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || st.size < 1 || st.size > 2 * 1024 * 1024) return false;
      const acl = spawnSync("/usr/bin/getfacl", ["-cp", "--", input.reportPath], { encoding: "utf8", timeout: 5000, env: safeEnv });
      if (acl.error || acl.status !== 0 || !isBaseOnlyAcl(acl.stdout)) return false;
      report = JSON.parse(readFileSync(fd, "utf8"));
    } finally { closeSync(fd); }
    const required = twinProbePlan(input.domains.filter(domain => domain.id !== selected.id));
    return evaluateTwinScopeReport(report, { scopeDigest: scope.scopeDigest, incarnation: scope.incarnation, configDigest: scope.configDigest,
      inventoryDigest, uid: scope.uid, binaryDigest: unit.binaryDigest, unitDigest: unit.unitDigest, secretDigest: scope.secretDigest }, required, input.now ?? Date.now());
  } catch { return false; }
}
