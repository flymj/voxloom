import { isProxy } from "node:util/types";

/** Parent-private protocol data. Never serialize the whole challenge to logs or a model. */
export type A1AuthorizationChallenge = Readonly<{
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}>;

/** Owner-only device prompt; not evidence of authentication. */
export type DwsAuthorizationChallenge = Readonly<{
  verificationUrl: string;
  verificationCompleteUrl: string;
  userCode: string;
  expiresInSeconds: number;
  pollIntervalSeconds: number;
}>;

export type A1CallbackFields =
  | Readonly<{ state: string; code: string }>
  | Readonly<{ state: string; error: string; error_description?: string }>;

const AUTH_BASE = "https://login.alibaba-inc.com/oauth2/auth.htm";
const DEVICE_BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const AUTH_KEYS = ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "scope", "state"];
const PRIVATE_KEYS = ["authorizationUrl", "redirectUri", "state"] as const;
const OUTPUT_LIMIT = 16 * 1024;
const URL_LIMIT = 8 * 1024;
const FORBIDDEN_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/u;

function requireContract(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unsupported authorization contract.");
}

function outputLines(version: string, pinned: string, output: string): string[] {
  requireContract(version === pinned);
  requireContract(typeof output === "string" && output.length <= OUTPUT_LIMIT);
  requireContract(output.isWellFormed() && Buffer.byteLength(output, "utf8") <= OUTPUT_LIMIT);
  requireContract(!FORBIDDEN_TEXT.test(output));
  // Remove at most one terminal LF; any additional framing is provider-specific below.
  return (output.endsWith("\n") ? output.slice(0, -1) : output).split("\n");
}

function token(value: string | undefined, limit: number): asserts value is string {
  requireContract(typeof value === "string" && value.length > 0 && value.length <= limit);
  requireContract(/^[\x21-\x7e]+$/.test(value));
}

function rawUrl(value: string): void {
  requireContract(typeof value === "string" && value.length > 0 && value.length <= URL_LIMIT);
  requireContract(/^[\x21-\x7e]+$/.test(value) && !/[#\\]/.test(value));
  requireContract(!/%(?![\da-fA-F]{2})/.test(value));
}

function officialLocation(value: string, base: string): void {
  // Compare the raw authority and path, not a URL-normalized representation.
  // Only the canonical explicit HTTPS default port is equivalent here.
  requireContract(value === base || value === base.replace(".com/", ".com:443/"));
}

function queryFields(query: string, allowed: readonly string[]): Map<string, string> {
  const fields = new Map<string, string>();
  const pairs = query.split("&");
  requireContract(pairs.length <= allowed.length);
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    requireContract(equals > 0);
    const key = pair.slice(0, equals);
    // Query names must be literal, including when a duplicate is percent-encoded.
    requireContract(allowed.includes(key) && !fields.has(key));
    let decoded: string;
    try {
      decoded = decodeURIComponent(pair.slice(equals + 1).replaceAll("+", " "));
    } catch {
      throw new Error("Unsupported authorization contract.");
    }
    fields.set(key, decoded);
  }
  return fields;
}

function officialQuery(value: string, base: string, keys: readonly string[]): Map<string, string> {
  rawUrl(value);
  const question = value.indexOf("?");
  requireContract(question > 0);
  officialLocation(value.slice(0, question), base);
  const fields = queryFields(value.slice(question + 1), keys);
  requireContract(fields.size === keys.length);
  return fields;
}

function listenerUri(value: string | undefined): asserts value is string {
  token(value, 128);
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/callback$/.exec(value);
  requireContract(match && Number(match[1]) <= 65535);
}

function authorizationUrl(value: string): A1AuthorizationChallenge {
  const fields = officialQuery(value, AUTH_BASE, AUTH_KEYS);
  token(fields.get("client_id"), 1024);
  const scope = fields.get("scope");
  requireContract(typeof scope === "string" && scope.length <= 2048);
  // OAuth scope-token syntax, without assuming any actual client or scope values.
  requireContract(/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(scope));
  requireContract(fields.get("response_type") === "code" && fields.get("code_challenge_method") === "S256");
  const pkce = fields.get("code_challenge");
  // S256 emits a SHA-256 digest encoded as 43 unpadded base64url characters.
  requireContract(typeof pkce === "string" && /^[A-Za-z0-9_-]{43}$/.test(pkce));
  const redirectUri = fields.get("redirect_uri");
  listenerUri(redirectUri);
  const state = fields.get("state");
  token(state, 1024);
  return Object.freeze({ authorizationUrl: value, redirectUri, state });
}

/** Only the observed, complete merged-stream pre-login text for a1 0.2.72. */
export function parseA1AuthorizationOutput(version: string, output: string): A1AuthorizationChallenge {
  const lines = outputLines(version, "0.2.72", output);
  requireContract(lines.length === 4);
  requireContract(lines[0] === "Opening browser for BUC login...");
  requireContract(lines[1] === "Could not open browser. Please visit:");
  requireContract(lines[3] === "Waiting for authorization...");
  return authorizationUrl(lines[2]!);
}

function capture(line: string | undefined, pattern: RegExp): string {
  requireContract(typeof line === "string");
  const match = pattern.exec(line);
  requireContract(match);
  return match[1]!;
}

function trimAsciiSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 32) start++;
  while (end > start && value.charCodeAt(end - 1) === 32) end--;
  return value.slice(start, end);
}

function boxRow(line: string): string {
  // Linear framing avoids overlapping padding/wildcard regex backtracking.
  const framed = trimAsciiSpaces(line);
  requireContract(framed.length >= 2 && framed[0] === "│" && framed[framed.length - 1] === "│");
  return trimAsciiSpaces(framed.slice(1, -1));
}

/** Only the observed DWS 1.0.62 device prompt. No success/identity/refresh inference. */
export function parseDwsAuthorizationOutput(version: string, output: string): DwsAuthorizationChallenge {
  const lines = outputLines(version, "1.0.62", output);
  // Observed DWS ends in two LFs; tolerate 0–2 only after a complete polling line.
  if (lines.length === 17 && lines[16] === "") lines.pop();
  requireContract(lines.length === 16);
  requireContract(lines[0] === "● Step 1: Requesting device authorization code...");
  requireContract(/^ *$/.test(lines[1]!) && /^ *$/.test(lines[13]!));
  requireContract(/^ *╭─+╮ *$/.test(lines[2]!) && /^ *╰─+╯ *$/.test(lines[12]!));
  requireContract(lines[14] === "● Step 2: Waiting for user authorization...");
  // Allow box spacing/width variation only, not generic trimming of unknown output.
  const rows = lines.slice(3, 12).map(boxRow);
  requireContract(rows[0] === "Please open the following link in your browser and enter the authorization code:");
  requireContract(rows[1] === "" && rows[4] === "" && rows[7] === "");
  requireContract(rows[5] === "Or open the following link:");
  const verificationUrl = capture(rows[2], /^link: +(\S+)$/);
  rawUrl(verificationUrl);
  officialLocation(verificationUrl, DEVICE_BASE);
  const userCode = capture(rows[3], /^authorization code: +(\S+)$/);
  token(userCode, 128);
  const verificationCompleteUrl = rows[6]!;
  const complete = officialQuery(verificationCompleteUrl, DEVICE_BASE, ["user_code"]);
  requireContract(complete.get("user_code") === userCode);
  // Timings are reported positive integral seconds, bounded to six digits, not clocks.
  const expiresInSeconds = Number(capture(rows[8], /^Authorization code will expire in ([1-9]\d{0,5}) seconds\.$/));
  const pollIntervalSeconds = Number(capture(lines[15], /^  \(polling every ([1-9]\d{0,5}) seconds\)$/));
  requireContract(pollIntervalSeconds <= expiresInSeconds);
  return Object.freeze({ verificationUrl, verificationCompleteUrl, userCode, expiresInSeconds, pollIntervalSeconds });
}

function privateChallenge(value: unknown): A1AuthorizationChallenge {
  requireContract(typeof value === "object" && value !== null && !isProxy(value));
  requireContract(Object.isFrozen(value));
  const prototype = Object.getPrototypeOf(value);
  requireContract(prototype === Object.prototype || prototype === null);
  const keys = Reflect.ownKeys(value);
  requireContract(keys.length === PRIVATE_KEYS.length && keys.every((key) => PRIVATE_KEYS.includes(key as typeof PRIVATE_KEYS[number])));
  const data = {} as Record<typeof PRIVATE_KEYS[number], string>;
  for (const key of PRIVATE_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireContract(descriptor && Object.hasOwn(descriptor, "value") && descriptor.enumerable);
    requireContract(typeof descriptor.value === "string");
    data[key] = descriptor.value;
  }
  const checked = authorizationUrl(data.authorizationUrl);
  requireContract(data.redirectUri === checked.redirectUri && data.state === checked.state);
  return checked;
}

/**
 * Validates decoded fields only; never logs/fetches the input or consumes a challenge.
 * The service MUST check owner, attempt, expiry and once-only use, then reconstruct a
 * request to its saved listener using these fields. This is not authentication.
 */
export function validateA1Callback(challenge: unknown, callbackUrl: string): A1CallbackFields {
  try {
    const saved = privateChallenge(challenge);
    rawUrl(callbackUrl);
    const prefix = `${saved.redirectUri}?`;
    requireContract(callbackUrl.startsWith(prefix));
    const fields = queryFields(callbackUrl.slice(prefix.length), ["state", "code", "error", "error_description"]);
    const state = fields.get("state");
    requireContract(state === saved.state);
    if (fields.has("code")) {
      requireContract(!fields.has("error") && !fields.has("error_description"));
      const code = fields.get("code");
      token(code, 2048);
      return Object.freeze({ state, code });
    }
    const error = fields.get("error");
    token(error, 256);
    if (!fields.has("error_description")) return Object.freeze({ state, error });
    const description = fields.get("error_description");
    requireContract(typeof description === "string" && description.length <= 1024);
    requireContract(/^[\x20-\x7e]+$/.test(description) && description.trim().length > 0);
    return Object.freeze({ state, error, error_description: description });
  } catch {
    // Never attach a cause, raw URL, code, state or provider description to diagnostics.
    throw new Error("Invalid authorization callback.");
  }
}
