/**
 * Pure parsers for the official DWS v1.0.62 (70323e1) CLI output. No I/O.
 * Formats come from docs/superpowers/handoffs/2026-10-05/task3-dws-1.0.62-source-report.md.
 * The device prompt, login JSON, profile list and get-self were confirmed against a real capture on 2026-10-05
 * (`LIVE-CONFIRMED 2026-10-05`, fixtures in tests/fixtures/dws-1.0.62/). Branches that guess an unobserved
 * alternative shape remain tagged `LIVE-CAPTURE`.
 * The older boxed parser in auth-protocol.ts targets a different build and is intentionally untouched.
 *
 * Errors are fixed codes. Raw output, user codes, URLs and identity values never enter a code or message.
 */

export type DwsProtocolErrorCode =
  | "dws_prompt_invalid"
  | "dws_prompt_oversize"
  | "dws_device_code_renewed"
  | "dws_login_unparsed"
  | "dws_profile_unparsed"
  | "dws_profile_ambiguous"
  | "dws_identity_mismatch"
  | "dws_identity_unparsed";

/** Owner-only device prompt data. Never log or hand to a model. Not evidence of authentication. */
export type DwsDeviceChallenge = Readonly<{
  userCode: string;
  verificationUrl: string;
  verificationCompleteUrl: string;
  expiresInSeconds: number;
  pollIntervalSeconds: number;
}>;

export type DwsDevicePromptFailure = "dws_prompt_invalid" | "dws_prompt_oversize" | "dws_device_code_renewed";

export interface DwsDevicePromptParser {
  /** Feed stderr text in any chunking. */
  push(chunk: string): void;
  /**
   * Set once all of code, both URLs and the poll interval were seen. Immutable afterwards, and it stays
   * available after a later failure (renewal, oversize): callers must check `failure()` first.
   */
  challenge(): DwsDeviceChallenge | null;
  failure(): DwsDevicePromptFailure | null;
}

const VERIFY_BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const URL_KEYS = ["user_code", "caller", "callerUmt"] as const;
const PROMPT_LIMIT = 64 * 1024;
const URL_LIMIT = 8 * 1024;
const JSON_LIMIT = 64 * 1024;
const EXPIRY_MAX = 900;
const POLL_MAX = 30;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;

class Invalid extends Error {}
function need(condition: unknown): asserts condition {
  if (!condition) throw new Invalid();
}

function validUserCode(value: string): boolean {
  return /^[\x21-\x7e]{1,128}$/.test(value);
}

/** Same raw-authority rules as auth-protocol.ts: no normalization, userinfo, fragment, backslash, dot segments or other ports. */
function verifyUrl(value: string, requireCode: boolean, userCode: string | undefined): string {
  need(value.length > 0 && value.length <= URL_LIMIT);
  need(/^[\x21-\x7e]+$/.test(value) && !/[#\\]/.test(value) && !/%(?![\da-fA-F]{2})/.test(value));
  const question = value.indexOf("?");
  const location = question < 0 ? value : value.slice(0, question);
  need(location === VERIFY_BASE || location === VERIFY_BASE.replace(".com/", ".com:443/"));
  const fields = new Map<string, string>();
  if (question >= 0) {
    const pairs = value.slice(question + 1).split("&");
    need(pairs.length <= URL_KEYS.length);
    for (const pair of pairs) {
      const equals = pair.indexOf("=");
      need(equals > 0);
      const key = pair.slice(0, equals);
      need((URL_KEYS as readonly string[]).includes(key) && !fields.has(key));
      let decoded: string;
      try { decoded = decodeURIComponent(pair.slice(equals + 1).replaceAll("+", " ")); } catch { throw new Invalid(); }
      need(decoded.length > 0);
      fields.set(key, decoded);
    }
  }
  const code = fields.get("user_code");
  if (requireCode) need(code !== undefined);
  if (code !== undefined && userCode !== undefined) need(code === userCode);
  return value;
}

export function createDwsDevicePromptParser(): DwsDevicePromptParser {
  let failure: DwsDevicePromptFailure | null = null;
  let challenge: DwsDeviceChallenge | null = null;
  let received = 0;
  let partial = "";
  let stepOnes = 0;
  let expecting: "complete" | "manual" | null = null;
  let code: string | undefined;
  let complete: string | undefined;
  let manual: string | undefined;
  let expiry: number | undefined;
  let poll: number | undefined;

  const fail = (reason: DwsDevicePromptFailure) => { failure ??= reason; };
  // A value may be set once; a different later value means the CLI renewed the code.
  function assign<T>(current: T | undefined, next: T): T {
    if (current !== undefined && current !== next) fail("dws_device_code_renewed");
    return current ?? next;
  }
  function seconds(text: string, max: number): number {
    const value = Number(text);
    need(text.length <= 6 && Number.isInteger(value) && value >= 1 && value <= max);
    return value;
  }

  function line(raw: string): void {
    const text = raw.replace(ANSI, "").trim();
    if (text === "") return;
    if (expecting !== null) {
      const kind = expecting;
      expecting = null;
      // Validate against the code when it is already known, and re-check the complete URL once known.
      if (kind === "complete") complete = assign(complete, verifyUrl(text, true, code));
      else manual = assign(manual, verifyUrl(text, false, code));
      return;
    }
    if (/^(?:●\s*)?Step 1:/u.test(text)) {
      stepOnes += 1;
      if (stepOnes > 1) fail("dws_device_code_renewed");
      return;
    }
    let match: RegExpExecArray | null;
    if ((match = /^authorization code:\s*(\S.*)$/u.exec(text))) {
      const value = match[1] ?? "";
      need(validUserCode(value));
      code = assign(code, value);
    } else if ((match = /\bexpire in (\d+) seconds\b/u.exec(text))) {
      expiry = assign(expiry, seconds(match[1] ?? "", EXPIRY_MAX));
    } else if (text === "Authorization link (code included):") {
      expecting = "complete";
    } else if (text === "Link for entering the code manually:") {
      expecting = "manual";
    } else if ((match = /\(polling every (\d+) seconds\)/u.exec(text))) {
      poll = assign(poll, seconds(match[1] ?? "", POLL_MAX));
    }
  }

  function settle(): void {
    if (challenge !== null || failure !== null) return;
    if (code === undefined || complete === undefined || manual === undefined || poll === undefined) return;
    // Cross-check both URLs against the final code regardless of line order.
    verifyUrl(complete, true, code);
    verifyUrl(manual, false, code);
    challenge = Object.freeze({
      userCode: code, verificationUrl: manual, verificationCompleteUrl: complete,
      expiresInSeconds: expiry ?? EXPIRY_MAX, pollIntervalSeconds: poll,
    });
  }

  return {
    push(chunk: string): void {
      if (failure !== null) return;
      received += chunk.length;
      if (received > PROMPT_LIMIT) { fail("dws_prompt_oversize"); partial = ""; return; }
      partial += chunk;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      try {
        for (const item of lines) {
          if (failure !== null) break;
          line(item);
          settle();
        }
      } catch (error) {
        if (!(error instanceof Invalid)) throw error;
        fail("dws_prompt_invalid");
      }
    },
    challenge: () => challenge,
    failure: () => failure,
  };
}

// ---------------------------------------------------------------------------------------------
// JSON outputs
// ---------------------------------------------------------------------------------------------

function jsonObject(text: string): Record<string, unknown> {
  need(typeof text === "string" && text.length > 0 && text.length <= JSON_LIMIT);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Invalid(); }
  return plain(value);
}
function plain(value: unknown): Record<string, unknown> {
  need(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}
const own = (record: Record<string, unknown>, key: string): unknown => Object.hasOwn(record, key) ? record[key] : undefined;
function idText(value: unknown): string {
  need(typeof value === "string" && value.length >= 1 && value.length <= 512 && value.isWellFormed());
  need(!/[\u0000-\u001f\u007f-\u009f]/u.test(value));
  return value;
}
function optionalId(record: Record<string, unknown>, key: string): string | undefined {
  const value = own(record, key);
  return value === undefined ? undefined : idText(value);
}

export type DwsLoginResult =
  | Readonly<{ ok: true; corpId?: string; userId?: string }>
  | Readonly<{ ok: false; code?: "dws_login_unparsed" }>;

/**
 * Login stdout JSON (snake_case, report lines 52-62 and 81). `ok` means only that the CLI reported success.
 * It is NEVER identity proof: user_id may be absent and success:true does not establish who logged in.
 * Identity must come from a fresh get-self against the expected corpId:userId.
 */
export function parseDwsLoginResult(stdout: string): DwsLoginResult {
  try {
    const body = jsonObject(stdout);
    const success = own(body, "success");
    const authenticated = own(body, "authenticated");
    need(success === undefined || typeof success === "boolean");
    need(authenticated === undefined || typeof authenticated === "boolean");
    const corpId = optionalId(body, "corp_id");
    const userId = optionalId(body, "user_id");
    if (success !== true || authenticated === false) return { ok: false };
    return { ok: true, ...(corpId === undefined ? {} : { corpId }), ...(userId === undefined ? {} : { userId }) };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, code: "dws_login_unparsed" };
  }
}

export type DwsProfile = Readonly<{ corpId: string; userId: string; selector: string; organizationName?: string; userName?: string }>;
export type DwsProfileListResult =
  | Readonly<{ ok: true; profiles: DwsProfile[]; selected: DwsProfile }>
  | Readonly<{ ok: false; code: "dws_profile_unparsed" | "dws_profile_ambiguous" }>;

function profileOf(corpId: string | undefined, userId: string | undefined, entry: Record<string,unknown>): DwsProfile | null {
  if (corpId === undefined || userId === undefined || corpId.includes(":") || userId.includes(":")) return null;
  const organizationName = displayName({name:own(entry,"corpName")});
  const userName = displayName({name:own(entry,"userName")});
  return { corpId, userId, selector: `${corpId}:${userId}`, ...(organizationName && organizationName!==corpId ? {organizationName} : {}), ...(userName && userName!==userId ? {userName} : {}) };
}

/**
 * `profile list --format json` (camelCase, report line 83). The result names the one active profile:
 * the single `isCurrent` entry, else the entry named by `currentProfile`, else the only entry.
 * Several candidates without a marker are ambiguous; a bare corpId or "first profile" is never used.
 */
export function parseDwsProfileList(stdout: string): DwsProfileListResult {
  try {
    const body = jsonObject(stdout);
    need(own(body, "success") === true);
    const list = own(body, "profiles");
    need(Array.isArray(list) && list.length >= 1 && list.length <= 256);
    const entries = list.map(item => {
      const entry = plain(item);
      const name = own(entry, "profile");
      return {
        name: typeof name === "string" ? name : undefined,
        current: own(entry, "isCurrent") === true,
        profile: profileOf(optionalId(entry, "corpId"), optionalId(entry, "userId"), entry),
      };
    });
    const profiles = entries.flatMap(entry => entry.profile ? [entry.profile] : []);
    const flagged = entries.filter(entry => entry.current);
    if (flagged.length > 1) return { ok: false, code: "dws_profile_ambiguous" };
    let chosen = flagged[0];
    if (chosen === undefined) {
      const name = own(body, "currentProfile");
      const named = typeof name === "string" && name !== "" ? entries.filter(entry => entry.name === name) : [];
      if (named.length === 1) chosen = named[0];
      else if (entries.length === 1) chosen = entries[0];
    }
    if (chosen === undefined) return { ok: false, code: "dws_profile_ambiguous" };
    if (chosen.profile === null) return { ok: false, code: "dws_profile_unparsed" };
    return { ok: true, profiles, selected: chosen.profile };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, code: "dws_profile_unparsed" };
  }
}

export type DwsIdentity = Readonly<{ subjectId: string; displayName: string; organizationId: string }>;
export type DwsGetSelfResult =
  | Readonly<{ ok: true; identity: DwsIdentity }>
  | Readonly<{ ok: false; code: "dws_identity_mismatch" | "dws_identity_unparsed" }>;

const USER_ID_FIELDS = ["userId", "userid", "user_id", "orgUserId"] as const;
const NAME_FIELDS = ["orgUserName", "name", "userName", "displayName"] as const;

function displayName(record: Record<string, unknown>): string | undefined {
  for (const key of NAME_FIELDS) {
    const value = own(record, key);
    if (typeof value !== "string") continue;
    const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").replace(/\s+/gu, " ").trim();
    if (cleaned !== "" && cleaned.length <= 256 && cleaned.isWellFormed()) return cleaned;
  }
  return undefined;
}

/** One candidate person record, or null when ids are missing, mistyped or contradictory. */
function personRecord(value: unknown): { corpId: string; userId: string; name: string | undefined } | null {
  try {
    let record = plain(value);
    // The report documents the decoder's `orgEmployeeModel` wrapper (report line 87).
    const model = own(record, "orgEmployeeModel");
    if (model !== undefined) record = plain(model);
    const corpId = optionalId(record, "corpId");
    const found = new Set<string>();
    for (const key of USER_ID_FIELDS) { const id = optionalId(record, key); if (id !== undefined) found.add(id); }
    // unionId is deliberately not accepted: the report documents no such field.
    if (corpId === undefined || found.size !== 1) return null;
    return { corpId, userId: [...found][0] ?? "", name: displayName(record) };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return null;
  }
}

/**
 * `--profile <corpId:userId> contact user get-self --format json`. The real CLI envelope is UNOBSERVED
 * (report line 87), so this accepts a small closed set of candidates and otherwise fails strictly.
 *
 * subjectId is the provider userId (stable per person within the corp); organizationId is the corpId;
 * displayName is the name field in the response, else `expected.userName` (from the profile list), else the userId.
 * A record without its own corpId is never accepted: the organization is not inferred.
 */
export function parseDwsGetSelf(stdout: string, expected?: { corpId: string; userId: string; userName?: string }): DwsGetSelfResult {
  try {
    const body = jsonObject(stdout);
    // LIVE-CONFIRMED 2026-10-05: the real envelope is { result: [...] } (tests/fixtures/dws-1.0.62/03-get-self.stdout.json).
    // LIVE-CAPTURE: the { data: ... } and flat-record candidates are unconfirmed alternatives.
    const rootValue = own(body, "result") !== undefined ? own(body, "result")
      : own(body, "data") !== undefined ? own(body, "data") : body;
    // LIVE-CONFIRMED 2026-10-05: result[] is an array of { isAdmin, orgEmployeeModel }.
    // LIVE-CAPTURE: a single-object result is an unconfirmed alternative.
    const items: unknown[] = Array.isArray(rootValue) ? rootValue : [rootValue];
    need(items.length >= 1 && items.length <= 64);
    // LIVE-CONFIRMED 2026-10-05: the id is `userId` and the name is `orgUserName`, inside `orgEmployeeModel`, with its own `corpId`.
    // LIVE-CAPTURE: userid/user_id/orgUserId and name/userName/displayName are unconfirmed alternatives.
    const people = items.flatMap(item => { const person = personRecord(item); return person ? [person] : []; });
    need(people.length > 0);
    const sameCorp = expected ? people.filter(person => person.corpId === expected.corpId) : people;
    const matches = expected ? sameCorp.filter(person => person.userId === expected.userId) : sameCorp;
    if (matches.length !== 1) return { ok: false, code: "dws_identity_mismatch" };
    const person = matches[0];
    if (person === undefined) return { ok: false, code: "dws_identity_mismatch" };
    return {
      ok: true,
      identity: {
        subjectId: person.userId,
        displayName: person.name ?? displayName({ name: expected?.userName }) ?? person.userId,
        organizationId: person.corpId,
      },
    };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, code: "dws_identity_unparsed" };
  }
}
