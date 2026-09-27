import { createHmac } from "node:crypto";
import { isIP } from "node:net";

import { createDingTalkFetch, type DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";

/**
 * DingTalk custom-robot webhook protocol and presentation.
 *
 * A custom robot is an outbound-only delivery target (a peer of a
 * conversation), never a Channel: it has no inbound frames, no conversation
 * identity and no callbacks. See
 * docs/superpowers/specs/2026-09-27-robot-delivery-targets-design.md.
 */
export const ROBOT_SEND_URL = "https://oapi.dingtalk.com/robot/send";
/** DingTalk bans a robot for ten minutes past 20 messages per minute. */
export const ROBOT_MINUTE_LIMIT = 20;
export const ROBOT_DEFAULT_RATE_PER_MINUTE = 15;
export const ROBOT_MAX_RATE_PER_MINUTE = 19;
export const ROBOT_BAN_MS = 10 * 60_000;
/**
 * Conservative body ceiling in UTF-8 bytes. The provider limit is unverified
 * (live gate item 3); oversize bodies are rejected up front, never truncated.
 */
export const ROBOT_MAX_BODY_BYTES = 18_000;
export const ROBOT_MAX_TITLE_CHARS = 120;
export const ROBOT_MAX_LINKS = 3;

export type RobotSecurityMode = "sign" | "keyword";

export interface RobotCredential {
  accessToken: string;
  secret?: string;
  keyword?: string;
}

export interface RobotLink {
  title: string;
  url: string;
}

export type RobotPayload =
  | { msgtype: "markdown"; markdown: { title: string; text: string } }
  | {
    msgtype: "actionCard";
    actionCard: {
      title: string;
      text: string;
      singleTitle?: string;
      singleURL?: string;
      btnOrientation?: "0" | "1";
      btns?: Array<{ title: string; actionURL: string }>;
    };
  };

export type RobotSendOutcome =
  | { kind: "delivered" }
  | { kind: "transient"; errcode: number; message: string }
  | { kind: "throttled"; errcode: number; message: string }
  /** Security/token failure: suspend the robot until its credential is rotated. */
  | { kind: "robot_rejected"; errcode: number; message: string }
  /** Any other business rejection: dead-letter this message only. */
  | { kind: "message_rejected"; errcode: number; message: string }
  | { kind: "outcome_unknown"; message: string };

export class RobotContentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RobotContentError";
    this.code = code;
  }
}

/** DingTalk 加签: HMAC-SHA256 keyed by the secret over `${timestamp}\n${secret}`, Base64, URL-encoded. */
export function signRobotRequest(timestamp: number, secret: string): string {
  return encodeURIComponent(
    createHmac("sha256", secret).update(`${timestamp}\n${secret}`, "utf8").digest("base64"),
  );
}

export function robotSendUrl(credential: RobotCredential, timestamp: number): string {
  const url = new URL(ROBOT_SEND_URL);
  url.searchParams.set("access_token", credential.accessToken);
  if (credential.secret !== undefined && credential.secret !== "") {
    url.searchParams.set("timestamp", String(timestamp));
    // Already URL-encoded; append verbatim so URLSearchParams does not double-encode.
    return `${url.toString()}&sign=${signRobotRequest(timestamp, credential.secret)}`;
  }
  return url.toString();
}

/**
 * errcode is the only trustworthy signal: DingTalk answers HTTP 200 for
 * business failures. 410100 is the ten-minute ban; security and token
 * failures suspend the robot until its credential is rotated.
 */
/** Security/credential failures (keyword, signature, IP allowlist, token). */
export const ROBOT_SECURITY_ERRCODES: readonly number[] = Object.freeze([310000, 300001, 300005, 400101, 400102, 430101]);

/**
 * errcode is the only trustworthy signal: DingTalk answers HTTP 200 for
 * business failures. 410100 is the ten-minute ban; security and token
 * failures suspend the robot until its credential is rotated; any other
 * rejection fails only the message.
 */
export function classifyRobotErrcode(errcode: number): Exclude<RobotSendOutcome["kind"], "outcome_unknown"> {
  if (errcode === 0) return "delivered";
  if (errcode === 410100) return "throttled";
  if (errcode === -1) return "transient";
  if (ROBOT_SECURITY_ERRCODES.includes(errcode)) return "robot_rejected";
  return "message_rejected";
}

export function redactRobotText(text: string, credential: RobotCredential): string {
  let value = text;
  for (const secret of [credential.accessToken, credential.secret ?? "", credential.keyword ?? ""]) {
    if (secret.length >= 4) value = value.split(secret).join("[REDACTED]");
  }
  return value
    .replace(/access_token=[^&\s"]+/gu, "access_token=[REDACTED]")
    .replace(/sign=[^&\s"]+/gu, "sign=[REDACTED]");
}

/** Failures that happen before any request byte can reach DingTalk. */
const PRE_SEND_ERROR = /ECONNREFUSED|ConnectionRefused|FailedToOpenSocket|ENOTFOUND|EAI_AGAIN|getaddrinfo|ENETUNREACH|EHOSTUNREACH|DNS|could not resolve|Unable to connect/iu;
const ROBOT_REQUEST_TIMEOUT_MS = 15_000;

function preSendFailure(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  // The transport proved the request never reached fetch (aborted during DNS).
  if (code === "ENOTSENT") return true;
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return PRE_SEND_ERROR.test(`${code} ${message}`) && !/abort|timed? ?out/iu.test(message);
}

/**
 * Races `work` against a deadline. On timeout the controller is aborted, so
 * the underlying request (or a still-pending DNS lookup) is cancelled rather
 * than left to send after the caller has recorded outcome_unknown.
 */
async function withDeadline<T>(work: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("robot response timed out"), { name: "TimeoutError" }));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Send one payload. Only a failure before the request left (connect/DNS) is
 * transient. Anything after dispatch without a readable errcode — timeouts,
 * resets, gateway pages — is outcome_unknown: DingTalk has no idempotency key
 * and a retry could duplicate the message. errcode alone decides success.
 */
export async function sendRobotMessage(input: {
  credential: RobotCredential;
  payload: RobotPayload;
  transport?: DingTalkFetch;
  now?: () => number;
}): Promise<RobotSendOutcome> {
  const transport = input.transport ?? createDingTalkFetch(fetch, undefined, ROBOT_REQUEST_TIMEOUT_MS);
  const now = input.now ?? Date.now;
  const redact = (value: string) => redactRobotText(value, input.credential).slice(0, 2_000);
  let status: number;
  let raw: string;
  const controller = new AbortController();
  try {
    // One deadline covers the request and reading the body, so a stalled
    // response can never outlive the delivery lease.
    ({ status, raw } = await withDeadline((async () => {
      const response = await transport(robotSendUrl(input.credential, now()), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input.payload),
        signal: controller.signal,
      });
      return { status: response.status, raw: await response.text() };
    })(), ROBOT_REQUEST_TIMEOUT_MS + 1_000, controller));
  } catch (error) {
    const detail = redact(error instanceof Error ? error.message : String(error));
    if (preSendFailure(error)) return { kind: "transient", errcode: -1, message: `robot connection failed before sending: ${detail}` };
    return { kind: "outcome_unknown", message: `robot request failed after dispatch: ${detail}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "outcome_unknown", message: redact(`robot answered http ${status} without a DingTalk result: ${raw.slice(0, 300)}`) };
  }
  // A body that is valid JSON but not an object (null, a number, an array)
  // carries no errcode: the message may have been posted, so it is unknown.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "outcome_unknown", message: redact(`robot answered http ${status} with a non-object body: ${raw.slice(0, 300)}`) };
  }
  if (!("errcode" in parsed) || typeof parsed.errcode !== "number") {
    return { kind: "outcome_unknown", message: redact(`robot answered http ${status} without an errcode`) };
  }
  const errcode = parsed.errcode;
  const errmsg = "errmsg" in parsed && typeof parsed.errmsg === "string" ? parsed.errmsg : "";
  const kind = classifyRobotErrcode(errcode);
  if (kind === "delivered") return { kind: "delivered" };
  return { kind, errcode, message: redact(`robot rejected the message (http ${status}, errcode ${errcode}): ${errmsg}`) };
}

// ── Presentation ────────────────────────────────────────────────────────────

/** IPv4 ranges that are not public unicast (RFC 6890 special-purpose, multicast, reserved). */
const NON_PUBLIC_V4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16],
  [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24], [0xc0586300, 24], [0xc0a80000, 16],
  [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
];

function publicIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  const value = ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
  return !NON_PUBLIC_V4.some(([base, bits]) => (value >>> (32 - bits)) === (base >>> (32 - bits)));
}

const NON_PUBLIC_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".corp", ".intranet"];

/**
 * Whether a URL is an HTTPS address group members can plausibly open and
 * that cannot point readers' clients at private infrastructure. IPv6 literals
 * are refused outright (embedded IPv4 forms make them hard to classify).
 */
export function publicHttpsUrl(raw: string): URL | null {
  let url: URL;
  try {
    // Check before URL normalization can discard malformed path segments
    // (for example /%FF/../ok). Never repair an undecodable destination.
    decodeURIComponent(raw);
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (host === "" || host.startsWith("[") || isIP(host) === 6) return null;
  if (isIP(host) === 4) return publicIpv4(host) ? url : null;
  if (!host.includes(".") || host === "localhost" || NON_PUBLIC_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  return url;
}

/** Accept only public HTTPS links that group members can plausibly open. */
export function validateRobotLink(link: { title?: unknown; url?: unknown }): RobotLink {
  const title = typeof link.title === "string" ? link.title.trim() : "";
  const raw = typeof link.url === "string" ? link.url.trim() : "";
  if (title === "" || title.length > 40) throw new RobotContentError("link_invalid", "Each link needs a title of 1-40 characters");
  const url = publicHttpsUrl(raw);
  if (url === null) throw new RobotContentError("link_invalid", "Link URL must be a public HTTPS address without credentials");
  if (url.href.length > 2_000) throw new RobotContentError("link_invalid", "Link URL is too long");
  return { title: sanitizeRobotInline(title), url: url.href };
}

/**
 * One inline link or image in any title form CommonMark accepts: a bare or
 * <angle> destination (balanced parentheses allowed) and an optional "…",
 * '…' or (…) title. Groups: 1 = "!" for an image, 2 = label, 3 = destination.
 */
const INLINE_LINK = /(!?)\[([^[\]]*)\]\(\s*(<[^<>\n]*>|(?:[^()\s]|\([^()]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/gu;
const PLACEHOLDER = /\u0000(\d+)\u0000/gu;

function linkTarget(destination: string): string {
  const value = destination.trim();
  return value.startsWith("<") && value.endsWith(">") ? value.slice(1, -1).trim() : value;
}

/**
 * Anything still shaped like an image or a link after the recognised forms
 * were handled (unusual titles, nested brackets) is broken apart, so no
 * renderer can turn it into a fetch or a click the host did not check.
 */
function defangLinkSyntax(value: string): string {
  return value.replace(/!\[/gu, "[").replace(/\]\s*\(/gu, "] (");
}

/** Single-line text (titles, button labels): no images, HTML or link syntax. */
export function sanitizeRobotInline(input: string): string {
  let value = input.replace(/\u0000/gu, "").replace(/<!--[\s\S]*?(-->|$)/gu, "");
  for (let pass = 0; pass < 3; pass += 1) {
    const next = value.replace(INLINE_LINK, (_match, bang: string, label: string) => bang === "!" ? "" : label);
    if (next === value) break;
    value = next;
  }
  return defangLinkSyntax(value.replace(/<\/?[a-z!][^>]*>/giu, ""))
    .replace(/\s+/gu, " ")
    .replace(/^[\s#>*+\-]+/u, "")
    .trim();
}

function tableToList(lines: string[]): string[] {
  const rows = lines
    .map((line) => line.trim().replace(/^\||\|$/gu, "").split("|").map((cell) => cell.trim()))
    .filter((cells) => !cells.every((cell) => /^:?-{2,}:?$/u.test(cell) || cell === ""));
  if (rows.length === 0) return [];
  const [header, ...body] = rows;
  if (body.length === 0) return [`- ${header!.join(" / ")}`];
  return body.map((cells) => `- ${cells.map((cell, index) => header![index] ? `${header![index]}：${cell}` : cell).join("；")}`);
}

/**
 * Restrict Agent Markdown to the subset DingTalk renders reliably: headings,
 * bold, quotes, lists and links survive; tables become key:value lists; fenced
 * code becomes quoted backticked lines; HTML and images are removed (an image
 * URL would make every reader's client fetch an external address).
 */
export function sanitizeRobotMarkdown(input: string): string {
  const lines = input.replace(/\r\n?/gu, "\n").split("\n");
  const output: string[] = [];
  let fence: string[] | null = null;
  let table: string[] = [];
  const flushTable = () => {
    if (table.length > 0) output.push(...tableToList(table));
    table = [];
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/u.test(line)) {
      if (fence === null) { flushTable(); fence = []; } else {
        output.push(...fence.map((code) => `> \`${code.replaceAll("`", "'")}\``));
        fence = null;
      }
      continue;
    }
    if (fence !== null) { fence.push(line); continue; }
    if (/^\s*\|.*\|\s*$/u.test(line)) { table.push(line); continue; }
    flushTable();
    output.push(line);
  }
  if (fence !== null) output.push(...fence.map((code) => `> \`${code.replaceAll("`", "'")}\``));
  flushTable();
  let text = output.join("\n")
    .replace(/\u0000/gu, "")
    .replace(/<!--[\s\S]*?(-->|$)/gu, "")
    // Reference-style images and every link/image definition.
    .replace(/!\[[^\]]*\]\[[^\]]*\]/gu, "")
    .replace(/^ {0,3}\[[^\]]+\]:\s*\S.*$/gmu, "")
    .replace(/<\/?[a-z!][^>]*>/giu, "");
  // Inline images are dropped; body links must meet the same public-HTTPS
  // rule as buttons (others keep only their text). Accepted links are
  // re-emitted in one canonical form and parked while leftovers are defanged.
  const kept: string[] = [];
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text.replace(INLINE_LINK, (_match, bang: string, label: string, destination: string) => {
      if (bang === "!") return "";
      const url = publicHttpsUrl(linkTarget(destination));
      if (url === null) return label;
      kept.push(`[${defangLinkSyntax(label)}](${url.href})`);
      return `\u0000${kept.length - 1}\u0000`;
    });
    if (next === text) break;
    text = next;
  }
  return defangLinkSyntax(text)
    .replace(PLACEHOLDER, (_match, index: string) => kept[Number(index)] ?? "")
    // The host appends the only attribution line; a body line that imitates it is quoted.
    .replace(/^(\s*)(——|--\s)/gmu, "$1> $2")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function robotBodyBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Host-side rendering: the Agent supplies title, text and optional links; the
 * host picks msgtype. No links → markdown; one → single-button actionCard;
 * two or three → vertical multi-button actionCard. The attribution footer (and
 * the keyword for keyword-mode robots) is appended by the host, never the model.
 */
export function renderRobotPayload(input: {
  title: string;
  text: string;
  links: readonly RobotLink[];
  footer: string;
  keyword?: string;
}): RobotPayload {
  const title = sanitizeRobotInline(input.title);
  if (title === "" || title.length > ROBOT_MAX_TITLE_CHARS) {
    throw new RobotContentError("title_invalid", `Title must be 1-${ROBOT_MAX_TITLE_CHARS} characters`);
  }
  if (input.links.length > ROBOT_MAX_LINKS) throw new RobotContentError("link_invalid", `At most ${ROBOT_MAX_LINKS} links`);
  const body = sanitizeRobotMarkdown(input.text);
  if (body === "") throw new RobotContentError("text_invalid", "Message text must not be empty");
  const keyword = input.keyword?.trim() ?? "";
  // The footer carries names (Agent, requester nickname) that are not the
  // model's text but are still untrusted: they get the single-line rules.
  const footer = sanitizeRobotInline(input.footer);
  const footerLine = [footer, keyword === "" || footer.includes(keyword) ? "" : keyword]
    .filter(Boolean).join(" · ");
  const text = input.links.length === 0
    ? `${body}\n\n---\n${footerLine}`
    : `### ${title}\n\n${body}\n\n---\n${footerLine}`;
  if (robotBodyBytes(text) > ROBOT_MAX_BODY_BYTES) {
    throw new RobotContentError("text_too_long", `Message exceeds ${ROBOT_MAX_BODY_BYTES} bytes; shorten it`);
  }
  if (input.links.length === 0) return { msgtype: "markdown", markdown: { title, text } };
  if (input.links.length === 1) {
    return {
      msgtype: "actionCard",
      actionCard: { title, text, singleTitle: input.links[0]!.title, singleURL: input.links[0]!.url },
    };
  }
  return {
    msgtype: "actionCard",
    actionCard: {
      title,
      text,
      btnOrientation: "0",
      btns: input.links.map((link) => ({ title: link.title, actionURL: link.url })),
    },
  };
}
