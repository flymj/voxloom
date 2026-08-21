import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import type { VoxLoomPaths } from "./paths.ts";

export const DEFAULT_KNOWLOOM_MCP_URL = "http://127.0.0.1:8100/mcp/";

const settingsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    knowloomMcpUrl: z
      .string()
      .trim()
      .max(2_000)
      .default(DEFAULT_KNOWLOOM_MCP_URL),
  })
  .strict();

export type VoxLoomSettings = z.output<typeof settingsSchema>;

function settingsPath(paths: VoxLoomPaths): string {
  return join(paths.root, "settings.json");
}

function requireLoopbackHttpUrl(value: string): string {
  const normalized = value.trim();
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("KnowLoom MCP endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("KnowLoom MCP endpoint must use http or https");
  }
  return normalized;
}

export function readSettings(paths: VoxLoomPaths): VoxLoomSettings {
  const path = settingsPath(paths);
  if (!existsSync(path)) return settingsSchema.parse({});
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("VoxLoom settings file is invalid JSON");
  }
  const parsed = settingsSchema.safeParse(payload);
  if (!parsed.success) throw new Error("VoxLoom settings file is invalid");
  return parsed.data;
}

export function writeSettings(
  paths: VoxLoomPaths,
  patch: { knowloomMcpUrl?: string | undefined },
): VoxLoomSettings {
  const current = readSettings(paths);
  const next: VoxLoomSettings = { ...current };
  if (patch.knowloomMcpUrl !== undefined) {
    next.knowloomMcpUrl = requireLoopbackHttpUrl(patch.knowloomMcpUrl);
  }
  const path = settingsPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return next;
}
