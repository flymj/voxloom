import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { BUILD_INFO } from "../build-info.ts";
import {
  DEFAULT_FAMILY_ROOT,
  DEFAULT_UPDATE_PRODUCT,
  expandHome,
  isRemoteSource,
  productManifestPath,
  resolveArtifactLocation,
  resolveFamilyRoot,
  resolveManifestSource,
  resolveSourcePath,
} from "./family.ts";

export const DEFAULT_UPDATE_URL = productManifestPath(
  DEFAULT_FAMILY_ROOT,
  DEFAULT_UPDATE_PRODUCT,
);

export type OtaArtifact = {
  url: string;
  sha256: string;
  md5?: string;
  size?: number;
};

export type OtaManifest = {
  schema_version: string;
  version: string;
  released_at?: string;
  notes?: string;
  channel?: string;
  artifacts: Record<string, OtaArtifact>;
};

export type UpdateCheck = {
  url: string;
  current: string;
  latest: string;
  newer: boolean;
  platform: string;
  notes: string;
  artifact: OtaArtifact | null;
};

export class UpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

export function platformKey(platform = process.platform, arch = process.arch): string {
  return `${platform}-${arch}`;
}

export function compareVersions(current: string, latest: string): number {
  const left = parseVersion(current);
  const right = parseVersion(latest);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return 0;
}

function parseVersion(value: string): [number, number, number] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (match === null) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function updateUrlStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.VOXLOOM_DATA_DIR?.trim() || join(homedir(), ".voxloom");
  return join(expandHome(root), "update-url");
}

export function persistUpdateUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const path = updateUrlStorePath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${url.trim()}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function readPersistedUpdateUrl(env: NodeJS.ProcessEnv = process.env): string {
  const path = updateUrlStorePath(env);
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export function resolveUpdateUrl(
  args: { url?: string; familyRoot?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (args.url?.trim()) return args.url.trim();
  if (args.familyRoot?.trim()) {
    return productManifestPath(resolveFamilyRoot(env, args.familyRoot), DEFAULT_UPDATE_PRODUCT);
  }
  const fromEnv = env.VOXLOOM_UPDATE_URL?.trim();
  if (fromEnv) return fromEnv;
  const persisted = readPersistedUpdateUrl(env);
  if (persisted !== "") return persisted;
  return productManifestPath(resolveFamilyRoot(env), DEFAULT_UPDATE_PRODUCT);
}

export function parseManifest(raw: unknown, manifestUrl: string): OtaManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new UpdateError("ota_manifest_invalid", "OTA manifest is not an object");
  }
  const record = raw as Record<string, unknown>;
  const version = String(record.version ?? "").trim();
  if (version === "") {
    throw new UpdateError("ota_manifest_invalid", "OTA manifest is missing version");
  }
  const artifactsRaw = record.artifacts;
  if (typeof artifactsRaw !== "object" || artifactsRaw === null || Array.isArray(artifactsRaw)) {
    throw new UpdateError("ota_manifest_invalid", "OTA manifest is missing artifacts");
  }
  const artifacts: Record<string, OtaArtifact> = {};
  for (const [key, value] of Object.entries(artifactsRaw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const item = value as Record<string, unknown>;
    const url = String(item.url ?? "").trim();
    const sha256 = String(item.sha256 ?? "").trim().toLowerCase();
    const md5 = String(item.md5 ?? "").trim().toLowerCase();
    if (url === "" || !/^[0-9a-f]{64}$/u.test(sha256)) continue;
    const size = Number(item.size ?? 0);
    artifacts[key] = {
      url: resolveArtifactLocation(manifestUrl, url),
      sha256,
      ...( /^[0-9a-f]{32}$/u.test(md5) ? { md5 } : {}),
      ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    };
  }
  return {
    schema_version: String(record.schema_version ?? "flyclaw.ota.v1"),
    version,
    released_at: String(record.released_at ?? ""),
    notes: String(record.notes ?? ""),
    channel: String(record.channel ?? "stable"),
    artifacts,
  };
}

type FetchLike = (input: string) => Promise<Response>;

async function httpGet(url: string, fetchImpl: FetchLike = fetch as FetchLike): Promise<Response> {
  const injected = fetchImpl !== fetch;
  try {
    return await fetchImpl(url);
  } catch (error) {
    if (injected) throw error;
    const fallback = curlGet(url);
    if (fallback !== null) return fallback;
    throw error;
  }
}

function curlGet(url: string): Response | null {
  const result = spawnSync("curl", ["-fsSL", "--ipv4", "--max-time", "120", url], {
    encoding: "buffer",
    maxBuffer: 200 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  return new Response(result.stdout ?? new Uint8Array(), { status: 200 });
}

export async function fetchManifest(
  url: string,
  fetchImpl: FetchLike = fetch as FetchLike,
  product = DEFAULT_UPDATE_PRODUCT,
): Promise<OtaManifest> {
  const source = resolveManifestSource(url, product);
  if (!isRemoteSource(source)) {
    const path = resolveSourcePath(source);
    if (!existsSync(path)) {
      throw new UpdateError("ota_unreachable", `Cannot reach OTA manifest ${path}`);
    }
    try {
      return parseManifest(JSON.parse(readFileSync(path, "utf8")), path);
    } catch (error) {
      if (error instanceof UpdateError) throw error;
      throw new UpdateError(
        "ota_manifest_invalid",
        `OTA manifest ${path} is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  let response: Response;
  try {
    response = await httpGet(source, fetchImpl);
  } catch (error) {
    throw new UpdateError(
      "ota_unreachable",
      `Cannot reach OTA manifest ${source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    throw new UpdateError("ota_unreachable", `OTA manifest ${source} returned HTTP ${response.status}`);
  }
  return parseManifest(await response.json(), source);
}

export function inspectUpdate(
  manifest: OtaManifest,
  url: string,
  current = BUILD_INFO.version,
): UpdateCheck {
  const platform = platformKey();
  return {
    url,
    current,
    latest: manifest.version,
    newer: compareVersions(current, manifest.version) < 0,
    platform,
    notes: manifest.notes ?? "",
    artifact: manifest.artifacts[platform] ?? null,
  };
}

export function installTarget(
  execPath = process.execPath,
  compiled = BUILD_INFO.binaryMode === "compiled",
): string {
  if (compiled) return execPath;
  const local = resolve(expandHome(join(homedir(), ".local/bin/voxloom")));
  if (existsSync(local)) return local;
  return execPath;
}

export async function downloadArtifact(
  artifact: OtaArtifact,
  fetchImpl: FetchLike = fetch as FetchLike,
): Promise<Uint8Array> {
  const bytes = isRemoteSource(artifact.url)
    ? await downloadRemoteArtifact(artifact.url, fetchImpl)
    : readLocalArtifact(artifact.url);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== artifact.sha256) {
    throw new UpdateError("ota_checksum_mismatch", `SHA-256 mismatch for ${artifact.url}`);
  }
  if (artifact.md5 !== undefined) {
    const md5 = createHash("md5").update(bytes).digest("hex");
    if (md5 !== artifact.md5) {
      throw new UpdateError("ota_checksum_mismatch", `MD5 mismatch for ${artifact.url}`);
    }
  }
  return bytes;
}

async function downloadRemoteArtifact(url: string, fetchImpl: FetchLike): Promise<Uint8Array> {
  const response = await httpGet(url, fetchImpl);
  if (!response.ok) {
    throw new UpdateError("ota_download_failed", `Download ${url} returned HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function readLocalArtifact(url: string): Uint8Array {
  const path = resolveSourcePath(url);
  if (!existsSync(path)) {
    throw new UpdateError("ota_download_failed", `Cannot download ${path}`);
  }
  return new Uint8Array(readFileSync(path));
}

export function replaceBinary(target: string, bytes: Uint8Array): void {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  const name = target.split("/").pop() || "voxloom";
  const download = join(directory, `${name}.download`);
  const backup = join(directory, `${name}.old`);
  writeFileSync(download, bytes);
  chmodSync(download, 0o755);
  if (existsSync(target)) {
    try {
      copyFileSync(target, backup);
    } catch {
      // backup is best-effort
    }
    try {
      unlinkSync(target);
    } catch {
      renameSync(target, `${target}.replaced`);
    }
  }
  renameSync(download, target);
}
