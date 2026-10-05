#!/usr/bin/env bun
/**
 * Sanitise raw DWS live captures (see deploy/personal-providers/DWS-LIVE-CHECK.md) before they leave the machine.
 *
 *   bun scripts/dws-capture-sanitize.ts <raw-dir> <sanitised-dir>
 *
 * Guarantees (fail closed):
 *  - JSON files keep their structure and key names; only values change.
 *  - Corp ids / user ids become stable CORP_A / USER_A style placeholders everywhere they occur (JSON, stderr, argv).
 *  - Device user codes, token-like values (by key), callerUmt / other URL query values, bearer tokens, emails, phone
 *    numbers and any 32+ character token-like run are replaced by stable placeholders.
 *  - String values under keys containing name/title/content/text become "<redacted-text-N:S|M|L|X>" (length class).
 *  - A file that is not valid JSON is never copied verbatim: it gets line-level redaction (including "key": "value"
 *    pairs) instead. Binary or oversized files are skipped, not copied.
 *  - Before writing, the output is re-scanned for every original secret that was seen; any hit writes nothing and
 *    exits non-zero.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface SanitizeSummary {
  files: number;
  jsonFiles: number;
  fallbackFiles: number;
  skippedFiles: string[];
  corpIds: number;
  userIds: number;
  otherIds: number;
  userCodes: number;
  tokens: number;
  urlParams: number;
  texts: number;
  emails: number;
  phones: number;
  longRuns: number;
}

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const TOKEN_KEY = /token|secret|password|passwd|cookie|authorization|credential|api[_-]?key|signature|refresh|dek/i;
const CODE_KEY = /^(?:user|device)[_-]?code$/i;
const TEXT_KEY = /name|title|content|text/i;
const PROFILE_KEY = /profile$/i;
const PLACEHOLDER = /^(?:CORP|USER|ID|USERCODE)_[A-Z]+$|^<token-\d+>$/;
const SAFE_QUERY = new Set(["caller"]);

type IdKind = "corp" | "user" | "other";
function idKind(key: string): IdKind | null {
  const k = key.toLowerCase().replaceAll(/[_-]/g, "");
  if (!k.endsWith("id") && k !== "userid" && !k.endsWith("uid")) return null;
  if (k.includes("corp")) return "corp";
  if (/user|union|open|staff|emp|uid/.test(k)) return "user";
  if (/agent|machine|client|device|app|session|node|dentry|doc|task|todo/.test(k)) return "other";
  return null;
}

function letters(index: number): string {
  let n = index, out = "";
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return out;
}
class Registry {
  private maps = new Map<string, Map<string, string>>();
  secrets = new Set<string>();
  longSecrets = new Set<string>();
  get(category: string, original: string, make: (index: number) => string, secret = true): string {
    let map = this.maps.get(category);
    if (!map) { map = new Map(); this.maps.set(category, map); }
    let value = map.get(original);
    if (value === undefined) { value = make(map.size); map.set(original, value); }
    if (secret && original.length >= 4) this.secrets.add(original);
    return value;
  }
  size(category: string): number { return this.maps.get(category)?.size ?? 0; }
  entries(category: string): Array<[string, string]> { return [...(this.maps.get(category) ?? new Map())]; }
}

const lengthClass = (length: number) => (length <= 16 ? "S" : length <= 128 ? "M" : length <= 1024 ? "L" : "X");

class Sanitizer {
  readonly reg = new Registry();
  private runs = 0; private emails = 0; private phones = 0; private params = 0;

  corp(value: string) { return this.reg.get("corp", value, i => `CORP_${letters(i)}`); }
  user(value: string) { return this.reg.get("user", value, i => `USER_${letters(i)}`); }
  other(value: string) { return this.reg.get("other", value, i => `ID_${letters(i)}`); }
  code(value: string) { return PLACEHOLDER.test(value) ? value : this.reg.get("code", value, i => `USERCODE_${letters(i)}`); }
  token(value: string) { return PLACEHOLDER.test(value) ? value : this.reg.get("token", value, i => `<token-${i + 1}>`); }
  text(value: string) {
    return this.reg.get("text", value, i => `<redacted-text-${i + 1}:${lengthClass(value.length)}>`, false);
  }

  /** Learn ids and codes so they are replaced consistently everywhere, including free text. */
  learnKeyValue(key: string, value: unknown): void {
    if (typeof value !== "string" && typeof value !== "number") return;
    const text = String(value);
    if (text === "") return;
    const kind = idKind(key);
    if (kind === "corp") this.corp(text);
    else if (kind === "user") this.user(text);
    else if (kind === "other") this.other(text);
    else if (CODE_KEY.test(key)) this.code(text);
    else if (TOKEN_KEY.test(key)) this.token(text);
  }
  learnJson(value: unknown, key = ""): void {
    if (Array.isArray(value)) { for (const item of value) this.learnJson(item, key); return; }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) this.learnJson(v, k);
      return;
    }
    this.learnKeyValue(key, value);
  }
  learnText(text: string): void {
    for (const m of text.matchAll(/"([\w-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) this.learnKeyValue(m[1] ?? "", m[2]);
    for (const m of text.matchAll(/authorization code:\s*(\S+)/gi)) this.code(m[1] ?? "");
    for (const m of text.matchAll(/[?&]user_code=([^&\s"]+)/g)) {
      const raw = m[1] ?? "";
      this.code(raw);
      try { this.code(decodeURIComponent(raw.replaceAll("+", " "))); } catch { /* raw already learned */ }
    }
    for (const m of text.matchAll(/--profile[ =]([^\s:"']+):([^\s"']+)/g)) { this.corp(m[1] ?? ""); this.user(m[2] ?? ""); }
  }

  /** Known literals (ids, codes, tokens) in any text, longest first. */
  private literals(text: string): string {
    const pairs: Array<[string, string]> = [];
    for (const category of ["corp", "user", "other", "code", "token"]) {
      for (const [orig, ph] of this.reg.entries(category)) if (orig.length >= 4) pairs.push([orig, ph]);
    }
    pairs.sort((a, b) => b[0].length - a[0].length);
    let out = text;
    for (const [orig, ph] of pairs) out = out.split(orig).join(ph);
    return out;
  }

  /** Line-level redaction applied to every free-text string and to non-JSON files. */
  redactText(input: string): string {
    let text = this.literals(input);
    text = text.replaceAll(/(\bauthorization code:\s*)(\S+)/gi, (_m, p: string, c: string) => p + this.code(c));
    text = text.replaceAll(/([?&])([\w.-]+)=([^&\s"'<>]*)/g, (m, sep: string, key: string, value: string) => {
      if (SAFE_QUERY.has(key) || value === "") return m;
      if (key === "user_code") { this.params += 1; let d = value; try { d = decodeURIComponent(value.replaceAll("+", " ")); } catch { /* keep */ } return `${sep}${key}=${this.code(d)}`; }
      if (PLACEHOLDER.test(value)) return m;
      this.params += 1;
      return `${sep}${key}=${this.token(value)}`;
    });
    text = text.replaceAll(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme: string) => `${scheme} ${this.token(_m)}`);
    text = text.replaceAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, m => { this.emails += 1; this.reg.secrets.add(m); return "<email>"; });
    text = text.replaceAll(/(?<![\w])(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, m => { this.phones += 1; this.reg.secrets.add(m); return "<phone>"; });
    text = text.replaceAll(/[A-Za-z0-9_+=-]{32,}/g, m => { this.runs += 1; this.reg.longSecrets.add(m); return this.token(m); });
    text = text.replaceAll(/[A-Za-z0-9+/=]{32,}/g, m => {
      if (!/[a-z]/.test(m) || !/[A-Z]/.test(m) || !/\d/.test(m)) return m;
      this.runs += 1; this.reg.longSecrets.add(m); return this.token(m);
    });
    return text;
  }

  /** Fallback for files that are not valid JSON. */
  redactLines(input: string): string {
    this.learnText(input);
    const text = input.replaceAll(/("[\w-]*(?:name|title|content|text)[\w-]*"\s*:\s*")((?:[^"\\]|\\.)*)(")/gi,
      (_m, a: string, v: string, c: string) => a + this.text(v) + c);
    return text.split("\n").map(line => this.redactText(line)).join("\n");
  }

  private value(key: string, value: unknown, force: boolean): unknown {
    if (Array.isArray(value)) return value.map(item => this.value(key, item, force));
    if (value !== null && typeof value === "object") {
      const next = TEXT_KEY.test(key) && idKind(key) === null ? true : force;
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.value(k, v, next)]));
    }
    if (typeof value !== "string" && typeof value !== "number") return value;
    const kind = idKind(key);
    const text = String(value);
    if (kind !== null && text !== "") return kind === "corp" ? this.corp(text) : kind === "user" ? this.user(text) : this.other(text);
    if (CODE_KEY.test(key) && text !== "") return this.code(text);
    if (TOKEN_KEY.test(key) && text !== "") return this.token(text);
    if (typeof value !== "string") return value;
    if (force || TEXT_KEY.test(key)) return value === "" ? value : this.text(value);
    const redacted = this.redactText(value);
    if (PROFILE_KEY.test(key) && redacted !== "" && !/CORP_|USER_/.test(redacted)) return this.text(value);
    return redacted;
  }
  json(value: unknown): unknown { return this.value("", value, false); }

  counts() {
    return {
      corpIds: this.reg.size("corp"), userIds: this.reg.size("user"), otherIds: this.reg.size("other"),
      userCodes: this.reg.size("code"), tokens: this.reg.size("token"), texts: this.reg.size("text"),
      urlParams: this.params, emails: this.emails, phones: this.phones, longRuns: this.runs,
    };
  }
  leaks(output: string): string[] {
    const found: string[] = [];
    for (const secret of this.reg.secrets) if (output.includes(secret)) found.push("known secret of length " + secret.length);
    for (const run of this.reg.longSecrets) if (output.includes(run)) found.push("token-like run of length " + run.length);
    for (const [orig] of this.reg.entries("text")) if (orig.length >= 8 && output.includes(orig)) found.push("redacted text of length " + orig.length);
    return found;
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [];
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
}
function nonEmptyDir(path: string): boolean {
  try { return readdirSync(path).length > 0; } catch { return false; }
}

export function sanitizeCaptureDir(inputDir: string, outputDir: string): SanitizeSummary {
  const input = resolve(inputDir), output = resolve(outputDir);
  if (!existsSync(input) || !statSync(input).isDirectory()) throw new Error("input is not a directory");
  if (output === input || output.startsWith(input + sep) || input.startsWith(output + sep)) throw new Error("input and output must not overlap");
  if (nonEmptyDir(output)) throw new Error("output directory must be empty or absent");

  const files = walk(input).sort();
  const sanitizer = new Sanitizer();
  const skipped: string[] = [];
  const loaded: Array<{ rel: string; text: string; json: { value: unknown } | null }> = [];
  for (const path of files) {
    const rel = relative(input, path);
    const buffer = readFileSync(path);
    if (buffer.length > MAX_FILE_BYTES || buffer.includes(0)) { skipped.push(rel); continue; }
    const text = buffer.toString("utf8");
    let json: { value: unknown } | null = null;
    try { json = { value: JSON.parse(text) }; } catch { json = null; }
    loaded.push({ rel, text, json });
  }
  // Pass 1: learn every id, code and token across all files so replacements are consistent everywhere.
  for (const file of loaded) {
    if (file.json) sanitizer.learnJson(file.json.value);
    sanitizer.learnText(file.text);
  }
  // Pass 2: write.
  const written: Array<{ path: string; text: string }> = [];
  let jsonFiles = 0, fallbackFiles = 0;
  for (const file of loaded) {
    let out: string;
    if (file.json) { jsonFiles += 1; out = JSON.stringify(sanitizer.json(file.json.value), null, 2) + "\n"; }
    else { fallbackFiles += 1; out = sanitizer.redactLines(file.text); }
    written.push({ path: join(output, file.rel), text: out });
  }
  // Fail closed: nothing original may remain.
  const leaked = written.flatMap(item => sanitizer.leaks(item.text));
  if (leaked.length) throw new Error("sanitiser self-check failed, nothing written: " + [...new Set(leaked)].join("; "));
  for (const item of written) {
    mkdirSync(dirname(item.path), { recursive: true });
    writeFileSync(item.path, item.text, { mode: 0o600 });
  }
  return { files: written.length, jsonFiles, fallbackFiles, skippedFiles: skipped, ...sanitizer.counts() };
}

export function renderSummary(summary: SanitizeSummary): string {
  return [
    `files written: ${summary.files} (json ${summary.jsonFiles}, line-redacted non-json ${summary.fallbackFiles})`,
    `skipped (binary/oversize, NOT copied): ${summary.skippedFiles.length}${summary.skippedFiles.length ? " -> " + summary.skippedFiles.join(", ") : ""}`,
    `corp ids -> CORP_*: ${summary.corpIds}`, `user ids -> USER_*: ${summary.userIds}`, `other ids -> ID_*: ${summary.otherIds}`,
    `device user codes: ${summary.userCodes}`, `token values: ${summary.tokens}`, `url query values: ${summary.urlParams}`,
    `text values (name/title/content/text): ${summary.texts}`, `emails: ${summary.emails}`, `phones: ${summary.phones}`,
    `32+ char token-like runs: ${summary.longRuns}`,
  ].join("\n");
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || process.argv.length > 4) {
    console.error("usage: bun scripts/dws-capture-sanitize.ts <raw-dir> <sanitised-dir>");
    process.exit(2);
  }
  try {
    console.log(renderSummary(sanitizeCaptureDir(input, output)));
    console.log("\nReview the output once by eye before sending. Never send the raw directory.");
  } catch (error) {
    console.error("FAILED: " + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
