import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface VoxLoomPaths {
  root: string;
  registryDb: string;
  credentialsFile: string;
  runtimeDataDir: string;
  runtimePackDir: string;
  workspacesDir: string;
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
