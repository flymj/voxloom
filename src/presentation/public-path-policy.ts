import {
  redactSensitiveText,
  sensitiveStreamCandidateStart,
} from "../secrets/credential-store.ts";
import { systemPathRoots } from "../config/paths.ts";

const HIDDEN_PATH = "本地文件";
const MAX_PUBLIC_TEXT_BYTES = 512 * 1024;
const MAX_ALLOWED_PATHS = 256;
const MAX_ALLOWED_PATH_BYTES = 2 * 1024;
const MAX_ALLOWED_PATH_TOTAL_BYTES = 64 * 1024;
const CODE_FENCE = /^\s*(?:`{3,}|~{3,})/u;
const CODE_FENCE_PREFIX = /^\s*(?:`{1,3}|~{1,3})$/u;
const UNC_PATH = /\\\\(?:[A-Za-z0-9._$-]|\p{Cf})+\\(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+(?:\\(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+)*/gu;
const WINDOWS_DRIVE_PATH = /\b[A-Za-z]:\\(?:(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+\\)*(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+/gu;
const POSIX_PATH = /(^|[\s("'`=\[>]|:(?!\/\/))(\/+(?:(?:[^/\s"'\x60<>()[\]{}:]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+\/)*(?:[^/\s"'\x60<>()[\]{}:,]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+)/gmu;
const STRICT_POSIX_PATH = /\/+(?:(?:[^/\s"'\x60<>()[\]{}:]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+\/)*(?:[^/\s"'\x60<>()[\]{}:,;!?，。、；：！？]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+/gu;
const RELATIVE_PATH = /(?:^|(?<=[\s("'`=\[>{]))(?:[A-Za-z0-9._~@%+\-]+[\/\\])+[A-Za-z0-9._~@%+\-]+/gmu;
const QUOTED_VALUE = /(["'`])([^\n]*?)\1/gu;
const URL_PREFIX = /[A-Za-z][A-Za-z0-9+.-]*:$/u;
const COMMON_PATH_ROOTS = new Set([
  "app", "bin", "build", "config", "dist", "docs", "examples", "lib",
  "packages", "scripts", "src", "test", "tests", "tools",
]);

export interface PublicPathRoot {
  path: string;
  displayName?: string;
}

export interface PublicPathPolicyOptions {
  roots?: PublicPathRoot[];
  /**
   * Machine-local prefixes that stay hidden even when code paths are
   * disclosed, so a code block can never reveal where the checkout lives.
   * These are never relativized, hence plain paths without a display name.
   */
  systemRoots?: readonly string[];
  knownSecrets?: readonly string[];
  discloseCodePaths?: boolean;
  allowedPathLiterals?: readonly string[];
  /**
   * `all` (default) keeps the historical behaviour of redacting whatever word
   * follows a sensitive label. `secret-shaped` keeps ordinary prose readable
   * and only redacts values that look like a credential.
   */
  secretLabelValues?: "all" | "secret-shaped";
  /**
   * `true` (default) hides every absolute POSIX path, which is what makes a
   * stream split right before a slash fail closed. `false` hides only the
   * machine-local roots (home, data directory, executable, UNC, drive paths)
   * and keeps other absolute paths readable, so API routes such as
   * `/v1.0/card/streaming` survive in an answer.
   */
  hideUnknownAbsolutePaths?: boolean;
}

interface NormalizedRoot {
  path: string;
  comparison: string;
  separator: "/" | "\\";
  displayName: string;
  alwaysHidden: boolean;
}

/**
 * Fence detection is shared with PublicStreamProjector so whole-text and
 * line-by-line sanitization cannot disagree about what counts as code.
 */
export function isCodeFenceLine(line: string): boolean {
  return CODE_FENCE.test(line);
}

/**
 * True for a newline-less fragment that is a fence line, or could still grow
 * into one. The projector holds such a fragment back so the fence toggle only
 * ever happens on a complete line — otherwise a chunk boundary right after a
 * fence would invert the code/prose state of everything that follows.
 */
export function mayBecomeCodeFenceLine(fragment: string): boolean {
  return CODE_FENCE.test(fragment) || CODE_FENCE_PREFIX.test(fragment);
}

function normalizeRoot(root: PublicPathRoot, alwaysHidden: boolean): NormalizedRoot {
  const separator = root.path.includes("\\") ? "\\" : "/";
  const path = root.path.replace(/[\\/]+$/u, "");
  if (path === "" || (separator === "/" && !path.startsWith("/"))) {
    throw new Error("public path root must be absolute");
  }
  if (separator === "\\" && !/^(?:[A-Za-z]:\\|\\\\)/u.test(path)) {
    throw new Error("public path root must be absolute");
  }
  return {
    path,
    // An always-hidden root is matched case-insensitively on every platform:
    // the deployments that matter run on case-insensitive filesystems, where
    // /Users/Name and /Users/name are the same directory and a model can emit
    // either spelling.
    comparison: alwaysHidden || separator === "\\" ? path.toLowerCase() : path,
    separator,
    displayName: root.displayName?.trim() || "项目目录",
    alwaysHidden,
  };
}

function isAbsolutePath(value: string): boolean {
  return /^\/+[^/]/u.test(value) ||
    /^[A-Za-z]:\\[^\\]/u.test(value) ||
    /^\\\\(?:[A-Za-z0-9._$-]|\p{Cf})+\\[^\s\\]/u.test(value);
}

function isLikelyRelativePath(value: string): boolean {
  const normalized = value.replace(/\p{Cf}/gu, "");
  if (/^(?:\.\.?[\/\\]|~\/)[^\/\\]/u.test(normalized)) return true;
  const segments = normalized.split(/[\/\\]+/u);
  if (segments.length < 2 || segments.some((segment) => segment === "")) return false;
  const first = segments[0]!.toLowerCase();
  const last = segments.at(-1)!.replace(/:\d+(?:-\d+)?$/u, "");
  return segments.length > 2 || COMMON_PATH_ROOTS.has(first) ||
    /^\.[A-Za-z0-9_-]+$/u.test(last) || /\.[A-Za-z0-9]{1,16}$/u.test(last);
}

function isFilesystemPathLiteral(value: string): boolean {
  const normalized = value.replace(/\p{Cf}/gu, "");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(normalized)) return false;
  if (/\s/u.test(normalized)) {
    return isAbsolutePath(normalized) || /^(?:\.\.?[\/\\]|~\/)/u.test(normalized);
  }
  return isAbsolutePath(normalized) || isLikelyRelativePath(normalized);
}

interface PathLiteralSpan {
  start: number;
  end: number;
  value: string;
}

function pathLiteralSpans(value: string): PathLiteralSpan[] {
  const candidates: PathLiteralSpan[] = [];
  const add = (start: number, candidate: string) => {
    if (!isFilesystemPathLiteral(candidate)) return;
    candidates.push({ start, end: start + candidate.length, value: candidate });
  };
  for (const match of value.matchAll(QUOTED_VALUE)) {
    const candidate = match[2] ?? "";
    add((match.index ?? 0) + 1, candidate);
  }
  for (const pattern of [UNC_PATH, WINDOWS_DRIVE_PATH, RELATIVE_PATH, STRICT_POSIX_PATH]) {
    for (const match of value.matchAll(pattern)) {
      const candidate = match[0];
      const start = match.index ?? 0;
      if (pattern === STRICT_POSIX_PATH) {
        const previous = start === 0 ? "" : value.slice(0, start).at(-1)!;
        if (previous === "<" || /[\p{L}\p{N}_.~\/\\-]/u.test(previous)) continue;
        if (URL_PREFIX.test(value.slice(0, start))) continue;
      }
      add(start, candidate);
    }
  }
  const spans: PathLiteralSpan[] = [];
  for (const candidate of candidates.sort((left, right) =>
    left.start - right.start || right.end - left.end)) {
    if (!spans.some((span) => candidate.start < span.end && candidate.end > span.start)) {
      spans.push(candidate);
    }
  }
  return spans;
}

export function extractFilePathLiterals(value: string): string[] {
  return safeAllowedPathLiterals(pathLiteralSpans(value).map((span) => span.value));
}

export function safeAllowedPathLiterals(
  values: readonly string[],
  knownSecrets: readonly string[] = [],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const value of values) {
    const path = value.trim();
    const size = Buffer.byteLength(path, "utf8");
    if (
      path === "" || seen.has(path) || !isFilesystemPathLiteral(path) ||
      redactSecrets(path, knownSecrets) !== path ||
      size > MAX_ALLOWED_PATH_BYTES || bytes + size > MAX_ALLOWED_PATH_TOTAL_BYTES
    ) continue;
    seen.add(path);
    result.push(path);
    bytes += size;
    if (result.length >= MAX_ALLOWED_PATHS) break;
  }
  return result;
}

/**
 * Escape a root into a pattern that still matches when invisible format
 * characters are interleaved between its characters — otherwise a zero-width
 * space splits a system root in two and the tail renders as the real path.
 * Stripping format characters from the text instead is not an option: U+200D
 * carries emoji ZWJ sequences, which are user-visible content.
 */
function rootPattern(root: NormalizedRoot): string {
  return [...root.path]
    .map((character) => character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(String.raw`\p{Cf}*`);
}

function truncateUtf8(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  let bytes = 0;
  let result = "";
  for (const codePoint of value) {
    const size = Buffer.byteLength(codePoint, "utf8");
    if (bytes + size > maximumBytes) break;
    result += codePoint;
    bytes += size;
  }
  return result;
}

function redactSecrets(value: string, knownSecrets: readonly string[], labelValues: "all" | "secret-shaped" = "all"): string {
  const clean = redactSensitiveText(value, knownSecrets, { labelValues });
  // The strict path keeps its historical extra pass; the reply path already got
  // the same labels from credential-store with a credential-shaped test.
  return labelValues === "all"
    ? clean.replace(
      /\b(token|secret|api[_ -]?key|password)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1$2[REDACTED]",
    )
    : clean;
}

function trailingBackticks(value: string): string {
  return /`+$/u.exec(value)?.[0] ?? "";
}

function hiddenPath(value: string): string {
  return `${HIDDEN_PATH}${trailingBackticks(value)}`;
}

interface CodeSegment {
  text: string;
  code: boolean;
}

function splitCodeSegments(value: string): CodeSegment[] {
  const lines = value.split("\n");
  const segments: CodeSegment[] = [];
  let buffer = "";
  let inside = false;
  const flush = () => {
    if (buffer === "") return;
    segments.push({ text: buffer, code: inside });
    buffer = "";
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const terminator = index === lines.length - 1 ? "" : "\n";
    if (CODE_FENCE.test(line)) {
      flush();
      segments.push({ text: `${line}${terminator}`, code: false });
      inside = !inside;
      continue;
    }
    buffer += `${line}${terminator}`;
  }
  flush();
  return segments;
}

export class PublicPathPolicy {
  readonly #roots: NormalizedRoot[];
  readonly #knownSecrets: readonly string[];
  readonly #discloseCodePaths: boolean;
  readonly #allowedPathLiterals: ReadonlySet<string> | null;
  readonly #placeholderPrefix: string;
  readonly #secretLabelValues: "all" | "secret-shaped";
  readonly #hideUnknownAbsolutePaths: boolean;

  constructor(options: PublicPathPolicyOptions = {}) {
    const systemRoots = options.systemRoots ?? [];
    // Disclosure without a machine-root floor would print the checkout's
    // absolute location verbatim, so refuse the combination outright rather
    // than let a future call site silently weaken the hidden-path guarantee.
    if ((options.discloseCodePaths ?? false) && systemRoots.length === 0) {
      throw new Error("discloseCodePaths requires at least one system path root");
    }
    this.#roots = [
      ...(options.roots ?? []).map((root) => normalizeRoot(root, false)),
      ...systemRoots.map((path) => normalizeRoot({ path }, true)),
    ].sort((left, right) =>
      // Longest first so a nested root is relativized by its own entry rather
      // than by a shorter ancestor. Ties go to the hidden root: without that,
      // a workspace root equal in length to a system root would win the stable
      // sort, relativize the path, and expose everything below it.
      right.path.length - left.path.length ||
      Number(right.alwaysHidden) - Number(left.alwaysHidden));
    this.#knownSecrets = options.knownSecrets ?? [];
    this.#secretLabelValues = options.secretLabelValues ?? "all";
    this.#hideUnknownAbsolutePaths = options.hideUnknownAbsolutePaths ?? true;
    this.#discloseCodePaths = options.discloseCodePaths ?? false;
    this.#allowedPathLiterals = options.allowedPathLiterals === undefined
      ? null
      : new Set(this.#discloseCodePaths
        ? safeAllowedPathLiterals(options.allowedPathLiterals, this.#knownSecrets)
        : []);
    this.#placeholderPrefix = `VOXLOOMPATH${crypto.randomUUID().replaceAll("-", "")}X`;
  }

  sanitize(value: string, context: { insideCodeBlock?: boolean } = {}): string {
    const protectedPaths = this.#protectAllowedPaths(value);
    const projected = this.#projectPaths(protectedPaths.text, context);
    const restored = protectedPaths.values.reduce(
      (text, path, index) => text.replaceAll(`${this.#placeholderPrefix}${index}X`, path),
      projected,
    );
    return truncateUtf8(redactSecrets(restored, this.#knownSecrets, this.#secretLabelValues), MAX_PUBLIC_TEXT_BYTES);
  }

  sanitizeValue<T>(value: T): T {
    const visit = (candidate: unknown): unknown => {
      if (typeof candidate === "string") return this.sanitize(candidate);
      if (Array.isArray(candidate)) return candidate.map(visit);
      if (candidate !== null && typeof candidate === "object") {
        return Object.fromEntries(
          Object.entries(candidate as Record<string, unknown>)
            .map(([key, item]) => [this.sanitize(key), visit(item)]),
        );
      }
      return candidate;
    };
    return visit(value) as T;
  }

  assertSafe(value: string): void {
    if (this.sanitize(value) !== value) throw new Error("unsafe local path in public content");
  }

  #protectAllowedPaths(value: string): { text: string; values: string[] } {
    if (this.#allowedPathLiterals === null || this.#allowedPathLiterals.size === 0) {
      return { text: value, values: [] };
    }
    const allowed = pathLiteralSpans(value).filter((span) =>
      this.#allowedPathLiterals!.has(span.value)
    );
    const values: string[] = [];
    let text = value;
    for (const span of allowed.sort((left, right) => right.start - left.start)) {
      const index = values.length;
      values.push(span.value);
      text = `${text.slice(0, span.start)}${this.#placeholderPrefix}${index}X${text.slice(span.end)}`;
    }
    return { text, values };
  }

  /**
   * Return the earliest trailing fragment that is unsafe to publish before a
   * later stream chunk arrives. This closes split-boundary leaks without
   * buffering ordinary prose or complete lines.
   */
  streamCandidateStart(value: string): number {
    const trailing = String.raw`(?:[^\s]|\p{Cf})*`;
    const candidates = [
      sensitiveStreamCandidateStart(value),
      value.search(/file:$/iu),
      value.search(/file:\/?\/?$/iu),
      value.search(new RegExp(String.raw`file:\/\/${trailing}$`, "iu")),
      value.search(new RegExp(String.raw`\/(?!\/)${trailing}$`, "u")),
      value.search(new RegExp(
        String.raw`\b[A-Za-z](?::(?:\\${trailing})?)?$`,
        "u",
      )),
      value.search(new RegExp(String.raw`\\(?:\\${trailing})?$`, "u")),
    ].filter((index) => index >= 0);
    if (this.#allowedPathLiterals !== null) {
      const token = /(^|[\s("'`=\[>{])([A-Za-z0-9._~@%+\-]{1,255}(?:[\/\\][A-Za-z0-9._~@%+\-]{0,255})*)$/u.exec(value);
      if (token !== null) candidates.push((token.index ?? 0) + token[1]!.length);
      for (const span of pathLiteralSpans(value)) {
        if (candidates.some((candidate) => candidate > span.start && candidate < span.end)) {
          candidates.push(span.start);
        }
      }
    }
    for (const secret of this.#knownSecrets) {
      if (secret === "") continue;
      const maximum = Math.min(secret.length - 1, value.length);
      for (let size = maximum; size > 0; size -= 1) {
        if (value.endsWith(secret.slice(0, size))) {
          candidates.push(value.length - size);
          break;
        }
      }
    }
    return candidates.length === 0 ? -1 : Math.min(...candidates);
  }

  #projectPaths(value: string, context: { insideCodeBlock?: boolean }): string {
    if (this.#allowedPathLiterals !== null) return this.#hideAllPaths(value);
    if (!this.#hideUnknownAbsolutePaths) {
      return context.insideCodeBlock === false || !this.#discloseCodePaths
        ? this.#hideKnownPaths(value)
        : this.#softenPaths(value);
    }
    if (!this.#discloseCodePaths || context.insideCodeBlock === false) {
      return this.#hidePaths(value);
    }
    if (context.insideCodeBlock === true) return this.#softenPaths(value);
    return splitCodeSegments(value)
      .map((segment) =>
        segment.code ? this.#softenPaths(segment.text) : this.#hidePaths(segment.text))
      .join("");
  }

  #prepare(value: string): string {
    return value
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "")
      .replace(/file:\/\/(?=\/)/giu, "")
      .replace(/file:\/\/(?=[A-Za-z]:)/giu, "");
  }

  #hideAllPaths(value: string): string {
    const text = this.#prepare(value);
    const spans = pathLiteralSpans(text);
    let result = text;
    for (const span of spans.sort((left, right) => right.start - left.start)) {
      result = `${result.slice(0, span.start)}${HIDDEN_PATH}${result.slice(span.end)}`;
    }
    return result;
  }

  #hidePaths(value: string): string {
    return this.#rewriteKnownRoots(this.#prepare(value), false)
      .replace(UNC_PATH, hiddenPath)
      .replace(WINDOWS_DRIVE_PATH, hiddenPath)
      .replace(POSIX_PATH, (_match, prefix: string, path: string) =>
        `${prefix}${hiddenPath(path)}`);
  }

  /**
   * Reply mode: machine-local roots, UNC shares and drive paths are hidden, but
   * an unknown absolute path stays readable. A stream split right before a
   * slash cannot turn `notes/todo.md` into a fake root hit because only real
   * machine roots match.
   */
  #hideKnownPaths(value: string): string {
    return this.#rewriteKnownRoots(this.#prepare(value), true)
      .replace(UNC_PATH, hiddenPath)
      .replace(WINDOWS_DRIVE_PATH, hiddenPath);
  }

  #softenPaths(value: string): string {
    // A UNC path always names a share on somebody's network, never a
    // third-party install location, so it stays hidden even when code paths
    // are disclosed.
    return this.#rewriteKnownRoots(this.#prepare(value), true).replace(UNC_PATH, hiddenPath);
  }

  #rewriteKnownRoots(text: string, preserveUnknownAbsolute: boolean): string {
    const rewritten = text.replace(/(["'`])((?:\/+|[A-Za-z]:\\|\\\\).+?)\1/gu, (
      _match,
      quote: string,
      path: string,
    ) => `${quote}${this.#sanitizePath(path, preserveUnknownAbsolute)}${quote}`);

    let result = rewritten;
    // U+FEFF is both a format character and \s in JavaScript, so it has to be
    // admitted explicitly or a path split by one stops matching at the split.
    const segment = String.raw`(?:[^\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+`;
    // Require a whole path segment so /home/dev cannot rewrite /home/developer.
    const boundary = String.raw`(?!\p{Cf}*[\p{L}\p{N}_.\-~])`;
    for (const root of this.#roots) {
      const separator = root.separator === "/" ? "/" : String.raw`\\`;
      const suffix = String.raw`(?:\p{Cf}*${separator}${segment})*`;
      const flags = root.separator === "\\" || root.alwaysHidden ? "giu" : "gu";
      result = result.replace(new RegExp(`${rootPattern(root)}${suffix}${boundary}`, flags),
        (path) => this.#sanitizePath(path, preserveUnknownAbsolute));
    }
    return result;
  }

  #sanitizePath(path: string, preserveUnknownAbsolute: boolean): string {
    const candidate = path.replace(/\p{Cf}/gu, "");
    const suffixBackticks = trailingBackticks(candidate);
    const lowered = candidate.toLowerCase();
    const comparison = /^[A-Za-z]:\\|^\\\\/u.test(candidate) ? lowered : candidate;
    for (const root of this.#roots) {
      const match = root.alwaysHidden ? lowered : comparison;
      if (
        match === root.comparison ||
        match.startsWith(`${root.comparison}${root.separator}`)
      ) {
        if (root.alwaysHidden) return `${HIDDEN_PATH}${suffixBackticks}`;
        const suffix = candidate.slice(root.path.length).replace(/^[\\/]+/u, "");
        return suffix === "" ? root.displayName : suffix.replace(/\\/gu, "/");
      }
    }
    if (!isAbsolutePath(candidate)) return path;
    return preserveUnknownAbsolute ? path : `${HIDDEN_PATH}${suffixBackticks}`;
  }
}

export const DEFAULT_PUBLIC_PATH_POLICY = new PublicPathPolicy({
  allowedPathLiterals: [],
});

/**
 * Chat replies: repo-relative code paths and API routes stay readable, while
 * machine-local roots, UNC shares and real credential values stay hidden.
 * Direct and group cards share it because their audience already reads the
 * answer itself. Constructed per call because the machine roots follow the data
 * directory the process was launched with.
 */
export function replyPathPolicy(): PublicPathPolicy {
  return new PublicPathPolicy({
    systemRoots: systemPathRoots(),
    secretLabelValues: "secret-shaped",
    hideUnknownAbsolutePaths: false,
  });
}
