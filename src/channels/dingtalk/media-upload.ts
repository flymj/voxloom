import { randomUUID } from "node:crypto";
import { DINGTALK_OAPI_BASE, type DingTalkFetch } from "./ipv4-transport.ts";

export const DINGTALK_MEDIA_UPLOAD_PATH = "/media/upload";

export const DINGTALK_IMAGE_MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".webp": "image/webp",
};

export const DINGTALK_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

export function dingTalkImageContentType(filename: string): string | null {
  const match = /\.(png|jpe?g|gif|bmp|webp)$/i.exec(filename.trim());
  if (match === null) return null;
  return DINGTALK_IMAGE_MEDIA_TYPES[match[0].toLowerCase()] ?? null;
}

// The filename is embedded verbatim in the multipart Content-Disposition
// header, so quotes, backslashes and control characters must never reach it.
export function sanitizeMediaFilename(filename: string): string {
  const cleaned = filename
    .replace(/[/\\"]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned === "" ? "image.bin" : cleaned;
}

export interface MultipartFile {
  field: string;
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export function buildMultipartBody(
  boundary: string,
  fields: Record<string, string>,
  file: MultipartFile,
): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    ));
  }
  chunks.push(encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
  ));
  chunks.push(file.data);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export interface DingTalkMediaUploadInput {
  accessToken: string;
  filename: string;
  contentType: string;
  data: Uint8Array;
  mediaType?: "image" | "file";
}

export interface DingTalkMediaUploadResult {
  mediaId: string;
}

export async function uploadDingTalkImageMedia(
  input: DingTalkMediaUploadInput,
  transport: DingTalkFetch,
): Promise<DingTalkMediaUploadResult> {
  const mediaType = input.mediaType ?? "image";
  const boundary = `voxloom-${randomUUID()}`;
  const body = buildMultipartBody(
    boundary,
    { type: mediaType },
    {
      field: "media",
      filename: input.filename,
      contentType: input.contentType,
      data: input.data,
    },
  );
  const url =
    `${DINGTALK_OAPI_BASE}${DINGTALK_MEDIA_UPLOAD_PATH}` +
    `?access_token=${encodeURIComponent(input.accessToken)}&type=${mediaType}`;
  const response = await transport(url, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
  });
  const text = await response.text();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  const mediaId =
    typeof payload.media_id === "string"
      ? payload.media_id
      : typeof payload.mediaId === "string"
      ? payload.mediaId
      : "";
  const errcode = typeof payload.errcode === "number" ? payload.errcode : 0;
  if (response.status !== 200 || errcode !== 0 || mediaId === "") {
    throw new Error(
      `DingTalk media upload failed with status ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  return { mediaId };
}
