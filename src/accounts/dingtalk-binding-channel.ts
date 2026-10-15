import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { DingTalkBindingError, type DingTalkIdentity, type DingTalkBindingStore } from "./dingtalk-bindings.ts";
import type { AccountTenantLayout } from "./tenant-layout.ts";

export interface DingTalkBindingObservation {
  connectionId: string;
  code: string;
  identity: DingTalkIdentity;
  eventId: string;
}
export type DingTalkBindingObservationResult = "observed" | "already_observed" | "bound" | "already_bound" | "unavailable";
export type ObserveDingTalkBinding = (input: DingTalkBindingObservation) => Promise<DingTalkBindingObservationResult>;
type BindingAccounts = { dingtalkBindings(): Pick<DingTalkBindingStore, "complete"> };

const REQUEST = "dingtalk_binding_observe";
const RESPONSE = "dingtalk_binding_observe_result";
const MAX_PENDING = 32;
const TIMEOUT_MS = 5_000;
const INPUT_KEYS = ["connectionId", "code", "identity", "eventId"];
const IDENTITY_KEYS = ["clientId", "corpId", "subjectKind", "subjectId", "displayName"];
const unavailable = () => new Error("DingTalk binding observation unavailable");

// Exact, bounded, data-only envelopes: no method, owner, path or arbitrary RPC.
function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const fields = Reflect.ownKeys(value);
  return fields.length === keys.length && fields.every(key => typeof key === "string" && keys.includes(key)
    && Object.getOwnPropertyDescriptor(value, key)?.get === undefined
    && Object.getOwnPropertyDescriptor(value, key)?.set === undefined);
}

function text(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && (empty || value.length > 0) && value.length <= max
    && value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);
}

function observationFields(value: Record<string, unknown>): boolean {
  const identity = value.identity;
  return text(value.connectionId, 256) && text(value.eventId, 512)
    && typeof value.code === "string" && /^vlb_[A-Za-z0-9_-]{22}$/.test(value.code)
    && record(identity, IDENTITY_KEYS) && text(identity.clientId, 256) && text(identity.corpId, 256, true)
    && (identity.subjectKind === "staff" || identity.subjectKind === "open")
    && text(identity.subjectId, 256) && text(identity.displayName, 120);
}

function validObservation(value: unknown): value is DingTalkBindingObservation {
  return record(value, INPUT_KEYS) && observationFields(value);
}

function requestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export interface DingTalkBindingIpcPort {
  readonly connected: boolean;
  send(message: unknown, callback?: (error: Error | null) => void): unknown;
  on(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
  removeListener(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
}

function processPort(): DingTalkBindingIpcPort {
  return {
    get connected() { return process.connected === true && typeof process.send === "function"; },
    send(message, callback) {
      if (typeof process.send !== "function") throw unavailable();
      return process.send(message, callback);
    },
    on: (event, listener) => process.on(event, listener),
    removeListener: (event, listener) => process.removeListener(event, listener),
  };
}

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  resolve(result: DingTalkBindingObservationResult): void;
  reject(error: Error): void;
}

export class DingTalkBindingIpcClient {
  readonly #port: DingTalkBindingIpcPort;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, Pending>();
  #listening = false;
  #closed = false;

  constructor(port: DingTalkBindingIpcPort = processPort(), options: { timeoutMs?: number } = {}) {
    this.#port = port;
    this.#timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS));
  }

  readonly observe: ObserveDingTalkBinding = async input => {
    if (this.#closed || !this.#port.connected || this.#pending.size >= MAX_PENDING || !validObservation(input)) throw unavailable();
    const id = randomUUID();
    return new Promise<DingTalkBindingObservationResult>((resolve, reject) => {
      const timer = setTimeout(() => this.#finish(id, "error"), this.#timeoutMs);
      this.#pending.set(id, { timer, resolve, reject });
      if (!this.#listening) {
        this.#listening = true;
        this.#port.on("message", this.#message);
        this.#port.on("disconnect", this.#disconnect);
      }
      try {
        this.#port.send({ type: REQUEST, requestId: id, ...input }, error => {
          if (error) this.#finish(id, "error");
        });
      } catch { this.#finish(id, "error"); }
    });
  };

  readonly #message = (message: unknown): void => {
    if (!record(message, ["type", "requestId", "result"]) || message.type !== RESPONSE || !requestId(message.requestId)) return;
    const result = message.result;
    if (result === "observed" || result === "already_observed" || result === "bound" || result === "already_bound" || result === "unavailable" || result === "error") {
      this.#finish(message.requestId, result);
    }
  };

  readonly #disconnect = (): void => { this.close(); };

  #finish(id: string, result: DingTalkBindingObservationResult | "error"): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    if (this.#pending.size === 0 && this.#listening) {
      this.#port.removeListener("message", this.#message);
      this.#port.removeListener("disconnect", this.#disconnect);
      this.#listening = false;
    }
    if (result === "error") pending.reject(unavailable());
    else pending.resolve(result);
  }

  close(): void {
    this.#closed = true;
    for (const id of this.#pending.keys()) this.#finish(id, "error");
  }
}

export function createDingTalkBindingChannel(options: {
  accountWorker?: boolean;
  chatWorker?: boolean;
  accounts: () => BindingAccounts;
  ipc?: DingTalkBindingIpcPort;
}): { observe: ObserveDingTalkBinding; close(): void } {
  if (options.chatWorker === true) return { observe: async () => { throw unavailable(); }, close() {} };
  if (options.accountWorker === true) return new DingTalkBindingIpcClient(options.ipc);
  let closed = false;
  return {
    async observe(input) {
      if (closed || !validObservation(input)) throw unavailable();
      try { return options.accounts().dingtalkBindings().complete(input.code, input.identity, input.eventId); }
      catch (error) { if (error instanceof DingTalkBindingError && error.code === 'BINDING_CONFLICT') return 'unavailable'; throw unavailable(); }
    },
    close() { closed = true; },
  };
}

function canonicalFile(path: string): Stats {
  if (!isAbsolute(path) || resolve(path) !== path || /[\\\u0000-\u001f\u007f]/u.test(path)) throw unavailable();
  let current = parse(path).root;
  let info: Stats | undefined;
  for (const part of path.slice(current.length).split("/")) {
    current = join(current, part);
    info = lstatSync(current);
    if (info.isSymbolicLink() || (current === path ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
      || realpathSync(current) !== current) throw unavailable();
  }
  if (info === undefined) throw unavailable();
  return info;
}

function connectionBelongsToWorker(layout: AccountTenantLayout, userId: string, input: DingTalkBindingObservation): boolean {
  if (layout.accountId !== userId || layout.root !== join(layout.platformRoot, "users", userId)
    || layout.paths.registryDb !== join(layout.root, "registry.sqlite")) return false;
  const path = layout.paths.registryDb;
  const before = canonicalFile(path);
  // SQLite may open sidecars too. Never follow a tenant-created sidecar link.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { canonicalFile(path + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable(); }
  }
  const db = new Database(path, { readonly: true, create: false });
  try {
    const row = db.query<{ provider: string; enabled: number; client_id: string }, [string]>(
      "SELECT provider, enabled, client_id FROM connections WHERE connection_id = ?",
    ).get(input.connectionId);
    const after = canonicalFile(path);
    return before.dev === after.dev && before.ino === after.ino
      && row?.provider === "dingtalk" && row.enabled === 1 && row.client_id === input.identity.clientId;
  } finally { db.close(); }
}

/** Bound by the manager to one live child and its prepared layout, not request fields. */
export function handleDingTalkBindingObservation(message: unknown, context: {
  userId: string;
  layout: AccountTenantLayout;
  allowed(): boolean;
  accounts: BindingAccounts;
  send(message: unknown): void;
}): boolean {
  if (message === null || typeof message !== "object" || Array.isArray(message)
    || Object.getOwnPropertyDescriptor(message, "type")?.value !== REQUEST) return false;
  const id = Object.getOwnPropertyDescriptor(message, "requestId")?.value;
  if (!requestId(id)) return true;
  let result: DingTalkBindingObservationResult | "error" = "error";
  try {
    if (record(message, ["type", "requestId", ...INPUT_KEYS]) && observationFields(message) && context.allowed()) {
      const input = message as unknown as DingTalkBindingObservation;
      if (connectionBelongsToWorker(context.layout, context.userId, input) && context.allowed()) {
        result = context.accounts.dingtalkBindings().complete(input.code, input.identity, input.eventId);
      }
    }
  } catch (error) { if (error instanceof DingTalkBindingError && error.code === 'BINDING_CONFLICT') result = 'unavailable'; /* Never expose callback identities, codes, SQL or driver errors. */ }
  try { context.send({ type: RESPONSE, requestId: id, result }); } catch { /* Child loss is not success. */ }
  return true;
}
