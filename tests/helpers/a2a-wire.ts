// Raw A2A 1.0 JSON-RPC wire helpers shared by the hand-rolled peer tests. No @a2a-js/sdk imports on purpose.

export type JsonRpcId = string | number;
export const TERMINAL_STATES = ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"] as const;

export const rpcRequest = (id: JsonRpcId, method: string, params: unknown) => ({ jsonrpc: "2.0" as const, id, method, params });
export const rpcResult = (id: JsonRpcId | null, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
export const rpcError = (id: JsonRpcId | null, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

export type WireMessage = { messageId: string; role: string; parts: Array<Record<string, unknown>>; taskId?: string; contextId?: string };
export const wireMessage = (text: string, extra: { taskId?: string; contextId?: string; messageId?: string } = {}): WireMessage =>
  ({ messageId: extra.messageId ?? crypto.randomUUID(), role: "ROLE_USER", parts: [{ text }], ...(extra.taskId ? { taskId: extra.taskId } : {}), ...(extra.contextId ? { contextId: extra.contextId } : {}) });
export const agentMessage = (text: string, taskId?: string, contextId?: string) =>
  ({ messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text }], ...(taskId ? { taskId } : {}), ...(contextId ? { contextId } : {}) });

/** Text of a wire message/artifact: every `{ text }` part joined. */
export const textOfParts = (value: { parts?: Array<Record<string, unknown>> } | undefined | null): string =>
  (value?.parts ?? []).map(part => typeof part.text === "string" ? part.text : "").join("");

/** One server-sent event frame: `data: <json>\n\n`. */
export const sseFrame = (payload: unknown): Uint8Array => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);

/** Tiny SSE parser: yields the parsed JSON of every `data:` event (multi-line data joined with \n), ignoring comments and other fields. */
export async function* sseEvents(response: Response): AsyncGenerator<unknown> {
  if (response.body === null) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const flush = (block: string): unknown | undefined => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
    return data === "" ? undefined : JSON.parse(data);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let split = buffer.search(/\r?\n\r?\n/); split >= 0; split = buffer.search(/\r?\n\r?\n/)) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split).replace(/^\r?\n\r?\n/, "");
        const event = flush(block);
        if (event !== undefined) yield event;
      }
    }
    const tail = flush(buffer);
    if (tail !== undefined) yield tail;
  } finally { reader.releaseLock(); }
}

/** The `result` of each JSON-RPC response frame in a stream (throws on an error frame). */
export async function* streamResults(response: Response): AsyncGenerator<Record<string, any>> {
  for await (const frame of sseEvents(response)) {
    const envelope = frame as { result?: Record<string, any>; error?: { code: number; message: string } };
    if (envelope.error) throw new Error(`rpc error ${envelope.error.code}: ${envelope.error.message}`);
    if (envelope.result) yield envelope.result;
  }
}

export const isTerminalStatusUpdate = (result: Record<string, any>): boolean =>
  result.statusUpdate !== undefined && (TERMINAL_STATES as readonly string[]).includes(result.statusUpdate.status?.state);

/** POST one JSON-RPC call with plain fetch. */
export async function rpcPost(url: string, method: string, params: unknown, headers: Record<string, string> = {}, id: JsonRpcId = 1): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", ...headers }, body: JSON.stringify(rpcRequest(id, method, params)) });
}
