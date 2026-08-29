import { redactSensitiveText } from "../secrets/credential-store.ts";

const HIDDEN_PATH = "[本地路径已隐藏]";
const MAX_PUBLIC_TEXT_BYTES = 512 * 1024;

export interface PublicPathRoot {
  path: string;
  displayName?: string;
}

export interface PublicPathPolicyOptions {
  roots?: PublicPathRoot[];
  knownSecrets?: readonly string[];
}

interface NormalizedRoot {
  path: string;
  comparison: string;
  separator: "/" | "\\";
  displayName: string;
}

function normalizeRoot(root: PublicPathRoot): NormalizedRoot {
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
    comparison: separator === "\\" ? path.toLowerCase() : path,
    separator,
    displayName: root.displayName?.trim() || "项目目录",
  };
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:\\/u.test(value) || value.startsWith("\\\\");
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

export class PublicPathPolicy {
  readonly #roots: NormalizedRoot[];
  readonly #knownSecrets: readonly string[];

  constructor(options: PublicPathPolicyOptions = {}) {
    this.#roots = (options.roots ?? [])
      .map(normalizeRoot)
      .sort((left, right) => right.path.length - left.path.length);
    this.#knownSecrets = options.knownSecrets ?? [];
  }

  sanitize(value: string): string {
    let text = value
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "")
      .replace(/file:\/\/(?=\/)/giu, "")
      .replace(/file:\/\/(?=[A-Za-z]:)/giu, "");

    text = text.replace(/(["'`])((?:\/+|[A-Za-z]:\\|\\\\).+?)\1/gu, (
      _match,
      quote: string,
      path: string,
    ) => `${quote}${this.#sanitizePath(path)}${quote}`);

    for (const root of this.#roots) {
      const escaped = root.path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const suffix = root.separator === "/"
        ? String.raw`(?:/[^\s"'<>()[\]{}]+)*`
        : String.raw`(?:\\[^\s"'<>()[\]{}]+)*`;
      text = text.replace(new RegExp(`${escaped}${suffix}`, root.separator === "\\" ? "giu" : "gu"),
        (path) => this.#sanitizePath(path));
    }

    text = text
      .replace(/\\\\[A-Za-z0-9._$-]+\\[^\s"'<>()[\]{}]+(?:\\[^\s"'<>()[\]{}]+)*/gu, HIDDEN_PATH)
      .replace(/\b[A-Za-z]:\\(?:[^\\\s"'<>()[\]{}]+\\)*[^\\\s"'<>()[\]{}]*/gu, HIDDEN_PATH)
      .replace(/(^|[\s("'`=\[>]|:(?!\/\/))\/+(?:[^/\s"'<>()[\]{}:]+\/)*[^/\s"'<>()[\]{}:,]*/gmu,
        (_match, prefix: string) => `${prefix}${HIDDEN_PATH}`);

    text = redactSensitiveText(text, this.#knownSecrets)
      .replace(
        /\b(token|secret|api[_ -]?key|password)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
        "$1$2[REDACTED]",
      );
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
    const candidates = [
      value.search(/file:$/iu),
      value.search(/file:\/?\/?$/iu),
      value.search(/file:\/\/[^\s]*$/iu),
      value.search(/\/(?!\/)[^\s]*$/u),
      value.search(/\b[A-Za-z](?::(?:\\[^\s]*)?)?$/u),
      value.search(/\\(?:\\[^\s]*)?$/u),
      value.search(/\b(?:token|secret|api[_ -]?key|password)\s*[:=]\s*[^\s]*$/iu),
    ].filter((index) => index >= 0);

    const folded = value.toLocaleLowerCase();
    const sensitiveWords = ["token", "secret", "api_key", "api-key", "api key", "password"];
    for (const word of sensitiveWords) {
      const maximum = Math.min(word.length - 1, folded.length);
      for (let size = maximum; size > 0; size -= 1) {
        if (folded.endsWith(word.slice(0, size))) {
          candidates.push(value.length - size);
          break;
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

  #sanitizePath(path: string): string {
    const comparison = /^[A-Za-z]:\\|^\\\\/u.test(path) ? path.toLowerCase() : path;
    for (const root of this.#roots) {
      if (
        comparison === root.comparison ||
        comparison.startsWith(`${root.comparison}${root.separator}`)
      ) {
        const suffix = path.slice(root.path.length).replace(/^[\\/]+/u, "");
        return suffix === "" ? root.displayName : suffix.replace(/\\/gu, "/");
      }
    }
    return isAbsolutePath(path) ? HIDDEN_PATH : path;
  }
}

export const DEFAULT_PUBLIC_PATH_POLICY = new PublicPathPolicy();
