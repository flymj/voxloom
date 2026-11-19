import { fetchDirectLoopback } from "@aerie/agent-core";
import { connection, fetchManagedDescriptor, GatewayError, jsonContent, MANAGED_MAX_DESCRIPTOR, parseJson, supervisorConfig } from "../managed-control.ts";

const MAX_JSON = 1024 * 1024;
const TIMEOUT_MS = 60_000;

/** Host-side failure with a fixed machine code; never carries a KnowLoom body, token or path. */
export class ManagedError extends Error {
  constructor(readonly code: ManagedCode, readonly status = 0) { super(code); }
  get transient(): boolean { return this.code === "knowloom_unavailable" || this.code === "managed_connection_stale"; }
}
export type ManagedCode =
  | "managed_supervisor_unavailable" | "managed_descriptor_invalid" | "managed_connection_stale" | "knowloom_unavailable"
  | "knowloom_conflict" | "knowloom_not_found" | "knowloom_rejected" | "knowloom_response_invalid" | "aborted";

export interface ManagedClientOptions {
  supervisor?: (() => { origin: string; token: string }) | undefined;
  timeoutMs?: number | undefined;
  /** Delay between transient retries (tests shrink it). */
  retryDelayMs?: number | undefined;
}
export interface CallOptions { signal?: AbortSignal | undefined; /** False for the one mutation without a command_id (activate): a refreshed credential never replays it. */ replay?: boolean | undefined }

type Json = Record<string, any>;

/**
 * Root-only client of the account's KnowLoom managed API. It reuses the gateway's supervisor/descriptor validation.
 * Replays: a transient failure of a request that carries a command_id (or is a read, or is offset-addressed) is
 * resent unchanged; the child deduplicates by command, so a resend never creates a second effect.
 */
export class ManagedClient {
  private target: { url: string; token: string } | null = null;
  constructor(readonly accountId: string, private readonly options: ManagedClientOptions = {}) {}

  private async descriptor(signal: AbortSignal): Promise<{ url: string; token: string }> {
    let config: { origin: string; token: string };
    try { config = (this.options.supervisor ?? supervisorConfig)(); }
    catch (error) { throw error instanceof GatewayError ? new ManagedError("managed_supervisor_unavailable") : error; }
    let response: Response;
    try { response = await fetchManagedDescriptor(config, this.accountId, signal); }
    catch { throw signal.aborted ? new ManagedError("aborted") : new ManagedError("managed_supervisor_unavailable"); }
    try {
      if (response.status !== 200) throw new ManagedError("managed_supervisor_unavailable");
      if (!jsonContent(response)) throw new ManagedError("managed_descriptor_invalid");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MANAGED_MAX_DESCRIPTOR) throw new ManagedError("managed_descriptor_invalid");
      try { return connection(parseJson(bytes, 502, "managed_descriptor_invalid"), this.accountId); }
      catch (error) { throw error instanceof GatewayError ? new ManagedError("managed_descriptor_invalid") : error; }
    } finally { void response.body?.cancel().catch(() => {}); }
  }

  private async once(method: string, path: string, body: unknown, outer: AbortSignal | undefined, refresh: boolean): Promise<{ status: number; value: Json }> {
    const abort = new AbortController();
    const onOuter = () => abort.abort();
    outer?.addEventListener("abort", onOuter, { once: true });
    if (outer?.aborted) abort.abort();
    const timer = setTimeout(() => abort.abort(), this.options.timeoutMs ?? TIMEOUT_MS);
    timer.unref?.();
    try {
      if (this.target === null || refresh) this.target = await this.descriptor(abort.signal);
      let response: Response;
      try {
        response = await fetchDirectLoopback(this.target.url + path, {
          method, headers: { "X-KnowLoom-Managed-Token": this.target.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: abort.signal, redirect: "error",
        });
      } catch { throw outer?.aborted ? new ManagedError("aborted") : new ManagedError("knowloom_unavailable"); }
      try {
        const declared = response.headers.get("content-length");
        if (declared !== null && Number(declared) > MAX_JSON) throw new ManagedError("knowloom_response_invalid");
        if (response.status === 401) throw new ManagedError("managed_connection_stale", 401);
        if (!response.ok) {
          const status = response.status;
          throw new ManagedError(status === 409 ? "knowloom_conflict" : status === 404 ? "knowloom_not_found" : status >= 500 || status === 429 ? "knowloom_unavailable" : "knowloom_rejected", status);
        }
        let bytes: Uint8Array;
        try { bytes = new Uint8Array(await response.arrayBuffer()); }
        catch { throw outer?.aborted ? new ManagedError("aborted") : new ManagedError("knowloom_unavailable"); }
        if (bytes.byteLength > MAX_JSON || !jsonContent(response)) throw new ManagedError("knowloom_response_invalid");
        let value: unknown;
        try { value = parseJson(bytes, 502, "x"); } catch { throw new ManagedError("knowloom_response_invalid"); }
        if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ManagedError("knowloom_response_invalid");
        return { status: response.status, value: value as Json };
      } finally { void response.body?.cancel().catch(() => {}); }
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
      abort.abort();
    }
  }

  async call(method: string, path: string, body?: unknown, options: CallOptions = {}): Promise<Json> {
    const replay = options.replay !== false;
    let refresh = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.once(method, path, body, options.signal, refresh)).value;
      } catch (error) {
        if (!(error instanceof ManagedError)) throw error;
        if (error.code === "managed_connection_stale") {
          this.target = null;
          // 401 is rejected before execution, but a non-idempotent call still hands control back to its caller to inspect.
          if (!replay || refresh) throw error;
          refresh = true;
          continue;
        }
        if (error.code === "knowloom_unavailable" || error.code === "managed_supervisor_unavailable") {
          this.target = null;
          if (!replay || attempt >= 3 || options.signal?.aborted) throw error;
          await new Promise(resolve => setTimeout(resolve, (this.options.retryDelayMs ?? 500) * (attempt + 1)));
          if (options.signal?.aborted) throw new ManagedError("aborted");
          refresh = false;
          continue;
        }
        throw error;
      }
    }
  }

  // ---- typed operations (shapes follow knowloom/server/managed_control.py) ----
  createKb(commandId: string, name: string, signal?: AbortSignal) { return this.call("POST", "/kbs", { command_id: commandId, name }, { signal }); }
  getKb(kbId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}`, undefined, { signal }); }
  deleteKb(kbId: string, commandId: string, signal?: AbortSignal) { return this.call("DELETE", `/kbs/${kbId}`, { command_id: commandId }, { signal }); }
  listDocuments(kbId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}/documents`, undefined, { signal }); }
  getDocument(kbId: string, documentId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}/documents/${documentId}`, undefined, { signal }); }
  revokeDocument(kbId: string, documentId: string, commandId: string, expectedRevision: number, signal?: AbortSignal) {
    return this.call("POST", `/kbs/${kbId}/documents/${documentId}/revoke`, { command_id: commandId, expected_revision: expectedRevision }, { signal });
  }
  createStage(kbId: string, commandId: string, signal?: AbortSignal) { return this.call("POST", "/uploads", { kb_id: kbId, command_id: commandId }, { signal }); }
  listStages(kbId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}/uploads`, undefined, { signal }); }
  getStage(stageId: string, signal?: AbortSignal) { return this.call("GET", `/uploads/${stageId}`, undefined, { signal }); }
  abortStage(stageId: string, signal?: AbortSignal) { return this.call("POST", `/uploads/${stageId}/abort`, {}, { signal }); }
  beginUpload(stageId: string, commandId: string, filename: string, size: number, sha256: string, signal?: AbortSignal) {
    return this.call("POST", `/uploads/${stageId}/begin`, { command_id: commandId, filename, size_bytes: size, sha256 }, { signal });
  }
  putChunk(stageId: string, uploadId: string, offset: number, chunk: Uint8Array, sha256: string, signal?: AbortSignal) {
    return this.call("PUT", `/uploads/${stageId}/chunks/${uploadId}`, { offset, content_base64: Buffer.from(chunk).toString("base64"), sha256 }, { signal });
  }
  seal(stageId: string, signal?: AbortSignal) { return this.call("POST", `/uploads/${stageId}/seal`, {}, { signal }); }
  importStage(stageId: string, commandId: string, expectedRevision: number, digest: string | null, signal?: AbortSignal) {
    return this.call("POST", `/uploads/${stageId}/import`, { command_id: commandId, expected_revision: expectedRevision, ...(digest === null ? {} : { acknowledged_omissions_digest: digest }) }, { signal });
  }
  submitBuild(kbId: string, commandId: string, revision: number, generation: number, signal?: AbortSignal) {
    return this.call("POST", `/kbs/${kbId}/builds`, { command_id: commandId, input_revision: revision, eligibility_generation: generation }, { signal });
  }
  getJob(jobId: string, signal?: AbortSignal) { return this.call("GET", `/jobs/${jobId}`, undefined, { signal }); }
  jobEvents(jobId: string, after: number, signal?: AbortSignal) { return this.call("GET", `/jobs/${jobId}/events?after=${after}&limit=200`, undefined, { signal }); }
  cancelJob(jobId: string, signal?: AbortSignal) { return this.call("POST", `/jobs/${jobId}/cancel`, {}, { signal }); }
  candidates(kbId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}/candidates`, undefined, { signal }); }
  publication(kbId: string, signal?: AbortSignal) { return this.call("GET", `/kbs/${kbId}/publication`, undefined, { signal }); }
  activate(kbId: string, body: { candidate_id: string; expected_publication_revision: number; expected_input_revision: number; expected_eligibility_generation: number; acknowledged_omissions_digest?: string }, signal?: AbortSignal) {
    return this.call("POST", `/kbs/${kbId}/activate`, body, { signal, replay: false });
  }
}
