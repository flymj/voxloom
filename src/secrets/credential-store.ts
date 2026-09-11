import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

interface CredentialValue {
  value: string;
  generation: number;
}

interface CredentialDocument {
  schemaVersion: 1;
  values: Record<string, CredentialValue>;
}

const LOCK_WAIT_MS = 10;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const lockWaiter = new Int32Array(new SharedArrayBuffer(4));

interface LockOwner {
  pid: number;
  nonce: string;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "";
}

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8")) as
      | Partial<LockOwner>
      | null;
    return parsed !== null &&
      Number.isSafeInteger(parsed.pid) &&
      Number(parsed.pid) > 0 &&
      typeof parsed.nonce === "string" &&
      parsed.nonce !== ""
      ? { pid: Number(parsed.pid), nonce: parsed.nonce }
      : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function removeAbandonedLock(lockPath: string): boolean {
  const owner = readLockOwner(lockPath);
  if (owner !== null && processIsAlive(owner.pid)) return false;
  if (owner === null) {
    try {
      if (Date.now() - statSync(lockPath).mtimeMs <= STALE_LOCK_MS) return false;
    } catch (error) {
      return errorCode(error) === "ENOENT";
    }
  }
  try {
    if (owner !== null) unlinkSync(join(lockPath, "owner.json"));
    rmdirSync(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    return false;
  }
}

function releaseOwnedLock(lockPath: string, expected: LockOwner): void {
  const owner = readLockOwner(lockPath);
  if (owner?.pid !== expected.pid || owner.nonce !== expected.nonce) return;
  try {
    unlinkSync(join(lockPath, "owner.json"));
    rmdirSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function createOwnedLock(lockPath: string, owner: LockOwner): boolean {
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify(owner), {
      encoding: "utf8",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    try {
      rmdirSync(lockPath);
    } catch {
      // Preserve the owner-file creation failure as the actionable error.
    }
    throw error;
  }
}

function withCredentialLock<T>(path: string, operation: () => T): T {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const owner = { pid: process.pid, nonce: crypto.randomUUID() };
  while (true) {
    if (createOwnedLock(lockPath, owner)) break;
    if (removeAbandonedLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for the credential store lock");
    }
    Atomics.wait(lockWaiter, 0, 0, LOCK_WAIT_MS);
  }
  try {
    return operation();
  } finally {
    releaseOwnedLock(lockPath, owner);
  }
}

function emptyDocument(): CredentialDocument {
  return { schemaVersion: 1, values: {} };
}

function parseDocument(text: string): CredentialDocument {
  const value = JSON.parse(text) as unknown;
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    typeof (value as { values?: unknown }).values !== "object" ||
    (value as { values?: unknown }).values === null
  ) {
    throw new Error("unsupported VoxLoom credential document");
  }

  const values: Record<string, CredentialValue> = {};
  for (const [key, candidate] of Object.entries(
    (value as { values: Record<string, unknown> }).values,
  )) {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      typeof (candidate as { value?: unknown }).value !== "string" ||
      !Number.isInteger((candidate as { generation?: unknown }).generation) ||
      Number((candidate as { generation: number }).generation) < 1
    ) {
      throw new Error(`invalid credential entry ${key}`);
    }
    values[key] = {
      value: (candidate as { value: string }).value,
      generation: (candidate as { generation: number }).generation,
    };
  }
  return { schemaVersion: 1, values };
}

export class CredentialStore {
  private constructor(private readonly path: string) {}

  static open(path: string): CredentialStore {
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    if (existsSync(path)) chmodSync(path, 0o600);
    return new CredentialStore(path);
  }

  private read(): CredentialDocument {
    return existsSync(this.path)
      ? parseDocument(readFileSync(this.path, "utf8"))
      : emptyDocument();
  }

  putDingTalkSecret(ref: string, secret: string): number {
    const normalizedRef = ref.trim();
    const normalizedSecret = secret.trim();
    if (!normalizedRef || normalizedRef.length > 512) {
      throw new Error("credential reference is invalid");
    }
    if (!normalizedSecret || normalizedSecret.length > 16_384) {
      throw new Error("DingTalk ClientSecret is invalid");
    }

    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[normalizedRef]?.generation ?? 0) + 1;
      document.values[normalizedRef] = { value: normalizedSecret, generation };

      const temporaryPath = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        writeFileSync(temporaryPath, JSON.stringify(document), {
          encoding: "utf8",
          mode: 0o600,
        });
        chmodSync(temporaryPath, 0o600);
        renameSync(temporaryPath, this.path);
        chmodSync(this.path, 0o600);
      } catch (error) {
        if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
        throw error;
      }
      return generation;
    });
  }

  getDingTalkSecret(ref: string): CredentialValue {
    const value = this.read().values[ref];
    if (value === undefined) throw new Error(`credential ${ref} is unavailable`);
    return { ...value };
  }

  /**
   * Values that must never cross a public presentation boundary. References
   * and generations are intentionally omitted: callers only need an in-memory
   * deny-list for exact-value redaction.
   */
  redactionSecrets(): string[] {
    return [...new Set([
      ...Object.values(this.read().values).map((item) => item.value.trim()),
      readInjectedDingTalkSecret() ?? "",
      readInjectedFeishuSecret() ?? "",
      readInjectedPzoneToken() ?? "",
      readInjectedQcaPat() ?? "",
      readInjectedBraveApiKey() ?? "",
      readInjectedExaApiKey() ?? "",
    ].filter(Boolean))];
  }
}

export function readInjectedDingTalkSecret(): string | null {
  const value = process.env.VOXLOOM_DINGTALK_CLIENT_SECRET?.trim();
  return value ? value : null;
}

export function readInjectedFeishuSecret(): string | null {
  const value = process.env.VOXLOOM_FEISHU_CLIENT_SECRET?.trim();
  return value ? value : null;
}

export function readInjectedPzoneToken(): string | null {
  const value = process.env.VOXLOOM_PZONE_BOT_TOKEN?.trim();
  return value ? value : null;
}

export function readInjectedQcaPat(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = environment.VOXLOOM_QCA_PAT?.trim();
  return value ? value : null;
}

export function readInjectedBraveApiKey(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = environment.VOXLOOM_BRAVE_API_KEY?.trim();
  return value ? value : null;
}

export function readInjectedExaApiKey(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = environment.VOXLOOM_EXA_API_KEY?.trim();
  return value ? value : null;
}

export function redact(value: unknown, secrets: readonly string[]): unknown {
  const ordered = [...new Set(secrets.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );

  function visit(candidate: unknown): unknown {
    if (typeof candidate === "string") {
      return ordered.reduce(
        (text, secret) => text.split(secret).join("[REDACTED]"),
        candidate,
      );
    }
    if (Array.isArray(candidate)) return candidate.map(visit);
    if (candidate !== null && typeof candidate === "object") {
      return Object.fromEntries(
        Object.entries(candidate).map(([key, item]) => [key, visit(item)]),
      );
    }
    return candidate;
  }

  return visit(value);
}

export function redactSensitiveText(
  value: unknown,
  knownSecrets: readonly string[],
): string {
  const labels = SENSITIVE_TEXT_LABELS.map(escapeRegExp).join("|");
  return String(redact(String(value), knownSecrets))
    .replace(/\bwss?:\/\/[^\s"'<>]+/giu, "[REDACTED]")
    .replace(/\bBearer\s+[^\s,;"']+/giu, "Bearer [REDACTED]")
    .replace(
      new RegExp(`((?:${labels})["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;]+)`, "giu"),
      "$1[REDACTED]",
    )
    .replace(
      new RegExp(`\\b(${labels})\\b(?:\\s+(?:is|was))?\\s+[^\\s,;"']+`, "giu"),
      "$1 [REDACTED]",
    );
}

export const SENSITIVE_TEXT_LABELS = [
  "token",
  "secret",
  "api_key",
  "api-key",
  "api key",
  "password",
  "access_token",
  "access-token",
  "access token",
  "ticket",
  "sessionWebhook",
  "processQueryKey",
] as const;

/**
 * Return the first suffix that must be retained until a later chunk proves it
 * is not a structurally sensitive value. The labels intentionally come from
 * the same vocabulary as redactSensitiveText so streaming cannot lag behind
 * whole-message redaction.
 */
export function sensitiveStreamCandidateStart(value: string): number {
  const labels = SENSITIVE_TEXT_LABELS.map(escapeRegExp).join("|");
  const candidates = [
    value.search(new RegExp(`\\b(?:${labels})\\s*(?:[:=]\\s*(?:"[^"]*|'[^']*|[^\\s,;]*))?$`, "iu")),
    value.search(new RegExp(`\\b(?:${labels})\\b(?:\\s+(?:is|was))?\\s+[^\\s,;"']*$`, "iu")),
    value.search(/\bBearer(?:\s+[^\s,;"']*)?$/iu),
    value.search(/\bwss?:\/\/[^\s"'<>]*$/iu),
  ].filter((index) => index >= 0);

  const folded = value.toLocaleLowerCase();
  const prefixes = [...SENSITIVE_TEXT_LABELS, "bearer", "ws://", "wss://"]
    .map((item) => item.toLocaleLowerCase());
  for (const prefix of prefixes) {
    const maximum = Math.min(prefix.length, folded.length);
    for (let size = maximum; size > 0; size -= 1) {
      if (folded.endsWith(prefix.slice(0, size))) {
        candidates.push(value.length - size);
        break;
      }
    }
  }
  return candidates.length === 0 ? -1 : Math.min(...candidates);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function redactConsoleValue(
  value: unknown,
  knownSecrets: readonly string[],
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") return redactSensitiveText(value, knownSecrets);
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Error) {
    return `${value.name}: ${redactSensitiveText(value.message, knownSecrets)}`;
  }
  if (typeof value !== "object") {
    return redactSensitiveText(String(value), knownSecrets);
  }
  if (seen.has(value)) return "[Circular]";
  if (depth >= 8) return "[Object]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactConsoleValue(item, knownSecrets, seen, depth + 1),
    );
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return redactSensitiveText(String(value), knownSecrets);
  }
  return Object.fromEntries(
    entries.map(([key, item]) => [
      key,
      redactConsoleValue(item, knownSecrets, seen, depth + 1),
    ]),
  );
}

export function redactConsoleArguments(
  values: readonly unknown[],
  knownSecrets: readonly string[],
): unknown[] {
  const seen = new WeakSet<object>();
  return values.map((value) => redactConsoleValue(value, knownSecrets, seen, 0));
}

const consoleSecrets = new Set<string>();
let redactingConsoleInstalled = false;

function redactingConsoleMethod(
  sink: (...values: unknown[]) => void,
): (...values: unknown[]) => void {
  return (...values) => {
    sink(...redactConsoleArguments(values, [...consoleSecrets]));
  };
}

export function installRedactingConsole(knownSecrets: readonly string[]): void {
  for (const secret of knownSecrets) {
    if (secret !== "") consoleSecrets.add(secret);
  }
  if (redactingConsoleInstalled) return;
  redactingConsoleInstalled = true;
  console.error = redactingConsoleMethod(console.error.bind(console));
  console.warn = redactingConsoleMethod(console.warn.bind(console));
  console.info = redactingConsoleMethod(console.info.bind(console));
  console.log = redactingConsoleMethod(console.log.bind(console));
  console.debug = redactingConsoleMethod(console.debug.bind(console));
}
