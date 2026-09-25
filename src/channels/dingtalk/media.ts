const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface InboundMediaBytes {
  mime: string;
  bytes: Uint8Array;
}

export type MessageFileFetcher = (
  url: string,
  options?: { expect?: "image" | "file" },
) => Promise<InboundMediaBytes>;

// The download URL returned by /v1.0/robot/messageFiles/download is a
// short-lived signed object-store link, so it is fetched directly instead of
// through the IPv4-pinned OpenAPI transport (which only carries JSON bodies).
export async function fetchDingTalkMessageFile(
  url: string,
  options: { fetch?: typeof fetch; timeoutMs?: number; expect?: "image" | "file" } = {},
): Promise<InboundMediaBytes> {
  const expect = options.expect ?? "image";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new InboundMediaError({ stage: "download_bytes", reason: "http_error", status: response.status });
    }
    const bytes = await readCappedBytes(response, expect === "file" ? MAX_FILE_BYTES : MAX_BYTES);
    if (expect === "file") {
      return { mime: declaredMime(response.headers.get("content-type")), bytes };
    }
    const mime = detectImageMime(bytes, response.headers.get("content-type"));
    if (mime === null) {
      throw new InboundMediaError({ stage: "download_bytes", reason: "unsupported_format" });
    }
    return { mime, bytes };
  } catch (error) {
    if (error instanceof InboundMediaError) throw error;
    throw new InboundMediaError({ stage: "download_bytes", reason: controller.signal.aborted ? "timeout" : "network" });
  } finally {
    clearTimeout(timer);
  }
}

function declaredMime(contentType: string | null): string {
  const header = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return header === "" ? "application/octet-stream" : header;
}

function detectImageMime(bytes: Uint8Array, contentType: string | null): string | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) === "RIFF" &&
    String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!) === "WEBP"
  ) {
    return "image/webp";
  }
  const header = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return ALLOWED_MIME.has(header) ? header : null;
}
import { InboundMediaError } from "../../media/inbound-media-error.ts";
import { readCappedBytes } from "../../media/read-capped-bytes.ts";
