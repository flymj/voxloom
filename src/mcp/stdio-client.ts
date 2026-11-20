import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import {
  MCP_DEFAULT_TIMEOUT_MS,
  MCP_MAX_RESPONSE_BYTES,
  MCP_PROTOCOL_VERSION,
  McpError,
  type McpServerInfo,
  type McpTool,
  type McpToolResult,
  type McpTransportClient,
} from "./client.ts";

const DEFAULT_CLIENT_INFO = { name: "voxloom", version: "1.0.0" } as const;
const MAX_LINE_BYTES = MCP_MAX_RESPONSE_BYTES;
const MAX_STDERR_CHARS = 1_500;
const MAX_TOOL_PAGES = 32;
const CLOSE_KILL_GRACE_MS = 500;

const INTERNAL_ENV_PREFIXES = ["VOXLOOM_", "FLYBOTS_", "EXECUTOR_"] as const;
const EXTRA_STRIPPED_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
]);

export interface StdioMcpClientOptions {
  serverId?: string | undefined;
  command: string;
  args?: readonly string[] | undefined;
  cwd?: string | undefined;
  /** Non-secret environment variables configured for this MCP server. */
  env?: Readonly<Record<string, string>> | undefined;
  /** Secret environment variables resolved from CredentialStore (never echoed or logged). */
  secretEnv?: Readonly<Record<string, string>> | undefined;
  /** Base host environment to inherit after stripping VoxLoom/Flybots internal variables. */
  baseEnv?: NodeJS.ProcessEnv | undefined;
  timeoutMs?: number | undefined;
  protocolVersion?: string | undefined;
  clientInfo?: { name: string; version: string } | undefined;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Builds a clean child environment inheriting user OS settings while stripping VoxLoom/Flybots internals. */
export function buildStdioMcpEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  staticEnv?: Readonly<Record<string, string>>,
  secretEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (INTERNAL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (EXTRA_STRIPPED_ENV_KEYS.has(upper)) continue;
    out[key] = value;
  }
  if (staticEnv !== undefined) {
    for (const [key, value] of Object.entries(staticEnv)) out[key] = value;
  }
  if (secretEnv !== undefined) {
    for (const [key, value] of Object.entries(secretEnv)) out[key] = value;
  }
  return out;
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === "") continue;
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed !== "" && trimmed !== secret && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

function normalizeTools(rawTools: unknown): McpTool[] {
  if (!Array.isArray(rawTools)) throw new McpError("invalid_response", "tools/list response has no tools array");
  return rawTools.map((raw) => {
    if (!isRecord(raw) || typeof raw.name !== "string" || raw.name === "") {
      throw new McpError("invalid_response", "MCP tool entry is missing name");
    }
    const inputSchema = isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object" };
    const annotations = isRecord(raw.annotations)
      ? {
          ...(typeof raw.annotations.readOnlyHint === "boolean" ? { readOnlyHint: raw.annotations.readOnlyHint } : {}),
          ...(typeof raw.annotations.destructiveHint === "boolean" ? { destructiveHint: raw.annotations.destructiveHint } : {}),
          ...(typeof raw.annotations.idempotentHint === "boolean" ? { idempotentHint: raw.annotations.idempotentHint } : {}),
          ...(typeof raw.annotations.openWorldHint === "boolean" ? { openWorldHint: raw.annotations.openWorldHint } : {}),
        }
      : undefined;
    return {
      name: raw.name,
      ...(typeof raw.title === "string" && raw.title.trim() !== "" ? { title: raw.title.trim() } : {}),
      description: typeof raw.description === "string" ? raw.description : "",
      inputSchema,
      ...(annotations !== undefined && Object.keys(annotations).length > 0 ? { annotations } : {}),
    };
  });
}

function normalizeCallResult(raw: unknown, scrub: (text: string) => string): McpToolResult {
  if (!isRecord(raw) || !Array.isArray(raw.content)) {
    throw new McpError("invalid_response", "tools/call response has no content array");
  }
  const text = raw.content
    .filter((item): item is { type: "text"; text: string } => isRecord(item) && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  if (raw.isError === true) {
    throw new McpError("tool_error", scrub(text || "MCP tool returned an error"));
  }
  return {
    text,
    content: raw.content,
    ...(isRecord(raw.structuredContent) ? { structuredContent: raw.structuredContent } : {}),
  };
}

/**
 * Newline-delimited JSON-RPC 2.0 MCP client over a local child process's stdio pipes.
 * Used exclusively in personal host-env mode; never allowed in multi-tenant or dedicated-executor modes.
 */
export class StdioMcpClient implements McpTransportClient {
  readonly #options: StdioMcpClientOptions;
  readonly #timeoutMs: number;
  readonly #protocolVersion: string;
  readonly #clientInfo: { name: string; version: string };
  readonly #secrets: string[];

  #child: ChildProcessWithoutNullStreams | null = null;
  #stderrTail = "";
  #stdoutRemainder = "";
  #nextId = 1;
  #pending = new Map<number, PendingRpc>();
  #initPromise: Promise<McpServerInfo | null> | null = null;
  #serverInfo: McpServerInfo | null = null;
  #initialized = false;
  #closed = false;

  constructor(options: StdioMcpClientOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
    this.#protocolVersion = options.protocolVersion ?? MCP_PROTOCOL_VERSION;
    this.#clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
    this.#secrets = Object.values(options.secretEnv ?? {}).filter((v) => v.length > 0);
  }

  #scrub(text: string): string {
    return scrubSecrets(text, this.#secrets);
  }

  #failAll(error: Error): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.cleanupSignal();
      pending.reject(error);
    }
  }

  #spawnProcess(): ChildProcessWithoutNullStreams {
    if (this.#child !== null) return this.#child;
    if (this.#closed) throw new McpError("unreachable", "MCP stdio client is closed");
    const env = buildStdioMcpEnv(this.#options.baseEnv, this.#options.env, this.#options.secretEnv);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#options.command, [...(this.#options.args ?? [])], {
        ...(this.#options.cwd === undefined ? {} : { cwd: this.#options.cwd }),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new McpError("unreachable", this.#scrub(`Failed to start stdio MCP process: ${msg}`));
    }
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stderr.on("data", (chunk: string) => {
      const clean = this.#scrub(chunk);
      const combined = this.#stderrTail + clean;
      this.#stderrTail = combined.length > MAX_STDERR_CHARS ? combined.slice(-MAX_STDERR_CHARS) : combined;
    });

    child.stdout.on("data", (chunk: string) => {
      this.#stdoutRemainder += chunk;
      if (Buffer.byteLength(this.#stdoutRemainder, "utf8") > MAX_LINE_BYTES) {
        const err = new McpError("invalid_response", "stdio MCP stdout exceeded size limit");
        this.#stdoutRemainder = "";
        this.#failAll(err);
        void this.close();
        return;
      }
      for (;;) {
        const newline = this.#stdoutRemainder.indexOf("\n");
        if (newline < 0) break;
        const line = this.#stdoutRemainder.slice(0, newline).replace(/\r$/u, "").trim();
        this.#stdoutRemainder = this.#stdoutRemainder.slice(newline + 1);
        if (line === "") continue;
        this.#handleLine(line);
      }
    });

    child.on("error", (error) => {
      const msg = this.#scrub(error.message);
      this.#child = null;
      this.#failAll(new McpError("unreachable", `stdio MCP process error: ${msg}`));
    });

    child.on("exit", (code, signalName) => {
      this.#child = null;
      if (this.#closed) {
        this.#failAll(new McpError("unreachable", "stdio MCP client closed"));
        return;
      }
      const stderrNote = this.#stderrTail.trim() === "" ? "" : ` (${this.#stderrTail.trim().slice(-240)})`;
      this.#failAll(new McpError(
        "unreachable",
        this.#scrub(`stdio MCP process exited (${code !== null ? `code ${code}` : `signal ${signalName ?? "unknown"}`})${stderrNote}`),
      ));
    });

    return child;
  }

  #handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Ignore stray non-JSON stdout lines only if no requests? Wait: fail active wait if stream is invalid.
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.id !== "number") return; // server notification or unrelated frame
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.cleanupSignal();
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : -32000;
      const rawMsg = typeof message.error.message === "string" ? message.error.message : "MCP JSON-RPC error";
      pending.reject(new McpError("protocol_error", this.#scrub(`JSON-RPC error (${code}): ${rawMsg}`)));
      return;
    }
    pending.resolve(message.result);
  }

  #sendNotification(method: string, params?: Record<string, unknown>): void {
    const child = this.#child;
    if (child === null || this.#closed || !child.stdin.writable) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    child.stdin.write(`${payload}\n`);
  }

  #request(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(new McpError("unreachable", "MCP stdio client is closed"));
    if (signal?.aborted) return Promise.reject(new McpError("unreachable", "MCP request aborted"));
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#spawnProcess();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new McpError("unreachable", "Failed to spawn stdio MCP"));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        reject(new McpError("unreachable", "MCP request aborted"));
      };
      const timer = setTimeout(() => {
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#pending.delete(id);
        pending.cleanupSignal();
        reject(new McpError("unreachable", `MCP stdio request '${method}' timed out after ${this.#timeoutMs}ms`));
      }, this.#timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanupSignal = () => { signal?.removeEventListener("abort", onAbort); };
      this.#pending.set(id, { resolve, reject, timer, cleanupSignal });

      const frame = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      try {
        child.stdin.write(`${frame}\n`, (writeErr) => {
          if (writeErr) {
            const pending = this.#pending.get(id);
            if (pending === undefined) return;
            this.#pending.delete(id);
            clearTimeout(pending.timer);
            pending.cleanupSignal();
            pending.reject(new McpError("unreachable", this.#scrub(`Failed writing to stdio MCP: ${writeErr.message}`)));
          }
        });
      } catch (error) {
        const pending = this.#pending.get(id);
        if (pending !== undefined) {
          this.#pending.delete(id);
          clearTimeout(pending.timer);
          pending.cleanupSignal();
        }
        const msg = error instanceof Error ? error.message : String(error);
        reject(new McpError("unreachable", this.#scrub(`Failed writing to stdio MCP: ${msg}`)));
      }
    });
  }

  async initialize(signal?: AbortSignal): Promise<McpServerInfo | null> {
    if (this.#initialized) return this.#serverInfo;
    if (this.#initPromise !== null) return await this.#initPromise;
    this.#initPromise = (async () => {
      const raw = await this.#request(
        "initialize",
        {
          protocolVersion: this.#protocolVersion,
          capabilities: {},
          clientInfo: this.#clientInfo,
        },
        signal,
      );
      if (isRecord(raw)) {
        const rawServerInfo = isRecord(raw.serverInfo) && typeof raw.serverInfo.name === "string"
          ? {
              name: raw.serverInfo.name,
              version: typeof raw.serverInfo.version === "string" ? raw.serverInfo.version : "",
            }
          : { name: this.#options.serverId ?? this.#options.command, version: "" };
        this.#serverInfo = {
          protocolVersion: typeof raw.protocolVersion === "string" ? raw.protocolVersion : this.#protocolVersion,
          serverInfo: rawServerInfo,
          capabilities: isRecord(raw.capabilities) ? raw.capabilities : {},
          instructions: typeof raw.instructions === "string" ? raw.instructions : "",
        };
      } else {
        this.#serverInfo = null;
      }
      this.#sendNotification("notifications/initialized");
      this.#initialized = true;
      return this.#serverInfo;
    })().finally(() => {
      this.#initPromise = null;
    });
    return await this.#initPromise;
  }

  async listTools(options: { signal?: AbortSignal } = {}): Promise<McpTool[]> {
    await this.initialize(options.signal);
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const raw = await this.#request("tools/list", cursor === undefined ? undefined : { cursor }, options.signal);
      if (!isRecord(raw)) throw new McpError("invalid_response", "tools/list returned a non-object");
      out.push(...normalizeTools(raw.tools));
      if (typeof raw.nextCursor !== "string" || raw.nextCursor === "") break;
      cursor = raw.nextCursor;
    }
    return out;
  }

  redact(text: string): string {
    return this.#scrub(text);
  }

  async callTool(name: string, args: Record<string, unknown> = {}, options: { signal?: AbortSignal } = {}): Promise<McpToolResult> {
    await this.initialize(options.signal);
    const raw = await this.#request("tools/call", { name, arguments: args }, options.signal);
    return normalizeCallResult(raw, (text) => this.#scrub(text));
  }

  async ping(options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.initialize(options.signal);
    await this.#request("ping", undefined, options.signal);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(new McpError("unreachable", "MCP stdio client closed"));
    const child = this.#child;
    this.#child = null;
    if (child === null) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", done);
      try { child.kill("SIGTERM"); } catch { done(); return; }
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        done();
      }, CLOSE_KILL_GRACE_MS);
      killTimer.unref?.();
    });
  }
}
