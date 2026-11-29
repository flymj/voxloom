import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Root of the per-tenant personal memory stores: `<resourceWorkspacesDir>/personal-memory`. */
export function personalMemoryDir(paths: Pick<VoxLoomPaths, "resourceWorkspacesDir">): string {
  return join(paths.resourceWorkspacesDir, "personal-memory");
}

export function agentHomePath(paths: Pick<VoxLoomPaths, "agentHomesDir">, agentId: string): string {
  return join(paths.agentHomesDir, agentId);
}

export interface VoxLoomPaths {
  root: string;
  registryDb: string;
  credentialsFile: string;
  runtimeDataDir: string;
  runtimePackDir: string;
  workspacesDir: string;
  agentHomesDir: string;
  resourceWorkspacesDir: string;
  receiptsDir: string;
  codingExecutor: "aerie" | "runtime";
  aerieBinary: string;
  aerieDataDir: string;
  qcaEndpoint: string;
}

export function resolvePaths(
  input?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): VoxLoomPaths {
  const configuredRoot = input ?? environment.VOXLOOM_DATA_DIR ?? join(homedir(), ".voxloom");
  const root = isAbsolute(configuredRoot)
    ? resolve(configuredRoot)
    : resolve(process.cwd(), configuredRoot);
  const rawExecutor = environment.VOXLOOM_CODING_EXECUTOR?.trim() || "runtime";
  if (rawExecutor !== "aerie" && rawExecutor !== "runtime") {
    throw new Error("VOXLOOM_CODING_EXECUTOR must be aerie or runtime");
  }
  const aerieBinary = environment.VOXLOOM_AERIE_BINARY?.trim() || "aerie";
  const configuredAerieData = environment.VOXLOOM_AERIE_DATA_DIR?.trim() || join(root, "aerie");
  const qcaEndpoint = normalizeQcaEndpoint(environment.VOXLOOM_QCA_ENDPOINT);
  return {
    root,
    registryDb: join(root, "registry.sqlite"),
    credentialsFile: join(root, "credentials.json"),
    runtimeDataDir: join(root, "runtime"),
    runtimePackDir: join(root, "runtime-pack"),
    workspacesDir: join(root, "workspaces"),
    agentHomesDir: join(root, "agent-homes"),
    resourceWorkspacesDir: join(root, "resource-workspaces"),
    receiptsDir: join(root, "receipts"),
    codingExecutor: rawExecutor,
    aerieBinary,
    aerieDataDir: isAbsolute(configuredAerieData)
      ? resolve(configuredAerieData)
      : resolve(root, configuredAerieData),
    qcaEndpoint,
  };
}

/**
 * The data directory this process actually opened. `--data-dir` is a CLI flag
 * and never reaches the environment, so an ambient `resolvePaths()` would keep
 * answering `~/.voxloom` while the process serves a different installation.
 * That matters for the hidden-path floor: an account worker is spawned with
 * `--data-dir <tenant root>` and `HOME` inside that tenant, so without this the
 * tenant root itself — and every project under it — would stay undisclosed.
 */
let activeDataDir: string | undefined;

export function setActiveDataDir(root: string | undefined): void {
  activeDataDir = root;
}

function ambientPaths(): VoxLoomPaths {
  return resolvePaths(activeDataDir);
}

/**
 * True for a path usable as a hidden-prefix floor. A relative path cannot be
 * matched against absolute text, and the filesystem root would swallow every
 * absolute path and make the disclosure option meaningless.
 */
export function isSystemPathRootCandidate(path: string): boolean {
  return isAbsolute(path) && path.replace(/[\\/]+$/u, "") !== "";
}

/**
 * Machine-local prefixes that public text must never disclose, even for an
 * Agent allowed to show code paths. Everything VoxLoom owns lives under one of
 * these.
 */
export function systemPathRoots(paths: VoxLoomPaths = ambientPaths()): string[] {
  const candidates = [
    homedir(),
    paths.root,
    paths.aerieDataDir,
    // An account worker only ever opens its own tenant root, but the shared
    // parent still has to stay hidden so it cannot name a sibling tenant.
    process.env.VOXLOOM_PLATFORM_ROOT ?? "",
    // The executable itself, not its directory: a coding task that shells out
    // to `which voxloom` should not print the install prefix, but hiding all of
    // /usr/local/bin would swallow every third-party path the disclosure option
    // exists to allow.
    process.execPath,
  ];
  return [...new Set(candidates.filter(isSystemPathRootCandidate))];
}

/** Minimal view of the registry needed to extend the machine floor. */
export interface MachineRootSource {
  listWorkspacePools?(): readonly { rootPath: string }[];
}

/** Include automation pools in the machine floor even when they sit outside the data directory. */
export function machinePathRoots(
  registry?: MachineRootSource | null,
  paths?: VoxLoomPaths,
): string[] {
  const pools = registry?.listWorkspacePools?.() ?? [];
  return [...new Set([
    ...systemPathRoots(paths),
    ...pools.map((pool) => pool.rootPath).filter(isSystemPathRootCandidate),
  ])];
}

function normalizeQcaEndpoint(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("VOXLOOM_QCA_ENDPOINT must be an https URL");
  }
  // Userinfo is rejected because redaction never sees it, so the password would print in cleartext.
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("VOXLOOM_QCA_ENDPOINT must be an https URL");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}
