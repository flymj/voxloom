import { DWClient } from "dingtalk-stream";
import { types } from "node:util";

const NETWORK_CODES = [
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "ECONNABORTED", "EPIPE", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
] as const;
const ERROR_CLASSES = [
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
  "URIError", "EvalError", "AggregateError",
] as const;

export interface DingTalkStreamLiveness {
  connected: boolean;
  /** null when the client cannot observe REGISTERED. */
  registered: boolean | null;
  connectedAt: number | null;
  lastFrameAt: number | null;
  /** undefined for clients without heartbeat reporting; null before the first heartbeat. */
  lastHeartbeatAt?: number | null | undefined;
}

export interface DingTalkConnectionDiagnostic {
  phase: "endpoint" | "socket";
  code?: (typeof NETWORK_CODES)[number];
  errno?: number;
  httpStatus?: number;
  errorClass?: (typeof ERROR_CLASSES)[number];
}

// Capture the platform getter, never an accessor obtained from an error object.
// Calling it performs the native brand check; prototype lookalikes are rejected.
const nativeEventError = typeof ErrorEvent === "undefined"
  ? undefined
  : Object.getOwnPropertyDescriptor(ErrorEvent.prototype, "error")?.get;

function inspectable(value: unknown): value is object {
  // Even descriptor/prototype inspection can execute a Proxy trap.
  return value !== null && typeof value === "object" && !types.isProxy(value);
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function allowedValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find(candidate => candidate === value);
}

function boundedInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : undefined;
}

function errorStatus(value: object): number | undefined {
  const status = boundedInteger(ownData(value, "status"), 100, 599)
    ?? boundedInteger(ownData(value, "statusCode"), 100, 599);
  if (status !== undefined) return status;
  const response = ownData(value, "response");
  if (!inspectable(response)) return undefined;
  const prototype = Object.getPrototypeOf(response);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  return boundedInteger(ownData(response, "status"), 100, 599);
}

function safeFields(
  value: object,
  status: unknown,
  name: unknown,
): Omit<DingTalkConnectionDiagnostic, "phase"> {
  const result: Omit<DingTalkConnectionDiagnostic, "phase"> = {};
  const code = allowedValue(ownData(value, "code"), NETWORK_CODES);
  const errno = boundedInteger(ownData(value, "errno"), -2_147_483_648, 2_147_483_647);
  const httpStatus = boundedInteger(status, 100, 599);
  const errorClass = allowedValue(name, ERROR_CLASSES);
  if (code !== undefined) result.code = code;
  if (errno !== undefined) result.errno = errno;
  if (httpStatus !== undefined) result.httpStatus = httpStatus;
  if (errorClass !== undefined) result.errorClass = errorClass;
  return result;
}

function eventError(value: object): unknown {
  try {
    return nativeEventError?.call(value);
  } catch {
    return undefined;
  }
}

/** Retain no raw error, message, stack, URL, request, response body or identifiers. */
export function sanitizeConnectionError(
  phase: DingTalkConnectionDiagnostic["phase"],
  error: unknown,
): DingTalkConnectionDiagnostic {
  let result: DingTalkConnectionDiagnostic = { phase };
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  // At most four objects total (including the root), even for branching chains.
  for (let index = 0; index < pending.length && seen.size < 4; index++) {
    const current = pending[index];
    if (!inspectable(current) || seen.has(current)) continue;
    seen.add(current);
    result = {
      ...safeFields(current, errorStatus(current), ownData(current, "name")),
      ...result,
    };
    pending.push(ownData(current, "error") ?? eventError(current), ownData(current, "cause"));
  }
  return Object.freeze(result);
}

/** Revalidate even typed client DTOs: injected clients are not a serialization boundary. */
export function formatConnectionDiagnostic(value: unknown): string {
  if (!inspectable(value)) return "";
  const phase = ownData(value, "phase");
  if (phase !== "endpoint" && phase !== "socket") return "";
  const fields = safeFields(value, ownData(value, "httpStatus"), ownData(value, "errorClass"));
  const parts: string[] = [phase];
  if (fields.code !== undefined) parts.push(fields.code);
  if (fields.errno !== undefined) parts.push(`errno=${fields.errno}`);
  if (fields.httpStatus !== undefined) parts.push(`HTTP=${fields.httpStatus}`);
  if (fields.errorClass !== undefined) parts.push(fields.errorClass);
  if (parts.length === 1) parts.push("failed");
  return parts.join(" ");
}

/**
 * Public pre-connect hooks only. The SDK still owns retries and connected state.
 * Failures after the socket opens are NOT observed by these promise hooks.
 */
export class DiagnosticDingTalkStreamClient extends DWClient {
  #lastConnectionDiagnostic: DingTalkConnectionDiagnostic | undefined;
  #connectedAt: number | null = null;
  #lastFrameAt: number | null = null;
  #lastHeartbeatAt: number | null = null;
  /** Test seam for the clock; production uses Date.now. */
  protected now: () => number = Date.now;

  get lastConnectionDiagnostic(): DingTalkConnectionDiagnostic | undefined {
    return this.#lastConnectionDiagnostic;
  }

  /**
   * Frames and transport heartbeats both prove liveness. A quiet stream may
   * receive only WebSocket pongs, which the SDK passes to heartbeat().
   */
  liveness(): DingTalkStreamLiveness {
    return {
      connected: this.connected === true,
      registered: this.registered,
      connectedAt: this.#connectedAt,
      lastFrameAt: this.#lastFrameAt,
      lastHeartbeatAt: this.#lastHeartbeatAt,
    };
  }

  override heartbeat(): void {
    this.#lastHeartbeatAt = this.now();
    super.heartbeat();
  }

  // Every inbound frame of any type (SYSTEM incl. ping/KEEPALIVE, EVENT,
  // CALLBACK) proves the stream is alive, so record before the SDK parses it.
  override onDownStream(data: string, socket?: Parameters<DWClient["onDownStream"]>[1]): void {
    this.#lastFrameAt = this.now();
    super.onDownStream(data, socket);
  }

  // Keep the real base operations separate so offline fixtures can override them
  // without patching the SDK or reaching into its private socket/retry fields.
  protected requestEndpoint(): Promise<this> {
    return super.getEndpoint();
  }

  protected openSocket(): Promise<void> {
    return super._connect();
  }

  override async getEndpoint(): Promise<this> {
    try {
      return await this.requestEndpoint();
    } catch (error) {
      this.#lastConnectionDiagnostic = sanitizeConnectionError("endpoint", error);
      throw error;
    }
  }

  override async _connect(): Promise<void> {
    try {
      await this.openSocket();
      this.#lastConnectionDiagnostic = undefined;
      this.#connectedAt = this.now();
      this.#lastFrameAt = null;
      this.#lastHeartbeatAt = null;
    } catch (error) {
      this.#lastConnectionDiagnostic = sanitizeConnectionError("socket", error);
      throw error;
    }
  }
}
