import { dlopen, FFIType, toArrayBuffer, type Pointer } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { VoxLoomPaths } from "./paths.ts";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";

export interface AccountIntegrationSettingsPatch {
  qcaEndpoint?: string;
  qcaToken?: string;
  exaApiKey?: string;
  braveApiKey?: string;
}

export interface AccountIntegrationSettingsDTO {
  qcaEndpoint: string;
  qcaTokenConfigured: boolean;
  exaApiKeyConfigured: boolean;
  braveApiKeyConfigured: boolean;
}

// Also used to fingerprint exactly the whitelist prepared for spawn.
export const ACCOUNT_INTEGRATION_ENVIRONMENT = Object.freeze({
  qcaEndpoint: "VOXLOOM_QCA_ENDPOINT",
  qcaToken: "VOXLOOM_QCA_PAT",
  exaApiKey: "VOXLOOM_EXA_API_KEY",
  braveApiKey: "VOXLOOM_BRAVE_API_KEY",
} as const);
const KEYS = Object.keys(ACCOUNT_INTEGRATION_ENVIRONMENT) as Array<keyof AccountIntegrationSettingsPatch>;
const FILE = "integrations.json";
const MAX_BYTES = 64 * 1024;
function invalid(): never { throw new Error("Invalid account integration settings"); }

// Node has no openat/renameat. Descriptor-relative operations are necessary here:
// checking ancestors then opening an absolute path leaves a symlink-swap race.
// Keep this native surface private and limited to one fixed account-local file.
function nativeFilesystem() {
  if (process.platform !== "darwin" && process.platform !== "linux") invalid();
  const errnoName = process.platform === "darwin" ? "__error" : "__errno_location";
  return dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    // Darwin's public openat is variadic (different arm64 ABI); the syscall
    // entry takes the creation mode as a fixed fourth argument.
    [process.platform === "darwin" ? "__openat" : "openat"]: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    renameat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring], returns: FFIType.i32 },
    unlinkat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
    [errnoName]: { args: [], returns: FFIType.ptr },
  });
}
let native: ReturnType<typeof nativeFilesystem> | undefined;
function filesystem() { return (native ??= nativeFilesystem()).symbols; }
function cstring(value: string) { return Buffer.from(`${value}\0`); }
function openAt(directory: number, name: string, flags: number, missing = false): number | null {
  const api = filesystem();
  const fd = api[process.platform === "darwin" ? "__openat" : "openat"]!(directory, cstring(name), flags | constants.O_NOFOLLOW |
    (process.platform === "darwin" ? 0x1000000 : 0x80000), 0o600) as number; // O_CLOEXEC
  if (fd >= 0) return fd;
  const pointer = api[process.platform === "darwin" ? "__error" : "__errno_location"]!();
  const errno = new Int32Array(toArrayBuffer(pointer as Pointer, 0, 4))[0];
  if (missing && errno === 2) return null; // ENOENT only; dangling symlinks fail NOFOLLOW.
  return invalid();
}

function withRoot<T>(root: string, operation: (directory: number) => T): T {
  let directory: number | undefined;
  try {
    if (!isAbsolute(root) || resolve(root) !== root || /[\\\u0000-\u001f\u007f]/u.test(root)) invalid();
    if (process.platform === "darwin") {
      // O_NOFOLLOW_ANY rejects symlinks in every component atomically, without
      // opening platform-root ancestors that the personal sandbox denies.
      // Darwin rejects combining O_NOFOLLOW_ANY with O_NOFOLLOW.
      directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | 0x20000000);
    } else {
      directory = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      for (const part of root.slice(1).split("/").filter(Boolean)) {
        const next: number = openAt(directory, part, constants.O_RDONLY | constants.O_DIRECTORY)!;
        closeSync(directory);
        directory = next;
      }
    }
    if (!fstatSync(directory).isDirectory() || realpathSync(root) !== root) invalid();
    return operation(directory);
  } catch {
    return invalid();
  } finally {
    if (directory !== undefined) closeSync(directory);
  }
}

function validate(value: unknown): AccountIntegrationSettingsPatch {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !KEYS.includes(key as typeof KEYS[number]))) invalid();
  const result: AccountIntegrationSettingsPatch = {};
  for (const key of KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    const raw: unknown = descriptor.value;
    if (typeof raw !== "string" || raw.length > 8192 || Buffer.byteLength(raw) > 8192 || /[\u0000-\u001f\u007f]/u.test(raw)) invalid();
    let text = raw.trim();
    if (key === "qcaEndpoint" && text !== "") {
      const url = new URL(text);
      if (url.protocol !== "https:" || url.username || url.password || text.includes("?") || text.includes("#")) invalid();
      text = `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
    }
    result[key] = text;
  }
  return result;
}

function normalized(settings: AccountIntegrationSettingsPatch): AccountIntegrationSettingsPatch {
  return Object.fromEntries(KEYS.filter(key => settings[key]).map(key => [key, settings[key]]));
}

function readFrom(directory: number): AccountIntegrationSettingsPatch {
  const fd = openAt(directory, FILE, constants.O_RDONLY | constants.O_NONBLOCK, true);
  if (fd === null) return {};
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES) invalid();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (length > MAX_BYTES || after.nlink !== 1 || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) invalid();
    return normalized(validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)))));
  } finally { closeSync(fd); }
}

function present(settings: AccountIntegrationSettingsPatch): AccountIntegrationSettingsDTO {
  return { qcaEndpoint: settings.qcaEndpoint ?? "", qcaTokenConfigured: Boolean(settings.qcaToken), exaApiKeyConfigured: Boolean(settings.exaApiKey), braveApiKeyConfigured: Boolean(settings.braveApiKey) };
}

export function readAccountIntegrationSettings(paths: VoxLoomPaths): AccountIntegrationSettingsDTO {
  return withRoot(paths.root, directory => present(readFrom(directory)));
}

export function writeAccountIntegrationSettings(paths: VoxLoomPaths, patch: AccountIntegrationSettingsPatch): AccountIntegrationSettingsDTO {
  return withRoot(paths.root, directory => {
    const settings = normalized(validate({ ...readFrom(directory), ...validate(patch) }));
    const bytes = Buffer.from(`${JSON.stringify(settings)}\n`);
    if (bytes.length > MAX_BYTES) invalid();
    const temporary = `.integrations-${randomUUID()}.tmp`;
    let fd: number | null = null;
    try {
      fd = openAt(directory, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      fchmodSync(fd!, 0o600);
      writeFileSync(fd!, bytes);
      bestEffortFsync(fd!);
      // Both operands stay pinned to the same directory if an ancestor moves.
      if (filesystem().renameat(directory, cstring(temporary), directory, cstring(FILE)) !== 0) invalid();
      bestEffortFsync(directory);
      return present(settings);
    } finally {
      if (fd !== null) {
        closeSync(fd);
        filesystem().unlinkat(directory, cstring(temporary), 0);
      }
    }
  });
}

export function accountIntegrationEnvironment(root: string): Record<string, string> {
  return withRoot(root, directory => {
    const settings = readFrom(directory);
    return Object.fromEntries(KEYS.flatMap(key => settings[key] ? [[ACCOUNT_INTEGRATION_ENVIRONMENT[key], settings[key]!]] : []));
  });
}

export function accountIntegrationDigest(root: string): string {
  return withRoot(root, directory => createHash("sha256").update(JSON.stringify(readFrom(directory))).digest("hex"));
}
