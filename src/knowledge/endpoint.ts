import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";

export const KNOWLOOM_ENDPOINT_SCHEMA = "voxloom.knowloom.endpoint.v1";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export interface KnowLoomResolvedEndpoint {
  url: string;
  token: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isLoopbackMcpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return false;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false;
  return url.pathname === "/mcp" || url.pathname === "/mcp/";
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

/** Request-local source identity, not a credential or content-derived hash.
 * Atomic replacement and in-place rewrites change the filesystem identity even
 * when URL/token bytes later return to their old values. Directory stamps also
 * fence creation/deletion of a previously absent source. They may conservatively
 * invalidate a read after an unrelated directory change; a new read can retry.
 */
export function resolveKnowLoomScopeConnection(
  paths: VoxLoomPaths,
): KnowLoomResolvedEndpoint & { version: string } {
  const sources = [
    { path: paths.root, directory: true, required: true },
    { path: join(paths.root, "settings.json"), directory: false, required: false },
    { path: join(paths.root, "knowloom"), directory: true, required: false },
    { path: join(paths.root, "knowloom", "endpoint.json"), directory: false, required: false },
  ];
  const version = () => {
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
    return JSON.stringify(stamps);
  };
  try {
    const before = version();
    const connection = resolveKnowLoomEndpoint(paths);
    if (version() !== before) throw new Error("connection source changed");
    return { ...connection, version: before };
  } catch {
    throw new Error("Knowledge connection unavailable");
  }
}
