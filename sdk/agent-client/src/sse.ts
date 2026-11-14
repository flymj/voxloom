export interface SseMessage {
  /** The `id:` of this message, when it carried one. */
  id?: string;
  /** `message` when the stream names no event. */
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent-Events parser over already decoded text. Handles chunk boundaries anywhere (inside a line,
 * between CR and LF), `\n` / `\r\n` / `\r` line ends, comment lines and multi-line data. An event is dispatched by its
 * blank line; one still open when the stream ends is dropped, as the SSE specification says.
 */
export function createSseParser(): { feed(text: string): SseMessage[] } {
  let buffer = "";
  let id: string | undefined;
  let event = "";
  let data: string[] = [];
  let hasData = false;
  let skipLf = false; // the previous chunk ended in CR: a leading LF is the second half of that CRLF
  const messages: SseMessage[] = [];

  const line = (text: string): void => {
    if (text === "") {
      if (hasData) messages.push({ ...(id === undefined ? {} : { id }), event: event === "" ? "message" : event, data: data.join("\n") });
      id = undefined; event = ""; data = []; hasData = false;
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") { data.push(value); hasData = true; }
    else if (field === "event") event = value;
    else if (field === "id" && !value.includes("\u0000")) id = value;
  };

  return {
    feed(text: string): SseMessage[] {
      buffer += text;
      let start = 0;
      if (skipLf && buffer.length > 0) { if (buffer[0] === "\n") start = 1; skipLf = false; }
      for (let i = start; i < buffer.length; i += 1) {
        const char = buffer[i];
        if (char === "\n") { line(buffer.slice(start, i)); start = i + 1; }
        else if (char === "\r") {
          line(buffer.slice(start, i));
          if (i + 1 === buffer.length) skipLf = true;
          else if (buffer[i + 1] === "\n") i += 1;
          start = i + 1;
        }
      }
      buffer = buffer.slice(start);
      return messages.splice(0);
    },
  };
}

/** Decodes a byte stream (multi-byte characters may be split across chunks) into SSE messages. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = createSseParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* parser.feed(decoder.decode(value, { stream: true }));
    }
    yield* parser.feed(decoder.decode());
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}
