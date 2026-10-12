import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { sealedSecret } from "../config/shell-secrets.ts";

export interface CredentialValue {
  value: string;
  generation: number;
}

interface CredentialDocument {
  schemaVersion: 1;
  values: Record<string, CredentialValue>;
}

const LOCK_TIMEOUT_MS = 10_000;

function withCredentialLock<T>(path: string, operation: () => T): T {
  const lockPath = `${path}.mutex.sqlite`;
  try {
    writeFileSync(lockPath, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(lockPath, 0o600);
  const mutex = new Database(lockPath, { create: true });
  try {
    mutex.exec(`PRAGMA busy_timeout = ${LOCK_TIMEOUT_MS}`);
    return mutex.transaction(operation).exclusive();
  } finally {
    mutex.close();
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

export const KNOWLEDGE_SOURCE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/u;

function knowledgeSourceRef(sourceId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(sourceId)) {
    throw new Error("knowledge source id is invalid");
  }
  return `knowledge-source:${sourceId}`;
}

export const MCP_TOKEN_PATTERN = /^[\x21-\x7e]{8,8192}$/u;

export type McpCredential =
  | { kind: "bearer"; accessToken: string }
  | {
    kind: "oauth";
    accessToken: string;
    refreshToken?: string | undefined;
    /** Epoch milliseconds. */
    expiresAt?: number | undefined;
    tokenType?: string | undefined;
  };

/** The access token of a stored bearer credential value, or null. */
function bearerToken(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && (parsed as { kind?: unknown }).kind === "bearer"
      && typeof (parsed as { accessToken?: unknown }).accessToken === "string"
      ? (parsed as { accessToken: string }).accessToken
      : null;
  } catch {
    return null;
  }
}

function mcpRef(serverId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(serverId)) throw new Error("MCP server id is invalid");
  return `mcp:${serverId}`;
}

/** Validate and normalize a credential; throws a message that never contains the token. */
export function parseMcpCredential(value: unknown): McpCredential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("MCP credential is invalid");
  const record = value as Record<string, unknown>;
  const token = (candidate: unknown, label: string): string => {
    const text = typeof candidate === "string" ? candidate.trim() : "";
    if (!MCP_TOKEN_PATTERN.test(text)) throw new Error(`MCP ${label} is invalid`);
    return text;
  };
  const accessToken = token(record.accessToken, "access token");
  if (record.kind === "bearer") return { kind: "bearer", accessToken };
  if (record.kind !== "oauth") throw new Error("MCP credential kind is invalid");
  const credential: McpCredential = { kind: "oauth", accessToken };
  if (record.refreshToken !== undefined) credential.refreshToken = token(record.refreshToken, "refresh token");
  if (record.expiresAt !== undefined) {
    if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt) || record.expiresAt <= 0) {
      throw new Error("MCP credential expiry is invalid");
    }
    credential.expiresAt = Math.trunc(record.expiresAt);
  }
  if (record.tokenType !== undefined) {
    if (typeof record.tokenType !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/u.test(record.tokenType)) {
      throw new Error("MCP credential token type is invalid");
    }
    credential.tokenType = record.tokenType;
  }
  return credential;
}

export const A2A_TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/u;

function a2aRef(ref: string): string {
  if (!/^[A-Za-z0-9_.-]{1,128}\/[A-Za-z0-9_.-]{1,128}$/u.test(ref)) {
    throw new Error("a2a token ref is invalid");
  }
  return `a2a:${ref}`;
}

const CLI_SESSION_PREFIX = "cli-session:";

/** Key family for `voxloom my` sessions: one entry per canonical service origin. */
function cliSessionRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("cli session origin is invalid");
  return `${CLI_SESSION_PREFIX}${createHash("sha256").update(origin).digest("hex")}`;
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
    return this.putDingTalkSecretAndCommit(ref, secret, (generation) => generation);
  }

  /**
   * Hold the cross-process credential mutex from snapshot through replacement
   * and synchronous commit, restoring the snapshot under the same lock if
   * commit throws. No other writer can observe a failed put as its predecessor.
   *
   * Lock order is credential mutex, then registry transaction. The callback
   * must not write credentials or run inside an existing registry transaction,
   * and must contain only the commit (not presentation or other fallible work
   * after it). This is exception rollback, not cross-file crash atomicity.
   */
  putDingTalkSecretAndCommit<T>(
    ref: string,
    secret: string,
    commit: (generation: number) => T & (T extends PromiseLike<unknown> ? never : unknown),
  ): T {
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
      const previous = document.values[normalizedRef];
      const generation = (previous?.generation ?? 0) + 1;
      document.values[normalizedRef] = { value: normalizedSecret, generation };
      this.writeDocument(document);
      try {
        return commit(generation);
      } catch (error) {
        if (previous === undefined) delete document.values[normalizedRef];
        else document.values[normalizedRef] = previous;
        this.writeDocument(document);
        throw error;
      }
    });
  }

  deleteDingTalkSecret(ref: string): void {
    const normalizedRef = ref.trim();
    if (!normalizedRef || normalizedRef.length > 512) {
      throw new Error("credential reference is invalid");
    }
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(normalizedRef in document.values)) return;
      delete document.values[normalizedRef];
      this.writeDocument(document);
    });
  }

  /** Per-source KB MCP bearer tokens live under `knowledge-source:<sourceId>`. */
  putKnowledgeSourceToken(sourceId: string, token: string): number {
    const ref = knowledgeSourceRef(sourceId);
    const normalized = token.trim();
    if (!KNOWLEDGE_SOURCE_TOKEN_PATTERN.test(normalized)) {
      throw new Error("knowledge source token is invalid");
    }
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[ref]?.generation ?? 0) + 1;
      document.values[ref] = { value: normalized, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  /**
   * The bearer token of a knowledge source: the `mcp:<id>` bearer credential (the current home, since knowledge
   * sources are generic MCP servers with the `knowloom` profile), else a legacy `knowledge-source:<id>` token.
   * Read-only: use `getMcpCredential` to also move a legacy token.
   */
  getKnowledgeSourceToken(sourceId: string): string | null {
    const values = this.read().values;
    const modern = bearerToken(values[mcpRef(sourceId)]?.value);
    return modern ?? values[knowledgeSourceRef(sourceId)]?.value ?? null;
  }

  deleteKnowledgeSourceToken(sourceId: string): void {
    const ref = knowledgeSourceRef(sourceId);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(ref in document.values)) return;
      delete document.values[ref];
      this.writeDocument(document);
    });
  }

  /** Generic MCP server credentials (JSON, see McpCredential) live under `mcp:<serverId>`. */
  putMcpCredential(serverId: string, credential: McpCredential): number {
    const ref = mcpRef(serverId);
    const value = JSON.stringify(parseMcpCredential(credential));
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[ref]?.generation ?? 0) + 1;
      document.values[ref] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  /**
   * null when none is stored; a stored but malformed credential also reads as null (callers re-authenticate).
   * A legacy `knowledge-source:<id>` token is moved to `mcp:<id>` (as a bearer credential) on first access.
   */
  getMcpCredential(serverId: string): McpCredential | null {
    const ref = mcpRef(serverId);
    const raw = this.read().values[ref]?.value ?? this.#adoptLegacyKnowledgeToken(serverId);
    if (raw === undefined) return null;
    try {
      return parseMcpCredential(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  /** Also drops a not-yet-moved legacy `knowledge-source:<id>` token of the same id. */
  deleteMcpCredential(serverId: string): void {
    const ref = mcpRef(serverId);
    const legacy = knowledgeSourceRef(serverId);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(ref in document.values) && !(legacy in document.values)) return;
      delete document.values[ref];
      delete document.values[legacy];
      this.writeDocument(document);
    });
  }

  /** Move `knowledge-source:<id>` to `mcp:<id>`; returns the stored value, or undefined when there is nothing to move. */
  #adoptLegacyKnowledgeToken(serverId: string): string | undefined {
    const ref = mcpRef(serverId);
    const legacyRef = knowledgeSourceRef(serverId);
    if (this.read().values[legacyRef] === undefined) return undefined;
    const bearer = (token: string) => JSON.stringify({ kind: "bearer", accessToken: token });
    try {
      return withCredentialLock(this.path, () => {
        const document = this.read();
        const existing = document.values[ref]?.value;
        if (existing !== undefined) return existing;
        const legacy = document.values[legacyRef];
        if (legacy === undefined) return undefined;
        const value = bearer(legacy.value);
        document.values[ref] = { value, generation: legacy.generation };
        delete document.values[legacyRef];
        this.writeDocument(document);
        return value;
      });
    } catch {
      // A read-only credentials file still serves the legacy token; the move happens on the next writable access.
      const legacy = this.read().values[legacyRef];
      return legacy === undefined ? undefined : bearer(legacy.value);
    }
  }

  /** External A2A Agent bearer tokens live under `a2a:<ownerAccountId>/<agentId>`. */
  putA2aToken(ref: string, token: string): number {
    const key = a2aRef(ref);
    const normalized = token.trim();
    if (!A2A_TOKEN_PATTERN.test(normalized)) throw new Error("a2a token is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value: normalized, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getA2aToken(ref: string): string | null {
    return this.read().values[a2aRef(ref)]?.value ?? null;
  }

  deleteA2aToken(ref: string): void {
    const key = a2aRef(ref);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** `voxloom my` session JSON (secret = session cookie value) under `cli-session:<sha256(origin)>`; returns the generation. */
  putCliSession(origin: string, value: string): number {
    const key = cliSessionRef(origin);
    if (value.trim() === "" || value.length > 16_384) throw new Error("cli session is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getCliSession(origin: string): string | null {
    return this.read().values[cliSessionRef(origin)]?.value ?? null;
  }

  deleteCliSession(origin: string): void {
    const key = cliSessionRef(origin);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Raw JSON values of every stored CLI session (callers parse and validate). */
  listCliSessions(): string[] {
    return Object.entries(this.read().values)
      .filter(([key]) => key.startsWith(CLI_SESSION_PREFIX))
      .map(([, item]) => item.value);
  }

  private writeDocument(document: CredentialDocument): void {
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
      ...Object.values(this.read().values).flatMap((item) => [item.value.trim(), ...structuredSecretFields(item.value)]),
      readInjectedDingTalkSecret() ?? "",
      readInjectedFeishuSecret() ?? "",
      readInjectedPzoneToken() ?? "",
      readInjectedQcaPat() ?? "",
      readInjectedBraveApiKey() ?? "",
      readInjectedExaApiKey() ?? "",
    ].filter(Boolean))];
  }
}

/**
 * Structured credential documents (for example robot webhooks stored as
 * {"schemaVersion":1,"accessToken":…,"secret":…}) must redact each secret
 * field individually: the raw token never appears as the whole document.
 */
function structuredSecretFields(value: string): string[] {
  const text = value.trim();
  if (!text.startsWith("{")) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    // accessToken / refreshToken / any *_token / *Token field and "secret".
    return Object.entries(parsed as Record<string, unknown>)
      .filter(([key]) => key === "secret" || /(?:_token|Token)$/u.test(key))
      .map(([, item]) => item)
      .filter((item): item is string => typeof item === "string" && item.trim().length >= 4)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

export function readInjectedDingTalkSecret(): string | null {
  const value = sealedSecret("VOXLOOM_DINGTALK_CLIENT_SECRET")?.trim();
  return value ? value : null;
}

export function readInjectedFeishuSecret(): string | null {
  const value = sealedSecret("VOXLOOM_FEISHU_CLIENT_SECRET")?.trim();
  return value ? value : null;
}

export function readInjectedPzoneToken(): string | null {
  const value = sealedSecret("VOXLOOM_PZONE_BOT_TOKEN")?.trim();
  return value ? value : null;
}

export function readInjectedQcaPat(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = sealedSecret("VOXLOOM_QCA_PAT", environment)?.trim();
  return value ? value : null;
}

export function readInjectedBraveApiKey(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = sealedSecret("VOXLOOM_BRAVE_API_KEY", environment)?.trim();
  return value ? value : null;
}

export function readInjectedExaApiKey(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const value = sealedSecret("VOXLOOM_EXA_API_KEY", environment)?.trim();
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
