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
export const DEFAULT_CODING_BRIEF_TIMEOUT_MS = 30_000;
export const DEFAULT_CODING_BRIEF_SETTLEMENT_MARGIN_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_INBOX = 4;
export const MAX_CONCURRENT_INBOX = 32;

const settingsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    knowloomMcpUrl: z
      .string()
      .trim()
      .max(2_000)
      .default(DEFAULT_KNOWLOOM_MCP_URL),
    codingBriefTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(DEFAULT_CODING_BRIEF_TIMEOUT_MS),
    codingBriefSettlementMarginMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(DEFAULT_CODING_BRIEF_SETTLEMENT_MARGIN_MS),
    maxConcurrentInbox: z
      .number()
      .int()
      .min(1)
      .max(MAX_CONCURRENT_INBOX)
      .default(DEFAULT_MAX_CONCURRENT_INBOX),
    webAccessEnabled: z.boolean().default(false),
  })
  .strict();

export type VoxLoomSettings = z.output<typeof settingsSchema>;

function settingsPath(paths: VoxLoomPaths): string {
  return join(paths.root, "settings.json");
}

function requireLoopbackHttpUrl(value: string): string {
  const normalized = value.trim();
  if (normalized === "") return "";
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
  patch: {
    knowloomMcpUrl?: string | undefined;
    codingBriefTimeoutMs?: number | undefined;
    codingBriefSettlementMarginMs?: number | undefined;
    maxConcurrentInbox?: number | undefined;
    webAccessEnabled?: boolean | undefined;
  },
): VoxLoomSettings {
  const current = readSettings(paths);
  const next: VoxLoomSettings = { ...current };
  if (patch.knowloomMcpUrl !== undefined) {
    next.knowloomMcpUrl = requireLoopbackHttpUrl(patch.knowloomMcpUrl);
  }
  if (patch.codingBriefTimeoutMs !== undefined) {
    next.codingBriefTimeoutMs = patch.codingBriefTimeoutMs;
  }
  if (patch.codingBriefSettlementMarginMs !== undefined) {
    next.codingBriefSettlementMarginMs = patch.codingBriefSettlementMarginMs;
  }
  if (patch.maxConcurrentInbox !== undefined) {
    next.maxConcurrentInbox = patch.maxConcurrentInbox;
  }
  if (patch.webAccessEnabled !== undefined) {
    next.webAccessEnabled = patch.webAccessEnabled;
  }
  const validated = settingsSchema.parse(next);
  const path = settingsPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return validated;
}
