// Bounded newline JSON-RPC transport. No retries: a lost tools/call response can mean an unknown outcome.
const DEFAULT_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_CODES = new Set(["invalid_request", "not_found", "forbidden", "feature_disabled", "rate_limited", "revision_conflict", "confirmation_required", "scope_required", "unauthorized", "token_expired", "token_revoked"]);
const RELOGIN_CODES = new Set(["unauthorized", "token_expired", "token_revoked", "invalid_token", "expired_token"]);

export interface StdioBridgeOptions {
  server: string;
  /** Fixed credentials are only for low-level adapters/tests. Commands must supply resolveToken. */
  token?: string;
  resolveToken?: () => string | null | Promise<string | null>;
  anonymous?: boolean;
  input: AsyncIterable<Uint8Array>;
  output: (line: string) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxFrameBytes?: number;
  /** Optional protected persistence for the opaque anonymous session capability and its portable recovery code. */
  session?: { read(): string | null; write(sessionId: string): void; readRecovery?(): string | null; writeRecovery?(recoveryCode: string): void; readReceipt?(taskId: string): string | null; writeReceipt?(taskId: string, receipt: string): void; clear?(): void };
}

export function canonicalBridgeServer(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("--server is not a valid address"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--server must be http or https");
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname.toLowerCase())) throw new Error("non-loopback addresses require https");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") {
    throw new Error("--server must be a canonical origin without a path, credentials, query, or fragment");
  }
  return url.origin;
}

const rpcError = (id: unknown, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
const object = (value: unknown): Record<string, any> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : null;
const positive = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("bridge limits must be positive finite integers");
  return value;
};

export async function runStdioBridge(options: StdioBridgeOptions): Promise<void> {
  const endpoint = `${canonicalBridgeServer(options.server)}/api/mcp/v1`;
  const timeoutMs = positive(options.timeoutMs, 30_000);
  const maxResponse = positive(options.maxResponseBytes, DEFAULT_BYTES), maxFrame = positive(options.maxFrameBytes, DEFAULT_BYTES);
  if (options.anonymous && options.token !== undefined) throw new Error("anonymous bridge cannot use a token");
  if (!options.anonymous && options.resolveToken === undefined && !options.token?.trim()) throw new Error("an MCP credential is required");
  const used = new Set<string>();
  if (options.token) used.add(options.token.trim());
  let sessionId = options.session?.read() ?? null;
  if (sessionId !== null && !/^vgs_[0-9a-f]{64}$/u.test(sessionId)) sessionId = null;
  let recoveryRetried = false;
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") {
      for (const secret of [...used].sort((a, b) => b.length - a.length)) value = (value as string).split(secret).join("[REDACTED]");
      return value;
    }
    if (Array.isArray(value)) return value.map(redact);
    const record = object(value);
    return record === null ? value : Object.fromEntries(Object.entries(record).map(([key, item]) => [String(redact(key)), redact(item)]));
  };
  const emit = (value: unknown) => options.output(`${JSON.stringify(redact(value))}\n`);
  const fetcher = options.fetchImpl ?? fetch;

  const send = async (raw: string): Promise<void> => {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { emit(rpcError(null, -32700, "parse_error")); return; }
    const message = object(parsed), id = message?.id;
    if (message === null || message.jsonrpc !== "2.0" || typeof message.method !== "string"
      || (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number")) {
      emit(rpcError(null, -32600, "invalid_request")); return;
    }
    const notification = id === undefined;
    const callName = message.method === "tools/call" ? object(message.params)?.name : undefined;
    const callArgs = object(object(message.params)?.arguments);
    // A stored recovery code rides only on initialize. A valid session header wins; an expired one falls back to this code.
    let outbound = raw, injectedRecovery = false;
    if (options.anonymous && message.method === "initialize" && !recoveryRetried && options.session?.readRecovery !== undefined) {
      const recovery = options.session.readRecovery();
      if (recovery !== null && /^vgr_[0-9a-f]{64}$/u.test(recovery)) {
        const params = object(message.params) ?? {};
        if (params.recoveryCode === undefined) {
          outbound = JSON.stringify({ ...message, params: { ...params, recoveryCode: recovery } });
          injectedRecovery = true;
        }
      }
    }
    // The bridge retains task receipts so a later process can still read the task after losing the transport session.
    if (options.anonymous && typeof callName === "string" && callArgs !== null && typeof callArgs.taskId === "string"
      && callArgs.receipt === undefined && options.session?.readReceipt !== undefined
      && ["get_task", "task_events", "list_task_artifacts", "get_task_artifact", "reply_task", "cancel_task"].includes(callName)) {
      const receipt = options.session.readReceipt(callArgs.taskId);
      if (receipt !== null && /^vtr_[0-9a-f]{64}$/u.test(receipt)) {
        used.add(receipt);
        const params = object(message.params) ?? {};
        outbound = JSON.stringify({ ...message, params: { ...params, arguments: { ...callArgs, receipt } } });
      }
    }
    let token: string | null;
    try {
      token = options.anonymous ? null : (options.resolveToken === undefined ? options.token!.trim() : await options.resolveToken());
      if (!options.anonymous && (!token || /[\r\n\0]/u.test(token))) throw new Error("invalid credential");
      if (token) used.add(token);
    } catch { if (!notification) emit(rpcError(id, -32000, "relogin_required")); return; }
    // Public Agent discovery uses tools/call too. Only these read-only calls are allowed without a principal.
    const anonymousTool = message.method === "tools/call" && ["server_info", "list_agents", "get_agent", "list_agent_entries", "submit_task", "get_task", "list_tasks", "task_events", "list_task_artifacts", "get_task_artifact", "reply_task", "cancel_task", "approve_task", "revoke_task_receipt"].includes(object(message.params)?.name);
    if (options.anonymous && !anonymousTool && !["initialize", "ping", "tools/list", "resources/list", "resources/templates/list", "prompts/list", "notifications/initialized"].includes(message.method)) {
      if (!notification) emit(rpcError(id, -32000, "relogin_required")); return;
    }
    const controller = new AbortController();
    let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock"> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = false;
    const transportFailure = (reason: string, code = -32000): void => {
      if (notification) return;
      const unknown = sent && message.method === "tools/call";
      const key = object(object(message.params)?.arguments)?.idempotencyKey;
      emit(rpcError(id, unknown ? -32000 : code, unknown ? "outcome_unknown" : reason, unknown
        ? { reason, ...(typeof key === "string" ? { idempotencyKey: key } : {}), retry: "Do not automatically resubmit; inspect the outcome and retain the original idempotencyKey." } : undefined));
    };
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("bridge_timeout")); controller.abort();
        void reader?.cancel().catch(() => {});
      }, timeoutMs);
    });
    let response: Response, text: string;
    try {
      [response, text] = await Promise.race([deadline, (async (): Promise<[Response, string]> => {
        sent = true;
        const response = await fetcher(endpoint, {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(sessionId === null ? {} : { "mcp-session-id": sessionId }) }, body: outbound,
        });
        const issued = response.headers.get("mcp-session-id");
        if (issued !== null && issued !== sessionId) {
          if (!/^vgs_[0-9a-f]{64}$/u.test(issued)) throw new Error("invalid anonymous session");
          sessionId = issued;
          options.session?.write(issued);
        }
        // A test/custom fetch may ignore AbortSignal and resolve after the deadline.
        if (controller.signal.aborted) { void response.body?.cancel().catch(() => {}); throw new Error("bridge_timeout"); }
        if (response.body === null) return [response, ""];
        const bodyReader = response.body.getReader();
        reader = bodyReader;
        const chunks: Uint8Array[] = []; let bytes = 0;
        for (;;) {
          const part = await bodyReader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > maxResponse) throw new Error("response_too_large");
          chunks.push(part.value);
        }
        bodyReader.releaseLock(); reader = undefined;
        return [response, Buffer.concat(chunks, bytes).toString("utf8")];
      })()]);
    } catch (error) {
      controller.abort(); void reader?.cancel().catch(() => {});
      const reason = error instanceof Error && ["bridge_timeout", "response_too_large"].includes(error.message) ? error.message : "bridge_transport_error";
      transportFailure(reason);
      return;
    } finally { clearTimeout(timer); }
    if (notification) return;
    let body: Record<string, any> | null = null;
    try { body = object(JSON.parse(text)); } catch { /* handled below */ }
    const candidate = typeof body?.code === "string" ? body.code : typeof body?.error?.code === "string" ? body.error.code : "";
    if (!response.ok) {
      const code = response.status === 401 || RELOGIN_CODES.has(candidate) ? "relogin_required" : SAFE_CODES.has(candidate) ? candidate : "bridge_upstream_error";
      emit(rpcError(id, -32000, code, { http_status: response.status })); return;
    }
    if (body === null || body.jsonrpc !== "2.0" || body.id !== id || (!("result" in body) && !("error" in body))) {
      transportFailure("invalid_upstream_response", -32001); return;
    }
    if ("error" in body) {
      const error = object(body.error);
      if (error === null) { transportFailure("invalid_upstream_response", -32001); return; }
      const code = error.code;
      error.code = Number.isInteger(code) && ([-32700, -32600, -32601, -32602, -32603].includes(code) || (code >= -32099 && code <= -32000)) ? code : -32000;
      if (RELOGIN_CODES.has(candidate)) error.message = "relogin_required";
      // A stale/expired recovery code must not brick anonymous mode: drop both stored capabilities and initialize fresh.
      if (injectedRecovery && message.method === "initialize" && error.code === -32001) {
        recoveryRetried = true;
        sessionId = null;
        try { options.session?.clear?.(); } catch { /* the retry still proceeds without a stored capability */ }
        const params = { ...(object(message.params) ?? {}) };
        delete params.recoveryCode;
        return send(JSON.stringify({ ...message, params }));
      }
    } else if (options.anonymous && message.method === "initialize" && options.session?.writeRecovery !== undefined) {
      const issued = object(object(body.result)?.voxloom)?.recoveryCode;
      if (typeof issued === "string" && /^vgr_[0-9a-f]{64}$/u.test(issued)) {
        try { options.session.writeRecovery(issued); } catch { /* a failed recovery write must not break initialize */ }
        // The bridge owns the stored capability; the model/transcript must not retain another copy.
        const result = object(body.result), envelope = object(result?.voxloom);
        if (result !== undefined && result !== null && envelope !== null) {
          delete envelope.recoveryCode;
          if (Object.keys(envelope).length === 0) delete result.voxloom;
        }
      }
    } else if (options.anonymous && callName === "submit_task" && options.session?.writeReceipt !== undefined) {
      const content = object(body.result)?.content;
      const text = Array.isArray(content) && content.length > 0 ? object(content[0])?.text : undefined;
      if (typeof text === "string") {
        try {
          const payload = object(JSON.parse(text));
          if (typeof payload?.taskId === "string" && typeof payload.receipt === "string" && /^vtr_[0-9a-f]{64}$/u.test(payload.receipt)) {
            options.session.writeReceipt(payload.taskId, payload.receipt);
            used.add(payload.receipt);
            // The bridge persists and injects it; do not copy the bearer into the model transcript.
            const { receipt: _receipt, ...safe } = payload;
            const content = object(body.result)?.content;
            if (Array.isArray(content) && content.length > 0 && object(content[0]) !== null) object(content[0])!.text = JSON.stringify(safe);
          }
        } catch { /* a malformed result is still returned to the client */ }
      }
    }
    emit(body);
  };

  let chunks: Uint8Array[] = [], bytes = 0, dropping = false;
  const finish = async () => {
    if (!dropping && bytes > 0) {
      const line = Buffer.concat(chunks, bytes).toString("utf8").replace(/\r$/u, "");
      if (line.trim() !== "") await send(line);
    }
    chunks = []; bytes = 0; dropping = false;
  };
  for await (const chunk of options.input) {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.byteLength : newline;
      if (!dropping) {
        const length = end - offset;
        if (bytes + length > maxFrame) {
          chunks = []; bytes = 0; dropping = true; emit(rpcError(null, -32002, "frame_too_large"));
        } else if (length > 0) { chunks.push(chunk.slice(offset, end)); bytes += length; }
      }
      if (newline < 0) break;
      await finish(); offset = newline + 1;
    }
  }
  await finish();
}
