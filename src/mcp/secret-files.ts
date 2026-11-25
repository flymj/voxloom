/**
 * Credential FILES of a stdio MCP server (`secretFiles: [{ name, env }]`). The owner types the content into the approval form;
 * the host keeps it at `<tenant>/mcp-secrets/<serverId>/<name>` (directory 0700, file 0600, atomic write) and, at spawn, sets the
 * env variable to that absolute path. The path is never an argument, a Change item, a log line or model-visible text: the model
 * refers to a secret file only by `name`. The directory sits beside `credentials.json`, outside every Agent workspace and home.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_SERVER_ID_PATTERN, MCP_SECRET_FILE_NAME_PATTERN } from "../config/settings.ts";

export const MCP_SECRET_FILES_DIRNAME = "mcp-secrets";
/** The most a pasted credential file may hold (bytes, UTF-8). */
export const MCP_SECRET_FILE_MAX_BYTES = 64 * 1024;

export class McpSecretFileError extends Error {
  constructor(message: string) { super(message); this.name = "McpSecretFileError"; }
}

function check(serverId: string, name?: string): void {
  if (!MCP_SERVER_ID_PATTERN.test(serverId)) throw new McpSecretFileError("MCP server id is invalid.");
  if (name !== undefined && (!MCP_SECRET_FILE_NAME_PATTERN.test(name) || /^\.+$/u.test(name))) throw new McpSecretFileError("Secret file name is invalid.");
}

/** `<root>/mcp-secrets/<serverId>`; `root` is the tenant data root (the directory of its credentials file). */
export function mcpSecretDir(root: string, serverId: string): string {
  check(serverId);
  return join(root, MCP_SECRET_FILES_DIRNAME, serverId);
}

export function mcpSecretFilePath(root: string, serverId: string, name: string): string {
  check(serverId, name);
  return join(root, MCP_SECRET_FILES_DIRNAME, serverId, name);
}

/** Writes one file atomically (0600 in a 0700 directory). The content is never echoed in an error. */
export function writeMcpSecretFile(root: string, serverId: string, name: string, content: string): void {
  check(serverId, name);
  if (content.trim() === "" || content.includes("\0") || Buffer.byteLength(content, "utf8") > MCP_SECRET_FILE_MAX_BYTES) {
    throw new McpSecretFileError(`Secret file ${name} must be 1-${MCP_SECRET_FILE_MAX_BYTES} bytes of text.`);
  }
  const top = join(root, MCP_SECRET_FILES_DIRNAME);
  const dir = mcpSecretDir(root, serverId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(top, 0o700);
  chmodSync(dir, 0o700);
  const target = join(dir, name);
  const temporary = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
  } catch {
    rmSync(temporary, { force: true });
    throw new McpSecretFileError(`Secret file ${name} could not be stored.`);
  }
}

export function mcpSecretFileExists(root: string, serverId: string, name: string): boolean {
  try { return existsSync(mcpSecretFilePath(root, serverId, name)); } catch { return false; }
}

/** sha256 of the stored content (for a fingerprint that changes on rotation), or null when absent. */
export function mcpSecretFileDigest(root: string, serverId: string, name: string): string | null {
  try { return createHash("sha256").update(readFileSync(mcpSecretFilePath(root, serverId, name))).digest("hex"); } catch { return null; }
}

/** Deletes every secret file of a server (best effort; absent is fine). */
export function removeMcpSecretDir(root: string, serverId: string): void {
  rmSync(mcpSecretDir(root, serverId), { recursive: true, force: true });
}

/**
 * The env of a server's secret files at spawn: variable name -> absolute path. Throws (naming only the secret `name`) when one is
 * missing, so a server whose file was never stored does not start with a dangling path.
 */
export function mcpSecretFileEnv(root: string, serverId: string, files: readonly { name: string; env: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    if (!mcpSecretFileExists(root, serverId, file.name)) throw new McpSecretFileError(`Secret file ${file.name} is not stored; rotate this server's credentials to provide it.`);
    out[file.env] = mcpSecretFilePath(root, serverId, file.name);
  }
  return out;
}
