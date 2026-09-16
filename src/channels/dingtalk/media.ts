const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface InboundMediaBytes {
  mime: string;
  bytes: Uint8Array;
}

export type MessageFileFetcher = (url: string) => Promise<InboundMediaBytes>;

// The download URL returned by /v1.0/robot/messageFiles/download is a
// short-lived signed object-store link, so it is fetched directly instead of
// through the IPv4-pinned OpenAPI transport (which only carries JSON bodies).
export async function fetchDingTalkMessageFile(
  url: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<InboundMediaBytes> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(
        `DingTalk message file download failed with status ${response.status}`,
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new Error("DingTalk message file is empty");
    }
    if (buffer.byteLength > MAX_BYTES) {
      throw new Error("DingTalk message file exceeds 8 MiB");
    }
    const mime = detectImageMime(buffer, response.headers.get("content-type"));
    if (mime === null) {
      throw new Error("DingTalk message file is not a supported image type");
    }
    return { mime, bytes: new Uint8Array(buffer) };
  } finally {
    clearTimeout(timer);
  }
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
