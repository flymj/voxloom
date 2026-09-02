import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  FAMILY_OTA_SCHEMA,
  catalogRelativeManifest,
  upsertCatalogProduct,
} from "./family.ts";

export const VOXLOOM_BINARY_NAMES: Record<string, string> = {
  voxloom: `${process.platform}-${process.arch}`,
  "voxloom-darwin-arm64": "darwin-arm64",
  "voxloom-darwin-x64": "darwin-x64",
  "voxloom-linux-x64": "linux-x64",
  "voxloom-linux-arm64": "linux-arm64",
};

export type PublishOtaInput = {
  product: string;
  version: string;
  distDir: string;
  outDir: string;
  familyRoot: string;
  notes?: string;
  baseUrl?: string;
  binaryNames?: Record<string, string>;
  releasedAt?: string;
};

export type PublishedArtifact = {
  platform: string;
  name: string;
  sha256: string;
  md5: string;
  size: number;
};

export type PublishOtaResult = {
  product: string;
  version: string;
  outDir: string;
  manifestPath: string;
  catalogPath: string;
  artifacts: PublishedArtifact[];
};

export function publishOta(input: PublishOtaInput): PublishOtaResult {
  const distDir = resolve(input.distDir);
  const outDir = resolve(input.outDir);
  const version = input.version.trim();
  if (version === "") throw new Error("publish requires a version");
  const names = input.binaryNames ?? VOXLOOM_BINARY_NAMES;
  const files = existsSync(distDir) ? readdirSync(distDir) : [];
  mkdirSync(outDir, { recursive: true });
  const artifacts: Record<string, { url: string; sha256: string; md5: string; size: number }> = {};
  const published: PublishedArtifact[] = [];
  const shaLines: string[] = [];
  const md5Lines: string[] = [];
  const baseUrl = (input.baseUrl ?? "").replace(/\/+$/u, "");
  for (const name of files) {
    const platform = names[name];
    if (platform === undefined) continue;
    const bytes = readFileSync(join(distDir, name));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const md5 = createHash("md5").update(bytes).digest("hex");
    const artifactName = `${input.product}-${version}-${platform}`;
    writeFileSync(join(outDir, artifactName), bytes);
    chmodSync(join(outDir, artifactName), 0o755);
    artifacts[platform] = {
      url: baseUrl === "" ? artifactName : `${baseUrl}/${artifactName}`,
      sha256,
      md5,
      size: bytes.byteLength,
    };
    published.push({ platform, name: artifactName, sha256, md5, size: bytes.byteLength });
    shaLines.push(`${sha256}  ${artifactName}`);
    md5Lines.push(`${md5}  ${artifactName}`);
  }
  if (published.length === 0) {
    throw new Error(`no ${input.product} binaries in ${distDir}; run bun run compile first`);
  }
  const releasedAt = input.releasedAt ?? new Date().toISOString();
  const manifestPath = join(outDir, "manifest.json");
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      schema_version: FAMILY_OTA_SCHEMA,
      product: input.product,
      version,
      released_at: releasedAt,
      channel: "stable",
      notes: input.notes ?? "",
      artifacts,
    }, null, 2)}\n`,
  );
  writeFileSync(join(outDir, "SHA256SUMS"), `${shaLines.join("\n")}\n`);
  writeFileSync(join(outDir, "MD5SUMS"), `${md5Lines.join("\n")}\n`);
  const relative = catalogRelativeManifest(input.familyRoot, outDir, input.product);
  const catalogPath = relative === null
    ? ""
    : upsertCatalogProduct(input.familyRoot, {
      kind: "binary",
      name: input.product,
      directory: input.product,
      manifest: relative,
      version,
      released_at: releasedAt,
      notes: input.notes ?? "",
    });
  return {
    product: input.product,
    version,
    outDir,
    manifestPath,
    catalogPath,
    artifacts: published,
  };
}
