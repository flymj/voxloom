import { readFileSync } from "node:fs";
import { join } from "node:path";

declare const VOXLOOM_VERSION: string;
declare const VOXLOOM_SOURCE_REVISION: string;
declare const VOXLOOM_SOURCE_DIRTY: boolean;
declare const VOXLOOM_RUNTIME_SOURCE_REVISION: string;
declare const VOXLOOM_RUNTIME_SOURCE_DIRTY: boolean;
declare const VOXLOOM_BINARY_MODE: string;

function packageJsonVersion(): string {
  try {
    const parsed = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
    ) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim() !== "") {
      return parsed.version.trim();
    }
  } catch {
    // Compiled binaries stamp VOXLOOM_VERSION; this is the source fallback.
  }
  return "0.1.1";
}

export const BUILD_INFO = Object.freeze({
  version: typeof VOXLOOM_VERSION === "string" ? VOXLOOM_VERSION : packageJsonVersion(),
  dingtalkStreamVersion: "2.1.7-beta.1",
  // Outbound OpenAPI calls are direct REST over the IPv4-pinned transport;
  // no @alicloud SDK ships anymore.
  dingtalkOpenApiVersion: "direct-rest",
  voxloomSourceRevision:
    typeof VOXLOOM_SOURCE_REVISION === "string"
      ? VOXLOOM_SOURCE_REVISION
      : "development",
  voxloomSourceDirty:
    typeof VOXLOOM_SOURCE_DIRTY === "boolean" ? VOXLOOM_SOURCE_DIRTY : true,
  runtimeSourceRevision:
    typeof VOXLOOM_RUNTIME_SOURCE_REVISION === "string"
      ? VOXLOOM_RUNTIME_SOURCE_REVISION
      : "development",
  runtimeSourceDirty:
    typeof VOXLOOM_RUNTIME_SOURCE_DIRTY === "boolean"
      ? VOXLOOM_RUNTIME_SOURCE_DIRTY
      : true,
  binaryMode:
    typeof VOXLOOM_BINARY_MODE === "string"
      ? VOXLOOM_BINARY_MODE
      : "source",
});
