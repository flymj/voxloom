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
