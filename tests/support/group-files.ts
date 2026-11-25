// Small real files for the group-file tests: the bytes of a PNG, JPEG, WebP, GIF, PDF and ZIP header and plain text.
import { createHash } from "node:crypto";

export const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
/** A PNG whose IHDR says `width` x `height` (the rest is not an image the engine decodes; the engine reads only the header). */
export function pngOfSize(width: number, height: number): Uint8Array {
  const out = Buffer.from(PNG_1X1);
  out.writeUInt32BE(width, 16); out.writeUInt32BE(height, 20);
  return out;
}
export const GIF_1X1 = Buffer.from("R0lGODlhAQABAAAAACwAAAAAAQABAAA=", "base64");
export const WEBP_1X1 = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
/** A JPEG with an APP0 and a big APP1 (EXIF-like) block before its start-of-frame, so the reader must walk the markers. */
export function jpeg(width: number, height: number, padding = 70_000): Uint8Array {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const app1Len = Math.min(65_535, padding);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, app1Len >> 8, app1Len & 0xff]), Buffer.alloc(app1Len - 2, 0x45)]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, sof, Buffer.from([0xff, 0xd9])]);
}
export const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
export const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 1)]);
export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
/** Distinct bytes of a given size (a plain, valid UTF-8 text file). */
export const textOfSize = (size: number, seed = "x"): Uint8Array => new TextEncoder().encode(seed.repeat(Math.ceil(size / seed.length)).slice(0, size));
