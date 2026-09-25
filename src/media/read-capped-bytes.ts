import { InboundMediaError } from "./inbound-media-error.ts";

// Streams the body while enforcing the byte ceiling so an oversized payload
// is rejected mid-transfer instead of after a full buffered read.
export async function readCappedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new InboundMediaError({ stage: "download_bytes", reason: "too_large" });
  }
  const reader = response.body?.getReader();
  if (reader === undefined || reader === null) {
    const buffered = new Uint8Array(await response.arrayBuffer());
    if (buffered.byteLength > maxBytes) {
      throw new InboundMediaError({ stage: "download_bytes", reason: "too_large" });
    }
    if (buffered.byteLength === 0) {
      throw new InboundMediaError({ stage: "download_bytes", reason: "empty" });
    }
    return buffered;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done === true) break;
    if (value === undefined || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new InboundMediaError({ stage: "download_bytes", reason: "too_large" });
    }
    chunks.push(value);
  }
  if (total === 0) {
    throw new InboundMediaError({ stage: "download_bytes", reason: "empty" });
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
