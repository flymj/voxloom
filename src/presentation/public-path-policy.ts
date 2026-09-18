import {
  redactSensitiveText,
  sensitiveStreamCandidateStart,
} from "../secrets/credential-store.ts";

const HIDDEN_PATH = "本地文件";
const MAX_PUBLIC_TEXT_BYTES = 512 * 1024;
const CODE_FENCE = /^\s*(?:`{3,}|~{3,})/u;
const CODE_FENCE_PREFIX = /^\s*(?:`{1,3}|~{1,3})$/u;
const UNC_PATH = /\\\\(?:[A-Za-z0-9._$-]|\p{Cf})+\\(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+(?:\\(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+)*/gu;
const WINDOWS_DRIVE_PATH = /\b[A-Za-z]:\\(?:(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+\\)*(?:[^\\\s"'\x60<>()[\]{}]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})*/gu;
const POSIX_PATH = /(^|[\s("'`=\[>]|:(?!\/\/))(\/+(?:(?:[^/\s"'\x60<>()[\]{}:]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})+\/)*(?:[^/\s"'\x60<>()[\]{}:,]|\x60(?=[\p{L}\p{N}_.\/\\-])|\p{Cf})*)/gmu;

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
  return value.startsWith("/") ||
    /^[A-Za-z]:\\/u.test(value) ||
    /^\\\\(?:[A-Za-z0-9._$-]|\p{Cf})+\\[^\s\\]/u.test(value);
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

function redactSecrets(value: string, knownSecrets: readonly string[]): string {
  return redactSensitiveText(value, knownSecrets)
    .replace(
      /\b(token|secret|api[_ -]?key|password)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1$2[REDACTED]",
    );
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
    this.#discloseCodePaths = options.discloseCodePaths ?? false;
  }

  sanitize(value: string, context: { insideCodeBlock?: boolean } = {}): string {
    const text = redactSecrets(this.#projectPaths(value, context), this.#knownSecrets);
    return truncateUtf8(text, MAX_PUBLIC_TEXT_BYTES);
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

  #hidePaths(value: string): string {
    return this.#rewriteKnownRoots(this.#prepare(value), false)
      .replace(UNC_PATH, hiddenPath)
      .replace(WINDOWS_DRIVE_PATH, hiddenPath)
      .replace(POSIX_PATH, (_match, prefix: string, path: string) =>
        `${prefix}${hiddenPath(path)}`);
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

export const DEFAULT_PUBLIC_PATH_POLICY = new PublicPathPolicy();
