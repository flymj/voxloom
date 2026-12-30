import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { sealedSecret } from "../config/shell-secrets.ts";

export interface CredentialValue {
  value: string;
  generation: number;
  incarnation?: string;
}

/** One active personal identity per origin; cookie and MCP are replaced together. */
export interface PersonalProfile {
  cookie: string | null;
  mcp: string | null;
}

interface CredentialDocument {
  schemaVersion: 1;
  values: Record<string, CredentialValue>;
  twinProofInitialized?: boolean;
  twinProofKey?: string;
}

const LOCK_TIMEOUT_MS = 10_000;

function ensureMode(path: string, mode: number, optional = false): void {
  let current: number;
  try {
    current = statSync(path).mode & 0o777;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (current !== mode) chmodSync(path, mode);
}

function withCredentialLock<T>(path: string, operation: () => T): T {
  const lockPath = `${path}.mutex.sqlite`;
  try {
    writeFileSync(lockPath, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  ensureMode(lockPath, 0o600);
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
      ...((candidate as { incarnation?: unknown }).incarnation === undefined ? {} : { incarnation: String((candidate as { incarnation: unknown }).incarnation) }),
    };
  }
  const doc = value as { twinProofInitialized?: unknown; twinProofKey?: unknown };
  return { schemaVersion: 1, values, ...(doc.twinProofInitialized === undefined ? {} : { twinProofInitialized: doc.twinProofInitialized as boolean }), ...(doc.twinProofKey === undefined ? {} : { twinProofKey: doc.twinProofKey as string }) };
}

export const KNOWLEDGE_SOURCE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/u;

function groupLinkRef(groupId: string): string {
  if (!/^[A-Za-z0-9_-]{26}$/u.test(groupId)) throw new Error("group id is invalid");
  return `group-link:${groupId}`;
}

function teamCodeRef(teamId: string): string {
  if (!/^tm_[A-Za-z0-9_-]{16}$/u.test(teamId)) throw new Error("team id is invalid");
  return `team-code:${teamId}`;
}

function knowledgeSourceRef(sourceId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(sourceId)) {
    throw new Error("knowledge source id is invalid");
  }
  return `knowledge-source:${sourceId}`;
}

/** A KnowledgeShare's runtime projection in the ROOT store (`knowledge-share:<shareId>`): the read token plus what
 * source resolution needs. It exists only while the share is active and never reaches a view or a log. */
export interface KnowledgeShareCredential {
  ownerAccountId: string;
  kbIds: string[];
  audience: { kind: "platform" } | { kind: "installation"; installationId: string };
  label: string;
  token: string;
}

const SHARE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SHARE_REF = "knowledge-share:";
const DINGTALK_BOT_REF = "dingtalk-bot:";
const DINGTALK_WEBHOOK_REF = "dingtalk-webhook:";
const DINGTALK_WEBHOOK_ID = /^[a-z0-9-]{8,64}$/u;

function parseKnowledgeShareCredential(raw: string): KnowledgeShareCredential | null {
  try {
    const value = JSON.parse(raw) as Partial<KnowledgeShareCredential> | null;
    if (typeof value !== "object" || value === null || typeof value.ownerAccountId !== "string" || typeof value.token !== "string"
      || !KNOWLEDGE_SOURCE_TOKEN_PATTERN.test(value.token) || typeof value.label !== "string"
      || !Array.isArray(value.kbIds) || !value.kbIds.every(id => typeof id === "string")
      || typeof value.audience !== "object" || value.audience === null) return null;
    const audience = value.audience as { kind?: unknown; installationId?: unknown };
    if (audience.kind === "platform") return { ownerAccountId: value.ownerAccountId, kbIds: [...value.kbIds], audience: { kind: "platform" }, label: value.label, token: value.token };
    if (audience.kind === "installation" && typeof audience.installationId === "string") {
      return { ownerAccountId: value.ownerAccountId, kbIds: [...value.kbIds], audience: { kind: "installation", installationId: audience.installationId }, label: value.label, token: value.token };
    }
    return null;
  } catch { return null; }
}

export const MCP_TOKEN_PATTERN = /^[\x21-\x7e]{8,8192}$/u;

/** Metadata of one stored secret header (the value itself lives in `headers`). */
export interface McpHeaderMeta {
  /** Epoch ms of the last write of this header's value; null for a document written before updatedAt existed. */
  updatedAt: number | null;
  /** Last 4 characters, only for values of at least 12 characters. */
  last4: string | null;
}

interface McpCredentialCommon {
  /** Epoch ms of the last write of the primary secret (bearer / oauth token); null for a legacy document. */
  updatedAt: number | null;
  /** Secret request headers (name -> value) stored with the credential; never in settings. Bearer and headers kinds only. */
  headers?: Record<string, string> | undefined;
  headerMeta?: Record<string, McpHeaderMeta> | undefined;
}

/**
 * One document per `mcp:<id>`. `bearer` may carry secret `headers` as well; `headers` is secret headers only (also used
 * by a bearer server whose token is not set yet); `oauth` has no secret headers.
 */
export type McpCredential =
  | (McpCredentialCommon & { kind: "bearer"; accessToken: string; last4: string | null })
  | (McpCredentialCommon & { kind: "headers"; headers: Record<string, string> })
  | (McpCredentialCommon & {
      kind: "env";
      env: Record<string, string>;
      envMeta?: Record<string, McpHeaderMeta> | undefined;
    })
  | (McpCredentialCommon & {
    kind: "oauth";
    accessToken: string;
    last4: string | null;
    refreshToken?: string | undefined;
    /** Epoch milliseconds. */
    expiresAt?: number | undefined;
    tokenType?: string | undefined;
  });

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
/** What callers store: `updatedAt`, `last4` and `headerMeta` are computed by the store. */
export type McpCredentialInput = DistributiveOmit<McpCredential, "updatedAt" | "last4" | "headerMeta" | "envMeta">
  & { updatedAt?: number | null | undefined; last4?: unknown; headerMeta?: unknown; envMeta?: unknown };

/** Last 4 characters of a secret, only when it has at least 12. */
export function secretLast4(value: string): string | null {
  return value.length >= 12 ? value.slice(-4) : null;
}

export const MCP_SECRET_HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u;
const MCP_SECRET_HEADER_VALUE_PATTERN = /^[\x21-\x7e]{1,2048}$/u;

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

/**
 * Validate and normalize a credential; throws a message that never contains the token. `updatedAt` reads back as given
 * (null when absent: legacy documents); `last4` and header meta are derived from the values.
 */
export function parseMcpCredential(value: unknown): McpCredential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("MCP credential is invalid");
  const record = value as Record<string, unknown>;
  const token = (candidate: unknown, label: string): string => {
    const text = typeof candidate === "string" ? candidate.trim() : "";
    if (!MCP_TOKEN_PATTERN.test(text)) throw new Error(`MCP ${label} is invalid`);
    return text;
  };
  const stamp = (candidate: unknown): number | null =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? Math.trunc(candidate) : null;
  const updatedAt = stamp(record.updatedAt);
  let headers: Record<string, string> | undefined;
  let headerMeta: Record<string, McpHeaderMeta> | undefined;
  if (record.headers !== undefined) {
    if (typeof record.headers !== "object" || record.headers === null || Array.isArray(record.headers)) throw new Error("MCP secret headers are invalid");
    const entries = Object.entries(record.headers as Record<string, unknown>);
    if (entries.length > 8) throw new Error("MCP secret headers are invalid");
    const meta = typeof record.headerMeta === "object" && record.headerMeta !== null && !Array.isArray(record.headerMeta)
      ? record.headerMeta as Record<string, { updatedAt?: unknown } | null>
      : {};
    headers = {};
    headerMeta = {};
    for (const [name, raw] of entries) {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (!MCP_SECRET_HEADER_NAME_PATTERN.test(name) || !MCP_SECRET_HEADER_VALUE_PATTERN.test(text)) throw new Error("MCP secret header is invalid");
      headers[name] = text;
      headerMeta[name] = { updatedAt: stamp(meta[name]?.updatedAt) ?? updatedAt, last4: secretLast4(text) };
    }
    if (Object.keys(headers).length === 0) { headers = undefined; headerMeta = undefined; }
  }
  const extra = headers === undefined ? {} : { headers, headerMeta };
  if (record.kind === "headers") {
    if (headers === undefined) throw new Error("MCP secret headers are invalid");
    return { kind: "headers", updatedAt, headers, headerMeta };
  }
  if (record.kind === "env") {
    if (headers !== undefined || typeof record.env !== "object" || record.env === null || Array.isArray(record.env)) {
      throw new Error("MCP secret env is invalid");
    }
    const entries = Object.entries(record.env as Record<string, unknown>);
    if (entries.length === 0 || entries.length > 8) throw new Error("MCP secret env is invalid");
    const meta = typeof record.envMeta === "object" && record.envMeta !== null && !Array.isArray(record.envMeta)
      ? record.envMeta as Record<string, { updatedAt?: unknown } | null>
      : {};
    const env: Record<string, string> = {};
    const envMeta: Record<string, McpHeaderMeta> = {};
    for (const [name, raw] of entries) {
      const text = typeof raw === "string" ? raw : "";
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(name) || text === "" || text.length > 8_192 || text.includes("\0")) {
        throw new Error("MCP secret env is invalid");
      }
      env[name] = text;
      envMeta[name] = { updatedAt: stamp(meta[name]?.updatedAt) ?? updatedAt, last4: secretLast4(text) };
    }
    return { kind: "env", updatedAt, env, envMeta };
  }
  const accessToken = token(record.accessToken, "access token");
  if (record.kind === "bearer") return { kind: "bearer", accessToken, updatedAt, last4: secretLast4(accessToken), ...extra };
  if (record.kind !== "oauth") throw new Error("MCP credential kind is invalid");
  if (headers !== undefined) throw new Error("MCP credential is invalid");
  const credential: McpCredential = { kind: "oauth", accessToken, updatedAt, last4: secretLast4(accessToken) };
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
const OPERATOR_SESSION_PREFIX = "operator-session:";
const MCP_SESSION_PREFIX = "mcp-session:";
const MCP_GUEST_PREFIX = "mcp-guest:";
const MCP_GUEST_RECOVERY_PREFIX = "mcp-guest-recovery:";
const MCP_GUEST_RECEIPT_PREFIX = "mcp-guest-receipt:";

/** Key family for `voxloom my` sessions: one entry per canonical service origin. */
function cliSessionRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("cli session origin is invalid");
  return `${CLI_SESSION_PREFIX}${createHash("sha256").update(origin).digest("hex")}`;
}

/** Key family for `voxloom operator` sessions: separate from the cookie sessions, one entry per canonical origin. */
function operatorSessionRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("operator session origin is invalid");
  return `${OPERATOR_SESSION_PREFIX}${origin}`;
}

/** Key family for the personal MCP credential shared by the CLI and the local stdio bridge. */
function mcpSessionRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("mcp session origin is invalid");
  return `${MCP_SESSION_PREFIX}${origin}`;
}

/** Anonymous MCP task-session capability, separate from the personal credential family. */
function mcpGuestRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("mcp guest origin is invalid");
  return `${MCP_GUEST_PREFIX}${origin}`;
}

/** Portable guest recovery code, separate from the session capability so a replaced session does not lose it. */
function mcpGuestRecoveryRef(origin: string): string {
  if (origin.trim() === "" || origin.length > 512) throw new Error("mcp guest recovery origin is invalid");
  return `${MCP_GUEST_RECOVERY_PREFIX}${origin}`;
}

/** One task-scoped receipt per origin/task; the task id already comes from the server, never from a URL. */
function mcpGuestReceiptRef(origin: string, taskId: string): string {
  if (origin.trim() === "" || origin.length > 512 || !/^[A-Za-z0-9._-]{1,128}$/u.test(taskId)) throw new Error("mcp guest receipt reference is invalid");
  return `${MCP_GUEST_RECEIPT_PREFIX}${origin}:${taskId}`;
}

export class CredentialStore {
  private constructor(private readonly path: string) {}

  /** The directory that holds this store's file (the tenant root): where host-held secret files live, never inside an Agent workspace. */
  directory(): string { return dirname(this.path); }

  static open(path: string): CredentialStore {
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    // Avoid no-op chmod(2) calls: on Linux, chmod unconditionally bumps stat.ctimeNs,
    // which falsely trips knowledge-scope file-stamp fences during concurrent reads.
    ensureMode(parent, 0o700);
    ensureMode(path, 0o600, true);
    return new CredentialStore(path);
  }

  /**
   * Every stored secret value (MCP access / refresh tokens and secret header values, A2A and CLI-session tokens, channel
   * secrets) for the root process's redacting console. Values shorter than 8 characters are skipped: they would redact
   * ordinary words. Never logged, never returned over a network.
   */
  secretValues(): string[] {
    const out = new Set<string>();
    const add = (value: unknown): void => { if (typeof value === "string" && value.length >= 8) out.add(value); };
    let document: CredentialDocument;
    try { document = this.read(); } catch { return []; }
    for (const [ref, entry] of Object.entries(document.values)) {
      const raw = entry?.value;
      if (typeof raw !== "string") continue;
      if (ref.startsWith("mcp:")) {
        try {
          const credential = parseMcpCredential(JSON.parse(raw));
          if ("accessToken" in credential) add(credential.accessToken);
          if (credential.kind === "oauth") add(credential.refreshToken);
          for (const header of Object.values(credential.headers ?? {})) add(header);
          continue;
        } catch { /* fall through: treat a malformed document as one opaque secret */ }
      }
      if (ref.startsWith(SHARE_REF)) {
        const share = parseKnowledgeShareCredential(raw);
        if (share !== null) { add(share.token); continue; }
      }
      if (ref.startsWith(DINGTALK_WEBHOOK_REF)) for (const field of structuredSecretFields(raw)) add(field);
      add(raw);
    }
    return [...out];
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

  /** An account's DingTalk push robots (a JSON document each, see `control/dingtalk-webhook-tool.ts`) live under `dingtalk-webhook:<id>`. */
  putDingTalkWebhook(id: string, document: string): void {
    if (!DINGTALK_WEBHOOK_ID.test(id)) throw new Error("DingTalk webhook id is invalid");
    this.putDingTalkSecret(`${DINGTALK_WEBHOOK_REF}${id}`, document);
  }

  listDingTalkWebhooks(): Map<string, string> {
    return new Map(Object.entries(this.read().values)
      .filter(([ref]) => ref.startsWith(DINGTALK_WEBHOOK_REF))
      .map(([ref, entry]) => [ref.slice(DINGTALK_WEBHOOK_REF.length), entry.value]));
  }

  deleteDingTalkWebhook(id: string): void {
    if (DINGTALK_WEBHOOK_ID.test(id)) this.deleteDingTalkSecret(`${DINGTALK_WEBHOOK_REF}${id}`);
  }

  /** The Client Secret of an account's DingTalk conversation robot (`channels/dingtalk-bots`) lives under `dingtalk-bot:<id>`. */
  putDingTalkBotSecret(id: string, clientSecret: string): void {
    if (!DINGTALK_WEBHOOK_ID.test(id)) throw new Error("DingTalk robot id is invalid");
    this.putDingTalkSecret(`${DINGTALK_BOT_REF}${id}`, clientSecret);
  }
  getDingTalkBotSecret(id: string): string | null { return this.read().values[`${DINGTALK_BOT_REF}${id}`]?.value ?? null; }
  deleteDingTalkBotSecret(id: string): void { if (DINGTALK_WEBHOOK_ID.test(id)) this.deleteDingTalkSecret(`${DINGTALK_BOT_REF}${id}`); }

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

  putKnowledgeShare(shareId: string, credential: KnowledgeShareCredential): void {
    if (!SHARE_ID.test(shareId) || parseKnowledgeShareCredential(JSON.stringify(credential)) === null) throw new Error("knowledge share credential is invalid");
    withCredentialLock(this.path, () => {
      const document = this.read();
      const ref = `${SHARE_REF}${shareId}`;
      document.values[ref] = { value: JSON.stringify(credential), generation: (document.values[ref]?.generation ?? 0) + 1 };
      this.writeDocument(document);
    });
  }

  /** Every stored share credential, keyed by share id; malformed documents are skipped. */
  listKnowledgeShares(): Map<string, KnowledgeShareCredential> {
    const result = new Map<string, KnowledgeShareCredential>();
    for (const [ref, entry] of Object.entries(this.read().values)) {
      if (!ref.startsWith(SHARE_REF) || typeof entry?.value !== "string") continue;
      const shareId = ref.slice(SHARE_REF.length);
      const parsed = SHARE_ID.test(shareId) ? parseKnowledgeShareCredential(entry.value) : null;
      if (parsed !== null) result.set(shareId, parsed);
    }
    return result;
  }

  getKnowledgeShare(shareId: string): KnowledgeShareCredential | null {
    if (!SHARE_ID.test(shareId)) return null;
    const raw = this.read().values[`${SHARE_REF}${shareId}`]?.value;
    return typeof raw === "string" ? parseKnowledgeShareCredential(raw) : null;
  }

  deleteKnowledgeShare(shareId: string): void {
    if (!SHARE_ID.test(shareId)) return;
    const ref = `${SHARE_REF}${shareId}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(ref in document.values)) return;
      delete document.values[ref];
      this.writeDocument(document);
    });
  }

  /** Generic MCP server credentials (JSON, see McpCredential) live under `mcp:<serverId>`. */
  putMcpCredential(serverId: string, credential: McpCredentialInput, now: number = Date.now()): number {
    const ref = mcpRef(serverId);
    const parsed = parseMcpCredential({ ...credential, updatedAt: undefined, headerMeta: undefined, envMeta: undefined });
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const stored = document.values[ref];
      let previous: McpCredential | null = null;
      try { previous = stored === undefined ? null : parseMcpCredential(JSON.parse(stored.value)); } catch { previous = null; }
      // A value that did not change keeps its timestamp; a new or rotated one is stamped now.
      const sameToken = previous !== null && previous.kind === parsed.kind
        && previous.kind !== "headers" && parsed.kind !== "headers"
        && previous.kind !== "env" && parsed.kind !== "env"
        && previous.accessToken === parsed.accessToken && previous.updatedAt !== null;
      let updatedAt: number | null = sameToken ? previous!.updatedAt : now;
      let headerMeta: Record<string, McpHeaderMeta> | undefined;
      if (parsed.headers !== undefined) {
        headerMeta = {};
        for (const [name, headerValue] of Object.entries(parsed.headers)) {
          const before = previous?.headers?.[name] === headerValue ? previous.headerMeta?.[name]?.updatedAt ?? null : null;
          headerMeta[name] = { updatedAt: before ?? now, last4: secretLast4(headerValue) };
        }
      }
      let envMeta: Record<string, McpHeaderMeta> | undefined;
      if (parsed.kind === "env") {
        envMeta = {};
        for (const [name, envValue] of Object.entries(parsed.env)) {
          const before = previous?.kind === "env" && previous.env[name] === envValue ? previous.envMeta?.[name]?.updatedAt ?? null : null;
          envMeta[name] = { updatedAt: before ?? now, last4: secretLast4(envValue) };
        }
        updatedAt = Math.max(...Object.values(envMeta).map((meta) => meta.updatedAt ?? 0));
      }
      if (parsed.kind === "headers") updatedAt = Math.max(...Object.values(headerMeta!).map((meta) => meta.updatedAt ?? 0));
      const value = JSON.stringify({
        ...parsed,
        updatedAt,
        ...(headerMeta === undefined ? {} : { headerMeta }),
        ...(envMeta === undefined ? {} : { envMeta }),
      });
      const generation = (stored?.generation ?? 0) + 1;
      document.values[ref] = { value, generation, incarnation: randomUUID() };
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

  /** Private, stable host evidence. Never return this value to a client or log. */
  mcpCredentialProof(serverId: string): string | null {
    const ref = mcpRef(serverId);
    return withCredentialLock(this.path, () => {
      const document = this.read(), entry = document.values[ref];
      if (!entry) return null;
      parseMcpCredential(JSON.parse(entry.value));
      let changed = false;
      if (document.twinProofInitialized === undefined && document.twinProofKey === undefined) {
        document.twinProofKey = randomBytes(32).toString("hex"); document.twinProofInitialized = true; changed = true;
      }
      if (document.twinProofInitialized !== true || typeof document.twinProofKey !== "string" || !/^[a-f0-9]{64}$/.test(document.twinProofKey)) throw Error("mcp_proof_key_unavailable");
      if (entry.incarnation === undefined) { entry.incarnation = randomUUID(); changed = true; }
      if (!/^[0-9a-f-]{36}$/.test(entry.incarnation)) throw Error("mcp_proof_record_invalid");
      if (changed) this.writeDocument(document);
      return createHmac("sha256", Buffer.from(document.twinProofKey, "hex")).update(JSON.stringify([ref, entry.generation, entry.incarnation, entry.value])).digest("hex");
    });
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
    const bearer = (token: string) => JSON.stringify({ kind: "bearer", accessToken: token }); // no updatedAt: shown as unknown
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

  /** The bearer token a replica uses to reach the home of a group (`group-link:<groupId>`; the home's address and pin are not secret and live in the group database). */
  putGroupLinkToken(groupId: string, token: string): number {
    const key = groupLinkRef(groupId);
    if (!/^vlg_[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error("group link token is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value: token, generation };
      this.writeDocument(document);
      return generation;
    });
  }
  getGroupLinkToken(groupId: string): string | null { return this.read().values[groupLinkRef(groupId)]?.value ?? null; }
  deleteGroupLinkToken(groupId: string): void {
    const key = groupLinkRef(groupId);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** The current code of a team (`team-code:<teamId>`), so an admin can copy it again; the team database keeps only its digest. */
  putTeamCode(teamId: string, code: string): void {
    const key = teamCodeRef(teamId);
    if (!/^vxt1_[A-Za-z0-9_-]{32}$/u.test(code)) throw new Error("team code is invalid");
    withCredentialLock(this.path, () => {
      const document = this.read();
      document.values[key] = { value: code, generation: (document.values[key]?.generation ?? 0) + 1 };
      this.writeDocument(document);
    });
  }
  getTeamCode(teamId: string): string | null { return this.read().values[teamCodeRef(teamId)]?.value ?? null; }
  deleteTeamCode(teamId: string): void {
    const key = teamCodeRef(teamId);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Reusable contact card secret (`contact-card:<accountId>`) so the owner can re-copy their card with the live relay URL. */
  putContactCardSecret(accountId: string, secret: string): void {
    if (accountId === "" || secret === "" || secret.length > 256) throw new Error("contact card secret is invalid");
    const key = `contact-card:${accountId}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      document.values[key] = { value: secret, generation: (document.values[key]?.generation ?? 0) + 1 };
      this.writeDocument(document);
    });
  }
  getContactCardSecret(accountId: string): string | null { return this.read().values[`contact-card:${accountId}`]?.value ?? null; }
  deleteContactCardSecret(accountId: string): void {
    const key = `contact-card:${accountId}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Reusable group/team invitation secret (`group-card:<groupId>`) so an admin can re-copy the team card with the live relay URL. */
  putGroupCardSecret(groupId: string, secret: string): void {
    if (groupId === "" || secret === "" || secret.length > 256) throw new Error("group card secret is invalid");
    const key = `group-card:${groupId}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      document.values[key] = { value: secret, generation: (document.values[key]?.generation ?? 0) + 1 };
      this.writeDocument(document);
    });
  }
  getGroupCardSecret(groupId: string): string | null { return this.read().values[`group-card:${groupId}`]?.value ?? null; }
  deleteGroupCardSecret(groupId: string): void {
    const key = `group-card:${groupId}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Reusable P2P A2A Agent card secret (`agent-card:<ownerAccountId>/<agentId>`) so sharing always re-encodes the same card with the live relay URL. */
  putAgentCardSecret(ref: string, value: { tokenId: string; token: string }): void {
    if (!/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/u.test(ref)) throw new Error("agent card ref is invalid");
    if (value.tokenId === "" || value.token === "" || value.token.length > 256) throw new Error("agent card secret is invalid");
    const key = `agent-card:${ref}`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      document.values[key] = { value: JSON.stringify({ tokenId: value.tokenId, token: value.token }), generation: (document.values[key]?.generation ?? 0) + 1 };
      this.writeDocument(document);
    });
  }
  getAgentCardSecret(ref: string): { tokenId: string; token: string } | null {
    if (!/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/u.test(ref)) return null;
    const raw = this.read().values[`agent-card:${ref}`]?.value;
    if (raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw) as { tokenId?: unknown; token?: unknown };
      if (typeof parsed.tokenId === "string" && parsed.tokenId !== "" && typeof parsed.token === "string" && parsed.token !== "") {
        return { tokenId: parsed.tokenId, token: parsed.token };
      }
      return null;
    } catch { return null; }
  }
  deleteAgentCardSecret(ref: string): boolean {
    if (!/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/u.test(ref)) return false;
    const key = `agent-card:${ref}`;
    let removed = false;
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
      removed = true;
    });
    return removed;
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

  /** `voxloom operator` session JSON (Bearer token) under `operator-session:<origin>`; returns the generation. */
  putOperatorSession(origin: string, value: string): number {
    const key = operatorSessionRef(origin);
    if (value.trim() === "" || value.length > 16_384) throw new Error("operator session is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getOperatorSession(origin: string): string | null {
    return this.read().values[operatorSessionRef(origin)]?.value ?? null;
  }

  deleteOperatorSession(origin: string): void {
    const key = operatorSessionRef(origin);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Raw JSON values of every stored operator session (callers parse and validate). */
  listOperatorSessions(): string[] {
    return Object.entries(this.read().values)
      .filter(([key]) => key.startsWith(OPERATOR_SESSION_PREFIX))
      .map(([, item]) => item.value);
  }

  /**
   * Personal MCP credential JSON (token, optional account and expiry) under `mcp-session:<origin>`.
   * Separate from chat and operator sessions so no face can consume another's credential.
   */
  putMcpSession(origin: string, value: string): number {
    const key = mcpSessionRef(origin);
    if (value.trim() === "" || value.length > 16_384) throw new Error("mcp session is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getMcpSession(origin: string): string | null {
    return this.read().values[mcpSessionRef(origin)]?.value ?? null;
  }

  deleteMcpSession(origin: string): void {
    const key = mcpSessionRef(origin);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** An anonymous MCP session capability is scoped to the service origin and is never a personal credential. */
  putMcpGuestSession(origin: string, value: string): number {
    const key = mcpGuestRef(origin);
    if (!/^vgs_[0-9a-f]{64}$/u.test(value)) throw new Error("mcp guest session is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getMcpGuestSession(origin: string): string | null {
    return this.read().values[mcpGuestRef(origin)]?.value ?? null;
  }

  deleteMcpGuestSession(origin: string): void {
    const key = mcpGuestRef(origin);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  putMcpGuestRecovery(origin: string, value: string): number {
    const key = mcpGuestRecoveryRef(origin);
    if (!/^vgr_[0-9a-f]{64}$/u.test(value)) throw new Error("mcp guest recovery code is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getMcpGuestRecovery(origin: string): string | null {
    return this.read().values[mcpGuestRecoveryRef(origin)]?.value ?? null;
  }

  deleteMcpGuestRecovery(origin: string): void {
    const key = mcpGuestRecoveryRef(origin);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  putMcpGuestReceipt(origin: string, taskId: string, value: string): number {
    const key = mcpGuestReceiptRef(origin, taskId);
    if (!/^vtr_[0-9a-f]{64}$/u.test(value)) throw new Error("mcp guest receipt is invalid");
    return withCredentialLock(this.path, () => {
      const document = this.read();
      const generation = (document.values[key]?.generation ?? 0) + 1;
      document.values[key] = { value, generation };
      this.writeDocument(document);
      return generation;
    });
  }

  getMcpGuestReceipt(origin: string, taskId: string): string | null {
    try { return this.read().values[mcpGuestReceiptRef(origin, taskId)]?.value ?? null; }
    catch { return null; }
  }

  /** Forget one local task receipt. The server-side guest capability is unaffected. */
  deleteMcpGuestReceipt(origin: string, taskId: string): void {
    const key = mcpGuestReceiptRef(origin, taskId);
    withCredentialLock(this.path, () => {
      const document = this.read();
      if (!(key in document.values)) return;
      delete document.values[key];
      this.writeDocument(document);
    });
  }

  /** Forget every task receipt for one origin after its guest capability is cleared. */
  deleteMcpGuestReceipts(origin: string): void {
    if (origin.trim() === "" || origin.length > 512) throw new Error("mcp guest receipt origin is invalid");
    const prefix = `${MCP_GUEST_RECEIPT_PREFIX}${origin}:`;
    withCredentialLock(this.path, () => {
      const document = this.read();
      let changed = false;
      for (const key of Object.keys(document.values)) if (key.startsWith(prefix)) { delete document.values[key]; changed = true; }
      if (changed) this.writeDocument(document);
    });
  }

  /** Raw JSON values of every stored MCP session (callers parse and validate). */
  listMcpSessions(): string[] {
    return Object.entries(this.read().values)
      .filter(([key]) => key.startsWith(MCP_SESSION_PREFIX))
      .map(([, item]) => item.value);
  }

  /** Reads do not mkdir, chmod, acquire a writer lock or initialize business stores. */
  static readPersonalProfile(path: string, origin: string): PersonalProfile {
    const values = new CredentialStore(path).read().values;
    return { cookie: values[cliSessionRef(origin)]?.value ?? null, mcp: values[mcpSessionRef(origin)]?.value ?? null };
  }

  static listPersonalProfiles(path: string): Array<PersonalProfile & { origin: string }> {
    const values = new CredentialStore(path).read().values;
    return Object.entries(values).filter(([key]) => key.startsWith(MCP_SESSION_PREFIX)).map(([key, entry]) => {
      const origin = key.slice(MCP_SESSION_PREFIX.length);
      return { origin, mcp: entry.value, cookie: values[cliSessionRef(origin)]?.value ?? null };
    });
  }

  /** Compare-and-swap the complete profile under the existing cross-process credential mutex. */
  replacePersonalProfile(origin: string, expected: PersonalProfile, next: PersonalProfile): boolean {
    const keys = { cookie: cliSessionRef(origin), mcp: mcpSessionRef(origin) };
    for (const value of [next.cookie, next.mcp]) {
      if (value !== null && (value.trim() === "" || value.length > 16_384)) throw new Error("personal profile is invalid");
    }
    return withCredentialLock(this.path, () => {
      const document = this.read();
      if ((document.values[keys.cookie]?.value ?? null) !== expected.cookie || (document.values[keys.mcp]?.value ?? null) !== expected.mcp) return false;
      for (const kind of ["cookie", "mcp"] as const) {
        const key = keys[kind], value = next[kind];
        if (value === null) delete document.values[key];
        else document.values[key] = { value, generation: (document.values[key]?.generation ?? 0) + 1 };
      }
      this.writeDocument(document);
      return true;
    });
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
    const record = parsed as Record<string, unknown>;
    const headers = typeof record.headers === "object" && record.headers !== null && !Array.isArray(record.headers)
      ? Object.values(record.headers as Record<string, unknown>) : [];
    return [...Object.entries(record)
      .filter(([key]) => key === "secret" || /(?:_token|Token)$/u.test(key))
      .map(([, item]) => item), ...headers]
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

/** VoxLoom's own bearer-style tokens: `vlu_` (user session), `vlg_` (chat grant), `vlb_` (binding code) plus a long random tail. */
const VOXLOOM_TOKEN_PATTERN = /\bvl[a-z]_[A-Za-z0-9_-]{16,}/gu;
/** R4 one-time login link: the token is the last segment of `/login/link/<token>` (a full URL or a bare path); nothing after the prefix survives. */
const LOGIN_LINK_PATH_PATTERN = /(\/login\/link\/)[A-Za-z0-9_-]{8,}/gu;

/** A value that only a credential could look like: long, unbroken, ASCII-ish. */
const SECRET_SHAPED_VALUE = /^[A-Za-z0-9_\-.\/+=]{12,}$/u;
const QUOTED_VALUE_ONLY = /^["'][\s\S]*["']$/u;

export interface SensitiveTextOptions {
  /**
   * `all` (default) redacts whatever word follows a sensitive label, which also
   * mangles ordinary prose such as `access token 过期`. `secret-shaped` keeps
   * that prose readable and only redacts values shaped like a credential, which
   * is what chat replies need. Everything outside the label rules is identical.
   */
  labelValues?: "all" | "secret-shaped";
}

export function redactSensitiveText(
  value: unknown,
  knownSecrets: readonly string[],
  options: SensitiveTextOptions = {},
): string {
  const labels = SENSITIVE_TEXT_LABELS.map(escapeRegExp).join("|");
  const base = String(redact(String(value), knownSecrets))
    .replace(/\bwss?:\/\/[^\s"'<>]+/giu, "[REDACTED]")
    .replace(/\bBearer\s+[^\s,;"']+/giu, "Bearer [REDACTED]")
    .replace(VOXLOOM_TOKEN_PATTERN, "[REDACTED]")
    .replace(LOGIN_LINK_PATH_PATTERN, "$1[REDACTED]");
  const assignment = new RegExp(
    `((?:${labels})["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`,
    "giu",
  );
  const prose = new RegExp(
    `\\b(${labels})\\b((?:\\s+(?:is|was))?\\s+)([^\\s,;"']+)`,
    "giu",
  );
  if ((options.labelValues ?? "all") === "all") {
    return base
      .replace(assignment, "$1[REDACTED]")
      .replace(prose, (_match, label: string) => `${label} [REDACTED]`);
  }
  const credentialLike = (candidate: string) =>
    QUOTED_VALUE_ONLY.test(candidate) || SECRET_SHAPED_VALUE.test(candidate);
  return base
    .replace(assignment, (match, prefix: string, candidate: string) =>
      credentialLike(candidate) ? `${prefix}[REDACTED]` : match)
    .replace(prose, (match, label: string, gap: string, candidate: string) =>
      credentialLike(candidate) ? `${label}${gap}[REDACTED]` : match);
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

/** Redacts with every secret the root console has registered through {@link installRedactingConsole}. */
export function redactWithConsoleSecrets(value: string): string {
  return redactSensitiveText(value, [...consoleSecrets]);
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
