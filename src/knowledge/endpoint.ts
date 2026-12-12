import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { PROVISIONS_FILE, readProvisionsRoot, readSharedProvisionsRoot, type SharedKnowledgeProvision, type SharedVoxLoomProvisions } from "../config/provisions.ts";
import { readSettings } from "../config/settings.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { resolveUserKnowledgeSources } from "./knowledge-sources.ts";
import type { KnowLoomScopeSource, KnowLoomScopeSources } from "./knowloom-scope-server.ts";

export const KNOWLOOM_ENDPOINT_SCHEMA = "voxloom.knowloom.endpoint.v1";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export interface KnowLoomResolvedEndpoint {
  url: string;
  token: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeKnowLoomMcpUrl(value: string): string | null {
  const raw = value.trim();
  // URL.origin drops an explicitly written default port. Retain only its
  // numeric spelling while taking the security-checked origin from URL.
  const explicitPort = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]+:([0-9]+)\/mcp\/?$/u.exec(raw)?.[1];
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  if (url.pathname !== "/mcp" && url.pathname !== "/mcp/") return null;
  return `${url.origin}${url.port === "" && explicitPort !== undefined ? `:${explicitPort}` : ""}/mcp/`;
}

export function isLoopbackMcpUrl(value: string): boolean {
  return normalizeKnowLoomMcpUrl(value) !== null;
}

export function readTenantKnowLoomEndpoint(root: string): KnowLoomResolvedEndpoint {
  const path = join(root, "knowloom", "endpoint.json");
  try {
    if (lstatSync(join(root, "knowloom")).isSymbolicLink()) return { url: "", token: null };
    if (lstatSync(path).isSymbolicLink()) return { url: "", token: null };
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(payload) || payload.schema !== KNOWLOOM_ENDPOINT_SCHEMA) return { url: "", token: null };
    const url = String(payload.url ?? "").trim();
    const token = String(payload.token ?? "").trim();
    if (!isLoopbackMcpUrl(url) || !TOKEN_PATTERN.test(token)) return { url: "", token: null };
    return { url: url.endsWith("/") ? url : `${url}/`, token };
  } catch {
    return { url: "", token: null };
  }
}

export function resolveKnowLoomEndpoint(paths: VoxLoomPaths): KnowLoomResolvedEndpoint {
  const configured = readSettings(paths).knowloomMcpUrl.trim();
  if (configured !== "") return { url: configured, token: null };
  return readTenantKnowLoomEndpoint(paths.root);
}

const SOURCE_PATHS = (paths: VoxLoomPaths) => [
  { path: paths.root, directory: true, required: true },
  { path: join(paths.root, "settings.json"), directory: false, required: false },
  { path: join(paths.root, "knowloom"), directory: true, required: false },
  { path: join(paths.root, "knowloom", "endpoint.json"), directory: false, required: false },
  { path: join(paths.root, PROVISIONS_FILE), directory: false, required: false },
  { path: paths.credentialsFile, directory: false, required: false },
];

/** Request-local source identity, not a credential or content-derived hash.
 * Atomic replacement and in-place rewrites change the filesystem identity even
 * when URL/token bytes later return to their old values. Directory stamps also
 * fence creation/deletion of a previously absent source. They may conservatively
 * invalidate a read after an unrelated directory change; a new read can retry.
 *
 * Each source carries its own version over only the files that feed it:
 * self = settings.json + knowloom/endpoint.json, provisioned = the provisions
 * file, user = settings.json + the credentials file. `version` covers all of them.
 */
function stampVersions(paths: VoxLoomPaths): { self: string; provisioned: string; user: string; all: string } {
  const sources = SOURCE_PATHS(paths);
  const stamps = sources.map(source => {
    try {
      const stat = lstatSync(source.path, { bigint: true });
      if (stat.isSymbolicLink() || (source.directory ? !stat.isDirectory() : !stat.isFile())) {
        throw new Error("invalid connection source");
      }
      return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].map(String);
    } catch (error) {
      if (!source.required && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  // Existing files carry their own mutation stamps, and the creation or
  // removal of settings.json / knowloom/ is already visible as their own
  // null <-> full-stamp transition. Root therefore contributes identity only:
  // keeping its mtime would fence live reads whenever another Run creates a
  // sibling SQLite journal in the account root.
  stamps[0] = stamps[0]!.slice(0, 2);
  if (stamps[3] !== null) stamps[2] = stamps[2]!.slice(0, 2);
  return {
    self: JSON.stringify(stamps.slice(0, 4)),
    provisioned: JSON.stringify([stamps[0], stamps[4]]),
    user: JSON.stringify([stamps[0], stamps[1], stamps[5]]),
    all: JSON.stringify(stamps),
  };
}

function sharedKnowledgeSources(root: string): SharedVoxLoomProvisions["knowledge"] {
  try { return readSharedProvisionsRoot(root).knowledge; }
  catch {
    // Platform provisions contain upstream model credentials and KB distribution
    // rules, not tenant-scoped KB endpoints. Validate them without treating the
    // distribution rules as a grant to this owner. Malformed files still fail.
    readProvisionsRoot(root);
    return [];
  }
}

function fileStamp(path: string): string[] | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("invalid connection source");
    return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].map(String);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface KnowLoomScopeSourceOptions {
  /** Also include shares whose audience is this group installation (platform-audience shares are always included). */
  installationId?: string;
  /** Include every installation-audience share, each marked with its installation. For a scope server, which then admits it
   * only to grants whose own `installationId` matches. Direct callers (briefs, answers) pass `installationId` instead. */
  allInstallationShares?: boolean;
  /** Current process-local provisioner authority. Tenant provisions are only a credential cache and never supply p: by default. */
  entitlements?: () => readonly SharedKnowledgeProvision[];
}

/** K1: one `s:<shareId>` source per active KnowledgeShare held in this process's CredentialStore. Only the platform
 * root store carries `knowledge-share:*` documents, so account tenants resolve none. The URL is the owner tenant's own
 * loopback KnowLoom (`<root>/users/<owner>/knowloom/endpoint.json`, as the provisioner targets it); the bearer is the
 * share's allowlisted token, never the owner's root token. Withdrawal deletes the document, so the source vanishes and
 * its version (credentials file + owner endpoint stamps) changes. */
function shareSources(paths: VoxLoomPaths, credentials: CredentialStore, options: KnowLoomScopeSourceOptions, sources: Map<string, KnowLoomScopeSource>): void {
  for (const [shareId, share] of credentials.listKnowledgeShares()) {
    if (share.audience.kind === "installation" && share.audience.installationId !== options.installationId && options.allInstallationShares !== true) continue;
    const ownerRoot = join(paths.root, "users", share.ownerAccountId);
    const endpoint = readTenantKnowLoomEndpoint(ownerRoot);
    if (endpoint.url === "") continue;
    sources.set(`s:${shareId}`, {
      kind: "shared", label: share.label === "" ? shareId : share.label, url: endpoint.url, token: share.token, kbIds: [...share.kbIds],
      ...(share.audience.kind === "installation" ? { audienceInstallationId: share.audience.installationId } : {}),
      version: JSON.stringify([fileStamp(paths.credentialsFile), fileStamp(join(ownerRoot, "knowloom", "endpoint.json")), share.kbIds]),
    });
  }
}

export function resolveKnowLoomScopeSources(paths: VoxLoomPaths, credentials: CredentialStore, options: KnowLoomScopeSourceOptions = {}): KnowLoomScopeSources {
  try {
    // Bounded re-read if a credential/settings file rotated mid-snapshot; never weakens cross-call ABA detection.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = stampVersions(paths);
      const endpoint = resolveKnowLoomEndpoint(paths);
      const self = endpoint.url === "" ? null : { url: endpoint.url, token: endpoint.token, version: before.self };
      const sources = new Map<string, KnowLoomScopeSource>();
      // Preserve the existing file validation/versioning semantics, but never turn
      // these distributable tenant bytes into authorization on their own.
      sharedKnowledgeSources(paths.root);
      for (const entry of options.entitlements?.() ?? []) {
        sources.set(`p:${entry.knowledgeId}`, {
          kind: "provisioned", label: entry.label, url: entry.url, token: entry.token,
          kbIds: [...entry.kbIds], version: before.provisioned,
        });
      }
      for (const entry of resolveUserKnowledgeSources(paths, credentials)) {
        sources.set(`u:${entry.sourceId}`, {
          kind: "user", label: entry.label, url: entry.url, token: entry.token, kbIds: null, version: before.user,
        });
      }
      shareSources(paths, credentials, options, sources);
      if (stampVersions(paths).all === before.all) return { self, sources, version: before.all };
    }
    throw new Error("connection source changed");
  } catch {
    throw new Error("Knowledge connection unavailable");
  }
}

export function resolveKnowLoomScopeConnection(
  paths: VoxLoomPaths,
): KnowLoomResolvedEndpoint & { version: string } {
  try {
    const before = stampVersions(paths);
    const connection = resolveKnowLoomEndpoint(paths);
    if (stampVersions(paths).self !== before.self) throw new Error("connection source changed");
    return { ...connection, version: before.self };
  } catch {
    throw new Error("Knowledge connection unavailable");
  }
}
