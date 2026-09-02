import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_FAMILY_ROOT = "/ppusw/share/flymj_share/flyclaw-family";
export const FAMILY_CATALOG_SCHEMA = "flyclaw.family.v1";
export const FAMILY_OTA_SCHEMA = "flyclaw.ota.v1";
export const DEFAULT_UPDATE_PRODUCT = "voxloom";

export type FamilyProductKind = "binary" | "marketplace" | "pip";

export type FamilyCatalogProduct = {
  kind: FamilyProductKind;
  name: string;
  directory: string;
  manifest: string;
  version?: string;
  released_at?: string;
  notes?: string;
};

export type FamilyCatalog = {
  schema_version: string;
  updated_at: string;
  products: Record<string, FamilyCatalogProduct>;
};

export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

export function resolveFamilyRoot(
  env: NodeJS.ProcessEnv = process.env,
  override = "",
): string {
  const flagged = override.trim();
  if (flagged) return resolve(expandHome(flagged));
  const fromEnv = env.FLYCLAW_FAMILY_ROOT?.trim() || env.VOXLOOM_FAMILY_ROOT?.trim();
  if (fromEnv) return resolve(expandHome(fromEnv));
  return DEFAULT_FAMILY_ROOT;
}

export function productDir(familyRoot: string, product: string): string {
  return join(familyRoot, product);
}

export function productManifestPath(familyRoot: string, product: string): string {
  return join(familyRoot, product, "manifest.json");
}

export function catalogPath(familyRoot: string): string {
  return join(familyRoot, "catalog.json");
}

export function isRemoteSource(source: string): boolean {
  return /^https?:\/\//i.test(source.trim());
}

export function isFileUrl(source: string): boolean {
  return /^file:/i.test(source.trim());
}

export function resolveSourcePath(source: string): string {
  const trimmed = source.trim();
  if (isFileUrl(trimmed)) return fileURLToPath(trimmed);
  return resolve(expandHome(trimmed));
}

export function resolveManifestSource(source: string, product: string): string {
  const trimmed = source.trim();
  if (!trimmed) return trimmed;
  if (isRemoteSource(trimmed)) return trimmed;
  const path = resolveSourcePath(trimmed);
  if (existsSync(path) && statSync(path).isFile()) return path;
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    return join(path, product, "manifest.json");
  }
  const direct = join(path, "manifest.json");
  if (existsSync(direct)) return direct;
  return join(path, product, "manifest.json");
}

export function resolveArtifactLocation(manifestSource: string, artifactUrl: string): string {
  const artifact = artifactUrl.trim();
  if (!artifact) return artifact;
  if (isRemoteSource(artifact) || isFileUrl(artifact)) return artifact;
  if (isRemoteSource(manifestSource) || isFileUrl(manifestSource)) {
    return new URL(artifact, manifestSource).toString();
  }
  if (isAbsolute(expandHome(artifact))) return resolve(expandHome(artifact));
  return resolve(dirname(resolveSourcePath(manifestSource)), artifact);
}

export function readCatalog(familyRoot: string): FamilyCatalog {
  const path = catalogPath(familyRoot);
  if (!existsSync(path)) {
    return { schema_version: FAMILY_CATALOG_SCHEMA, updated_at: "", products: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<FamilyCatalog>;
    return {
      schema_version: String(raw.schema_version || FAMILY_CATALOG_SCHEMA),
      updated_at: String(raw.updated_at || ""),
      products: raw.products && typeof raw.products === "object" && !Array.isArray(raw.products)
        ? raw.products as Record<string, FamilyCatalogProduct>
        : {},
    };
  } catch {
    return { schema_version: FAMILY_CATALOG_SCHEMA, updated_at: "", products: {} };
  }
}

export function upsertCatalogProduct(
  familyRoot: string,
  product: FamilyCatalogProduct,
): string {
  const catalog = readCatalog(familyRoot);
  catalog.schema_version = FAMILY_CATALOG_SCHEMA;
  catalog.updated_at = new Date().toISOString();
  catalog.products = { ...catalog.products, [product.name]: product };
  mkdirSync(familyRoot, { recursive: true });
  const path = catalogPath(familyRoot);
  writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  return path;
}

export function catalogRelativeManifest(
  familyRoot: string,
  outDir: string,
  product: string,
): string | null {
  if (resolve(outDir) !== resolve(productDir(familyRoot, product))) return null;
  return `${product}/manifest.json`;
}

export function skipFamilyPublish(
  argv: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return argv.includes("--no-publish")
    || env.FLYCLAW_SKIP_PUBLISH === "1"
    || env.VOXLOOM_SKIP_PUBLISH === "1";
}

export function latestChangelogNotes(markdown: string, version = ""): string {
  const wanted = version.trim();
  const heading = wanted
    ? new RegExp(`^##\\s+${escapeRegExp(wanted)}(?:\\b[^\\n]*)?$`, "m")
    : /^##\s+\d+\.\d+\.\d+[^\n]*$/m;
  const match = heading.exec(markdown);
  if (!match) return wanted ? latestChangelogNotes(markdown) : "";
  const after = markdown.slice(match.index + match[0].length);
  const next = after.search(/^##\s+\d+\.\d+\.\d+/m);
  const body = next < 0 ? after : after.slice(0, next);
  return `${match[0]}${body}`.trim();
}

export function readLatestChangelogNotes(path: string, version = ""): string {
  if (!existsSync(path)) return "";
  try {
    return latestChangelogNotes(readFileSync(path, "utf8"), version);
  } catch {
    return "";
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
