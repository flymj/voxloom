export type PageFetchErrorCode =
  | "blocked_url"
  | "too_many_redirects"
  | "too_large"
  | "unsupported_type"
  | "network";

export class PageFetchError extends Error {
  readonly code: PageFetchErrorCode;

  constructor(code: PageFetchErrorCode, message: string) {
    super(message);
    this.name = "PageFetchError";
    this.code = code;
  }
}

export interface FetchedPage {
  url: string;
  contentType: string;
  text: string;
}

const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_REDIRECTS = 3;
export const MAX_PAGE_TEXT_CHARS = 20_000;

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "application/json",
]);

function blocked(message: string): PageFetchError {
  return new PageFetchError("blocked_url", message);
}

function isBlockedIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (match === null) return false;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [a = -1, b = -1] = octets;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isBlockedIpv6(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (!normalized.includes(":")) return false;
  const first = normalized.split(":")[0] ?? "";
  const head = parseInt(first || "0", 16);
  if (!Number.isFinite(head)) return true;
  return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
}

export function assertPublicUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw blocked(`web fetch blocked: ${value} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw blocked(`web fetch blocked: ${url.protocol} is not an http(s) URL`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    hostname === "" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    throw blocked(`web fetch blocked: ${hostname} is not a public host`);
  }
  if (hostname.includes(":") ? isBlockedIpv6(hostname) : isBlockedIpv4(hostname)) {
    throw blocked(`web fetch blocked: ${hostname} is a private or loopback address`);
  }
  return url;
}

export function extractPageText(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(
      /<\/(?:p|div|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|blockquote|pre|figcaption)>/giu,
      "\n",
    )
    .replace(/<[^>]*>/gu, "");
  const decoded = withoutBlocks
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&nbsp;/gu, " ")
    .replace(/&amp;/gu, "&");
  const lines = decoded
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "");
  return lines.join("\n").slice(0, MAX_PAGE_TEXT_CHARS);
}

export async function fetchPage(input: {
  url: string;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  maxRedirects?: number;
}): Promise<FetchedPage> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = input.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = assertPublicUrl(input.url);
  for (let hops = 0; ; hops += 1) {
    let response: Response;
    try {
      response = await fetchImpl(current.href, {
        redirect: "manual",
        headers: {
          Accept:
            "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.8",
          "User-Agent": "VoxLoom/0.1 (web-access)",
        },
      });
    } catch (error) {
      throw new PageFetchError(
        "network",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (response.status >= 300 && response.status < 400) {
      if (hops >= maxRedirects) {
        throw new PageFetchError(
          "too_many_redirects",
          `web fetch stopped after ${maxRedirects} redirects at ${current.href}`,
        );
      }
      const location = response.headers.get("location") ?? "";
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw blocked(`web fetch blocked: redirect target ${location} is not a valid URL`);
      }
      current = assertPublicUrl(next.href);
      continue;
    }
    if (!response.ok) {
      throw new PageFetchError("network", `GET ${current.href} returned HTTP ${response.status}`);
    }
    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() ?? "";
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
      throw new PageFetchError(
        "unsupported_type",
        `web fetch refused content type ${contentType || "unknown"}`,
      );
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new PageFetchError(
        "too_large",
        `web fetch refused ${buffer.byteLength} bytes (limit ${maxBytes})`,
      );
    }
    const body = new TextDecoder().decode(buffer);
    const text = contentType === "text/html" || contentType === "application/xhtml+xml"
      ? extractPageText(body)
      : body.replace(/\s+$/u, "").slice(0, MAX_PAGE_TEXT_CHARS);
    return { url: current.href, contentType, text };
  }
}
