import { createPersonalWorkerComposition, type PersonalWorkerLaunch, type PersonalWorkerEndpoint } from "@aerie/agent-core/personal-worker-host";
import { PROCESS_PERSONAL_WORKER_ROLE } from "@aerie/agent-core/process-supervision";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_INFO } from "../../build-info.ts";
import { assertPersonalPlatformStorageRoot } from "./control-store.ts";
import { preparePersonalIsolation } from "./isolation.ts";

type Native = ReturnType<typeof createPersonalWorkerComposition>;
function refuse(): never { throw new Error("PERSONAL_RUNTIME_BOOT_UNAVAILABLE"); }
function identity(path: string, privateDirectory = false): string {
  const stat = lstatSync(path);
  if (realpathSync(path) !== path || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()) ||
      (stat.isFile() && stat.nlink !== 1) || (stat.mode & 0o6022) !== 0 ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.())) refuse();
  if (privateDirectory && (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)) refuse();
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid,
    ...(stat.isFile() ? [stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs, createHash("sha256").update(readFileSync(path)).digest("hex")] : [])].join(":");
}
/** Captured transport bytes/identities only. This cannot exclude same-UID rename
 * races or ACL writers and is deliberately NOT an immutable deployment issuer. */
function inventory(paths: readonly string[]): () => boolean {
  const files = [...new Set(paths)];
  const ancestors = new Set<string>();
  for (const path of files) for (let parent = dirname(path); ; parent = dirname(parent)) {
    ancestors.add(parent); if (parent === "/") break;
  }
  const ancestorIdentity = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) refuse();
    // Boot-only identity capture permits existing code-ancestor modes (including
    // Homebrew's group-writable Cellar). It proves drift detection, not write exclusion.
    return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid].join(":");
  };
  const captured = files.map(path => [path, identity(path)] as const);
  const parents = [...ancestors].map(path => [path, ancestorIdentity(path)] as const);
  return () => {
    try { return captured.every(([path, before]) => identity(path) === before) &&
      parents.every(([path, before]) => ancestorIdentity(path) === before); }
    catch { return false; }
  };
}
/** Source imports may traverse the installed file-package aliases before their
 * canonical relative-import closure. Retain every fixed leaf and its components,
 * including link text, without granting those aliases any additional access. */
function aliasInventory(aliases: readonly (readonly [string, string])[]): () => boolean {
  const components = new Set<string>();
  for (const [alias, target] of aliases) {
    if (realpathSync(alias) !== target) refuse();
    for (let path = alias; ; path = dirname(path)) { components.add(path); if (path === "/") break; }
  }
  const capture = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) refuse();
    if (stat.uid !== 0 && stat.uid !== process.getuid?.()) refuse();
    return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid,
      stat.isSymbolicLink() ? readlinkSync(path) : "", realpathSync(path)].join(":");
  };
  const retained = [...components].map(path => [path, capture(path)] as const);
  return () => {
    try { return retained.every(([path, before]) => capture(path) === before) &&
      aliases.every(([alias, target]) => realpathSync(alias) === target); }
    catch { return false; }
  };
}
function allocationIdentity(path: string): string {
  const rows: string[] = [];
  const visit = (current: string, depth: number) => {
    if (depth > 8 || rows.length >= 64) refuse();
    rows.push(current + ":" + identity(current, true));
    for (const name of readdirSync(current).sort()) visit(join(current, name), depth + 1);
  };
  visit(path, 0); return rows.join("\n");
}

/** Trusted platform boot infrastructure only: no task/admission/model authority.
 * The sole constructor input is the already-owned platform storage root. Each
 * prepare allocates a distinct retained private root; closure never deletes it.
 * Operational service issuance remains unavailable until installation and reverse
 * containment qualification. No test/qualified/readiness callback can bypass it. */
export function createFixedPersonalRuntimeLauncher(platformRoot: string): Native {
  if (arguments.length !== 1 || typeof platformRoot !== "string") refuse();
  assertPersonalPlatformStorageRoot(platformRoot);
  const platformIdentity = identity(platformRoot, true);
  const executable = realpathSync(process.execPath);
  let invocation: string[], code: string[];
  let aliasPairs: readonly (readonly [string, string])[] = [];
  let unchangedAliases = () => true;
  if (BUILD_INFO.binaryMode === "compiled") { invocation = [executable]; code = []; }
  else if (BUILD_INFO.binaryMode === "source") {
    const main = realpathSync(fileURLToPath(new URL("../../main.ts", import.meta.url)));
    const consumer = realpathSync(fileURLToPath(import.meta.resolve("@aerie/agent-core/personal-worker-consumer")));
    const nativeRoot = dirname(consumer);
    const packageRoot = dirname(dirname(nativeRoot));
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { exports?: Record<string, unknown> };
    const consumerExport = manifest.exports?.["./personal-worker-consumer"];
    if (typeof consumerExport !== "string" || !consumerExport.startsWith("./") || realpathSync(join(packageRoot, consumerExport)) !== consumer) refuse();
    invocation = [executable, main];
    code = [main, realpathSync(fileURLToPath(new URL("../../executor/native-cli-contract.ts", import.meta.url))),
      realpathSync(fileURLToPath(new URL("./runtime-worker.ts", import.meta.url))), consumer,
      join(nativeRoot, "process-supervision-host.ts"), join(nativeRoot, "process-supervision.ts"),
      join(nativeRoot, "process-supervision-native.ts"), join(dirname(dirname(nativeRoot)), "package.json")];
    const installed = join(dirname(dirname(main)), "node_modules/@aerie/agent-core");
    const aliasLeaves = ["process-personal-worker-consumer.ts", "process-supervision-host.ts", "process-supervision.ts", "process-supervision-native.ts"];
    aliasPairs = [
      ...aliasLeaves.map(name => [join(installed, "src/agent-run", name), join(nativeRoot, name)] as const),
      [join(installed, "package.json"), join(dirname(dirname(nativeRoot)), "package.json")] as const,
    ];
    unchangedAliases = aliasInventory(aliasPairs);
  } else refuse();
  const unchangedCode = inventory([executable, ...code]);
  const privateRoot = join(platformRoot, "personal-runtime");
  try { mkdirSync(privateRoot, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const privateIdentity = identity(privateRoot, true);
  const unchangedRoots = () => {
    assertPersonalPlatformStorageRoot(platformRoot);
    return identity(platformRoot, true) === platformIdentity && identity(privateRoot, true) === privateIdentity;
  };
  const launches = new WeakMap<object, Native>(), endpoints = new WeakMap<object, Native>();
  const owner = (map: WeakMap<object, Native>, token: object) => {
    const found = map.get(token); if (!found) refuse(); return found;
  };
  return Object.freeze({
    prepare(deadline: number) {
      if (arguments.length !== 1 || !Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + 900000) refuse();
      if (!unchangedRoots() || !unchangedCode() || !unchangedAliases()) refuse();
      const isolation = preparePersonalIsolation({ kind: "runtime", executable,
        argv: [...invocation.slice(1), PROCESS_PERSONAL_WORKER_ROLE], temporaryRoot: privateRoot, codeReadPaths: code,
        codeAliases: aliasPairs });
      const allocation = dirname(isolation.cwd);
      const allocationBefore = allocationIdentity(allocation);
      const native = createPersonalWorkerComposition({ invocation, consumerArgv: isolation.command,
        cwd: isolation.cwd, environment: isolation.environment,
        revalidate: () => {
          try { return unchangedRoots() && unchangedCode() && unchangedAliases() && allocationIdentity(allocation) === allocationBefore; }
          catch { return false; }
        },
      });
      const launch = native.prepare(deadline);
      launches.set(launch, native); endpoints.set(native.connection(launch), native);
      return launch;
    },
    connection(launch: PersonalWorkerLaunch) { return owner(launches, launch).connection(launch); },
    start(launch: PersonalWorkerLaunch) { return owner(launches, launch).start(launch); },
    read(endpoint: PersonalWorkerEndpoint) { return owner(endpoints, endpoint).read(endpoint); },
    write(endpoint: PersonalWorkerEndpoint, bytes: Uint8Array) { return owner(endpoints, endpoint).write(endpoint, bytes); },
    cancel(launch: PersonalWorkerLaunch) { owner(launches, launch).cancel(launch); },
    observeClosure(launch: PersonalWorkerLaunch) { return owner(launches, launch).observeClosure(launch); },
    isClosureOf(launch: PersonalWorkerLaunch, receipt: unknown) { return owner(launches, launch).isClosureOf(launch, receipt); },
  });
}
