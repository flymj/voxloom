export { parseA1AuthorizationOutput, validateA1Callback, type A1AuthorizationChallenge, type A1CallbackFields } from "../../../plugins/a1/auth/protocol.ts";
import { dwsCliContract } from "./dws-cli-contract.ts";

/** Owner-only device prompt; not evidence of authentication. */
export type DwsAuthorizationChallenge = Readonly<{
  verificationUrl: string;
  verificationCompleteUrl: string;
  userCode: string;
  expiresInSeconds: number;
  pollIntervalSeconds: number;
}>;

const DEVICE_BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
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

/** Only observed DWS device prompts. No success/identity/refresh inference. */
export function parseDwsAuthorizationOutput(version: string, output: string): DwsAuthorizationChallenge {
  requireContract(dwsCliContract(version));
  const lines = outputLines(version, version, output);
  if(lines.length===14 && lines[13]==="")lines.pop();
  if(lines.length===13){
    requireContract(lines[0]==="● Step 1: Requesting device authorization code..." && lines[11]==="● Step 2: Waiting for user authorization...");
    requireContract([1,4,7,10].every(i=>lines[i]===""));
    requireContract(lines[5]==="  Authorization link (code included):" && lines[8]==="  Link for entering the code manually:");
    const verificationCompleteUrl=lines[6]!,verificationUrl=lines[9]!;
    const userCode=capture(lines[2],/^  authorization code: +(\S+)$/);
    token(userCode,128);
    const complete=officialQuery(verificationCompleteUrl,DEVICE_BASE,["caller","callerUmt","user_code"]);
    const manual=officialQuery(verificationUrl,DEVICE_BASE,["caller","callerUmt"]);
    requireContract(complete.get("user_code")===userCode && complete.get("caller")==="dws" && manual.get("caller")==="dws");
    const callerUmt=manual.get("callerUmt");
    token(callerUmt,4096);
    requireContract(complete.get("callerUmt")===callerUmt);
    const expiresInSeconds=Number(capture(lines[3],/^  Authorization code will expire in ([1-9]\d{0,5}) seconds\.$/));
    const pollIntervalSeconds=Number(capture(lines[12],/^  \(polling every ([1-9]\d{0,5}) seconds\)$/));
    requireContract(pollIntervalSeconds<=expiresInSeconds);
    return Object.freeze({verificationUrl,verificationCompleteUrl,userCode,expiresInSeconds,pollIntervalSeconds});
  }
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
