import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AccountHttpError, accountFailure, accountJson, readAccountJson } from "../../accounts/http.ts";
import { isGuestUserId, runtimeConversationId, type WorkerChatOutput } from "../../chat/model.ts";
import { chatRunSchema, chatTransportEventId, chatAdmissionSchema, CHAT_PLUGIN_ENVELOPE_BYTES, prepareChatPluginResources, chatDocumentUseClosed, type ChatPluginDocumentEnvelope, type AdmittedChatRun } from "./run-context.ts";
import { verifiedPushIntent } from "../../chat/push-intent.ts";
import { CodingTaskService } from "../../coding/task-service.ts";
import type { ChannelConnection, ChannelEvent, OutboundMessage } from "../../domain.ts";
import { canFrontConversation } from "../../qca/remote-agent.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import type { Registry } from "../../storage/registry.ts";
import type { WorkspaceManager } from "../../workspaces/workspace-manager.ts";
import {
  ChannelSendError, type AcceptInbound, type ChannelAdapter, type ChannelCapabilities,
  type ChannelHealth, type FinalizedSend, type MessageTarget, type SendReceipt,
  type StreamStart, type StreamUpdate,
} from "../contracts.ts";

const TEMPLATE = "chat-stream";
type AdmittedRun = AdmittedChatRun;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS worker_chat_runs (
  run_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL, inbox_id TEXT NOT NULL UNIQUE REFERENCES inbox(inbox_id),
  installation_id TEXT NOT NULL REFERENCES installations(installation_id), request_json TEXT NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
  UNIQUE(connection_id,message_id)
);
CREATE TABLE IF NOT EXISTS worker_chat_plugin_documents (
  run_id TEXT PRIMARY KEY REFERENCES worker_chat_runs(run_id), envelope_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_chat_streams (
  connection_id TEXT NOT NULL, stream_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES worker_chat_runs(run_id),
  initial_body TEXT NOT NULL, body TEXT NOT NULL, stream_seq INTEGER NOT NULL, state TEXT NOT NULL,
  PRIMARY KEY(connection_id,stream_id)
);
CREATE TABLE IF NOT EXISTS worker_chat_outputs (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES worker_chat_runs(run_id),
  operation_key TEXT NOT NULL, input_digest TEXT NOT NULL, output_json TEXT NOT NULL,
  UNIQUE(run_id,operation_key)
);
CREATE INDEX IF NOT EXISTS worker_chat_outputs_run ON worker_chat_outputs(run_id,sequence);
CREATE TABLE IF NOT EXISTS worker_chat_runtime_runs (
  run_id TEXT NOT NULL REFERENCES worker_chat_runs(run_id), runtime_run_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL, cancellation_sent INTEGER NOT NULL DEFAULT 0 CHECK(cancellation_sent IN (0,1)),
  PRIMARY KEY(run_id,runtime_run_id)
);
`;

interface RunRow {
  run_id: string; connection_id: string; conversation_id: string; message_id: string; inbox_id: string;
  installation_id: string; request_json: string; cancelled: number;
}
interface StreamRow {
  connection_id: string; stream_id: string; run_id: string; initial_body: string; body: string;
  stream_seq: number; state: WorkerChatOutput["state"];
}
interface OutputRow { sequence: number; input_digest: string; output_json: string }

export interface ChatAdapterOptions {
  registry: Registry;
  credentials: CredentialStore;
  acceptInbound: AcceptInbound;
  workspaces?: WorkspaceManager;
  cancelRuntime?: (runtimeRunId: string, operationId: string) => Promise<void>;
}

export function ensureChatConnection(registry: Registry, credentials: CredentialStore): ChannelConnection {
  const existing = registry.listConnections().find((connection) => connection.provider === "chat");
  if (existing !== undefined) return existing;
  const connectionId = randomUUID();
  const secretRef = `chat/${connectionId}`;
  const secretGeneration = credentials.putDingTalkSecret(secretRef, randomBytes(32).toString("base64url"));
  return registry.createConnection({
    connectionId, provider: "chat", displayName: "Chat", clientId: "voxloom-chat", robotCode: "chat", secretRef, secretGeneration,
  });
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function conflict(): never { throw new AccountHttpError(409, "chat_replay_conflict", "Chat request differs from its earlier submission."); }
function boundedOutput(body: string): void {
  if (typeof body !== "string" || body.length > 64_000) throw new ChannelSendError("permanent", "Chat output is too large.");
}

/** Account-worker leaf. The host must enforce its private worker credential before calling handle(). */
export class ChatAdapter implements ChannelAdapter {
  readonly #db: Database;
  #connection: ChannelConnection | null = null;
  #cancellationTimer: ReturnType<typeof setInterval> | null = null;
  #reconciling: Promise<void> | null = null;
  #cancellationCursor = "";

  constructor(private readonly options: ChatAdapterOptions) {
    this.#db = options.registry.chatDatabase();
    this.#db.exec(SCHEMA);
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "chat" || !connection.enabled) throw new Error("Active system chat connection required.");
    if (this.#connection !== null && this.#connection.connectionId !== connection.connectionId) throw new Error("Chat is already connected.");
    if (this.options.credentials.getDingTalkSecret(connection.secretRef).generation !== connection.secretGeneration) {
      throw new Error("Chat credential generation mismatch.");
    }
    this.#connection = connection;
    if (this.#cancellationTimer === null) {
      this.#cancellationTimer = setInterval(() => {
        if (this.#reconciling !== null) return;
        this.#reconciling = this.#reconcileCancellations().catch(() => {}).finally(() => { this.#reconciling = null; });
      }, 500);
      this.#cancellationTimer.unref?.();
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    if (this.#connection?.connectionId !== connectionId) return;
    this.#connection = null;
    if (this.#cancellationTimer !== null) clearInterval(this.#cancellationTimer);
    this.#cancellationTimer = null;
    await this.#reconciling;
  }

  health(connectionId: string): ChannelHealth {
    return { state: this.#connection?.connectionId === connectionId ? "ready" : "stopped", detail: "", updatedAt: Date.now() };
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const connected = this.#connection?.connectionId === connectionId;
    return {
      reaction: false, streamingMessage: connected, directSend: connected, nativeReply: connected,
      finalizedResultCard: connected, feedbackActions: false,
      templateRevision: connected ? TEMPLATE : null, templateDigest: connected ? hash(`${TEMPLATE}\0content`) : null,
    };
  }

  async react(_target: MessageTarget): Promise<void> {}
  async removeReaction(_target: MessageTarget, _receipt?: string): Promise<void> {}

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/internal/chat/")) return null;
    try {
      if (url.pathname === "/internal/chat/runs" && request.method === "POST") {
        let receivedBytes = 0;
        const countedBody = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) { receivedBytes += chunk.byteLength; controller.enqueue(chunk); },
        }));
        const input = await readAccountJson(countedBody === undefined ? request : new Request(request, { body: countedBody }), CHAT_PLUGIN_ENVELOPE_BYTES);
        const envelope = input !== null && typeof input === "object" && Object.hasOwn(input, "run") ? chatAdmissionSchema.parse(input) : null;
        if (envelope === null && receivedBytes > 1024 * 1024)
          throw new AccountHttpError(413, "body_too_large", "Chat request is too large.");
        const { status: _status, cursor: _cursor, ...run } = envelope?.run ?? chatRunSchema.parse(input);
        this.#authorize(run as AdmittedRun);
        // Validate replay before any package preparation or inbox mutation.
        const existing = this.#run(run.runId);
        if (existing !== null && existing.request_json !== JSON.stringify(run)) conflict();
        const oldDocuments = this.#db.query<{envelope_json:string},[string]>("SELECT envelope_json FROM worker_chat_plugin_documents WHERE run_id=?").get(run.runId);
        if (existing !== null && (oldDocuments?.envelope_json ?? null) !== (envelope === null ? null : JSON.stringify(envelope.pluginDocuments))) conflict();
        const prepared = envelope === null ? null : await prepareChatPluginResources(this.options.registry, envelope.pluginDocuments);
        const admitted = this.#admit(run as AdmittedRun, envelope?.pluginDocuments);
        if (!admitted.duplicate) await this.options.acceptInbound(admitted.event);
        return accountJson(202, { runId: run.runId, inboxId: admitted.row.inbox_id, duplicate: admitted.duplicate, ...(envelope === null ? {} : { pluginReceipts: prepared?.receipts ?? [] }) });
      }
      const path = /^\/internal\/chat\/runs\/([A-Za-z0-9_-]{1,128})\/(events|cancel)$/u.exec(url.pathname);
      if (path !== null) {
        const row = this.#run(path[1]!);
        if (row === null) throw new AccountHttpError(404, "chat_run_not_found", "Chat run not found.");
        this.#assertOwner(JSON.parse(row.request_json) as AdmittedRun);
        if (path[2] === "cancel" && request.method === "POST") {
          z.object({}).strict().parse(await readAccountJson(request, 8_192));
          this.#markCancelled(row);
          await this.#cancelRuntime(row);
          if (!chatDocumentUseClosed(this.options.registry, row.run_id)) return accountJson(202, { closed: false });
          return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        }
        if (path[2] === "events" && request.method === "GET") {
          const rawAfter = url.searchParams.get("after") ?? "0";
          if (!/^\d+$/u.test(rawAfter) || !Number.isSafeInteger(Number(rawAfter))) {
            throw new AccountHttpError(400, "invalid_cursor", "Invalid chat event cursor.");
          }
          if (!this.#allowed(row)) {
            await this.#cancelRuntime(row);
            return accountJson(200, { events: [], complete: chatDocumentUseClosed(this.options.registry, row.run_id) });
          }
          const rows = this.#db.query(`SELECT sequence,input_digest,output_json FROM worker_chat_outputs
            WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 101`).all(row.run_id, Number(rawAfter)) as OutputRow[];
          let bytes = 0;
          const page: Array<{ sequence: number; output: WorkerChatOutput }> = [];
          for (const output of rows.slice(0, 100)) {
            const size = Buffer.byteLength(output.output_json);
            if (page.length > 0 && bytes + size > 4 * 1024 * 1024) break;
            bytes += size;
            page.push({ sequence: output.sequence, output: JSON.parse(output.output_json) as WorkerChatOutput });
          }
          return accountJson(200, { events: page, complete: page.length === rows.length && this.#complete(row) });
        }
      }
      return accountJson(404, { code: "not_found", message: "Not found." });
    } catch (error) {
      if (error instanceof AccountHttpError || error instanceof z.ZodError || error instanceof SyntaxError) return accountFailure(error);
      return accountJson(500, { code: "chat_worker_failure", message: "Chat worker could not complete the request." });
    }
  }

  /** Recheck immediately before dispatching queued work. Non-chat inboxes are unaffected. */
  admitInbox(inboxId: string): boolean {
    const row = this.#db.query("SELECT * FROM worker_chat_runs WHERE inbox_id=?").get(inboxId) as RunRow | null;
    return row === null || this.#allowed(row);
  }

  async onRuntimeStarted(inboxId: string, started: { runtimeSessionId: string; runtimeRunId: string }): Promise<void> {
    const row = this.#db.query("SELECT * FROM worker_chat_runs WHERE inbox_id=?").get(inboxId) as RunRow | null;
    if (row === null) return;
    this.#db.query(`INSERT OR IGNORE INTO worker_chat_runtime_runs(run_id,runtime_run_id,runtime_session_id)
      VALUES(?,?,?)`).run(row.run_id, started.runtimeRunId, started.runtimeSessionId);
    if (!this.#allowed(row)) await this.#cancelRuntime(row);
  }

  async startStream(input: StreamStart): Promise<void> {
    const run = this.#target(input.target);
    if (!this.#allowed(run)) return;
    boundedOutput(input.content);
    this.#db.transaction(() => {
      const existing = this.#stream(input.target.connectionId, input.streamId);
      if (existing !== null) {
        if (existing.run_id !== run.run_id || existing.initial_body !== input.content) conflict();
        return;
      }
      this.#db.query(`INSERT INTO worker_chat_streams(connection_id,stream_id,run_id,initial_body,body,stream_seq,state)
        VALUES(?,?,?,?,?,1,'streaming')`).run(input.target.connectionId, input.streamId, run.run_id, input.content, input.content);
      this.#output(run, `stream-start:${input.streamId}`, hash(input.content), {
        messageKey: `stream:${input.streamId}`, body: input.content, state: "streaming", streamId: input.streamId, streamSeq: 1,
      });
    }).immediate();
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    this.#active(input.connectionId);
    this.#db.transaction(() => {
      const stream = this.#stream(input.connectionId, input.streamId);
      if (stream === null) throw new ChannelSendError("permanent", "Chat stream is unavailable.");
      const run = this.#run(stream.run_id)!;
      if (!this.#allowed(run)) return;
      const key = `stream-update:${input.streamId}:${input.operationId}`;
      const digest = hash(JSON.stringify([input.content, input.full, input.final, input.error]));
      if (this.#replay(run.run_id, key, digest) !== null) return;
      if (stream.state !== "streaming") throw new ChannelSendError("permanent", "Chat stream is already finalized.");
      const body = input.full ? input.content : stream.body + input.content;
      boundedOutput(body);
      const state = input.final ? input.error ? "failed" : "published" : "streaming";
      const streamSeq = stream.stream_seq + 1;
      this.#db.query(`UPDATE worker_chat_streams SET body=?,stream_seq=?,state=? WHERE connection_id=? AND stream_id=?`)
        .run(body, streamSeq, state, input.connectionId, input.streamId);
      this.#output(run, key, digest, { messageKey: `stream:${input.streamId}`, body, state, streamId: input.streamId, streamSeq });
    }).immediate();
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    if (message.audience === "requester_notice") return this.#notice(target, message.text);
    return this.#send(target, `plain:${hash(JSON.stringify([message.text, message.format]))}`, message.text);
  }

  /**
   * A robot push confirmation prompt: an output the platform stores as a
   * host notice for the run's initiator, never as a room message, so neither
   * the Agent's later snapshots nor a facilitation model see the code.
   * Only a push-intent run can carry one.
   */
  #notice(target: MessageTarget, body: string): SendReceipt {
    const run = this.#target(target);
    if ((JSON.parse(run.request_json) as AdmittedRun).pushIntent === undefined) {
      throw new ChannelSendError("permanent", "Chat host notices belong to push-intent runs only.");
    }
    const key = `notice:${hash(body)}`;
    if (!this.#allowed(run)) throw new ChannelSendError("permanent", "Chat host notices need a live, authorized source run.");
    const receipt = { providerMessageId: `${run.run_id}:${key}`, mode: "native_reply" as const };
    boundedOutput(body);
    this.#output(run, key, hash(body), { messageKey: key, body, state: "published", streamId: key, streamSeq: 1, kind: "host_notice" });
    return receipt;
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const body = input.presentation.kind === "text" ? input.presentation.text : input.presentation.body;
    return this.#send(input.target, `final:${input.idempotencyKey}`, body);
  }

  #send(target: MessageTarget, key: string, body: string): SendReceipt {
    const run = this.#target(target);
    const receipt = { providerMessageId: `${run.run_id}:${key}`, mode: "native_reply" as const };
    if (!this.#allowed(run)) return receipt;
    boundedOutput(body);
    this.#output(run, key, hash(body), { messageKey: key, body, state: "published", streamId: key, streamSeq: 1 });
    return receipt;
  }

  #admit(run: AdmittedRun, documents?: ChatPluginDocumentEnvelope): { row: RunRow; event: ChannelEvent; duplicate: boolean } {
    this.#assertOwner(run);
    const connection = this.#active();
    const serialized = JSON.stringify(run);
    const transportEventId = chatTransportEventId(run);
    return this.#db.transaction(() => {
      const existing = this.#run(run.runId);
      if (existing !== null) {
        if (existing.request_json !== serialized) conflict();
        const stored = this.#db.query<{envelope_json:string},[string]>("SELECT envelope_json FROM worker_chat_plugin_documents WHERE run_id=?").get(run.runId);
        if ((stored?.envelope_json ?? null) !== (documents === undefined ? null : JSON.stringify(documents))) conflict();
        return { row: existing, event: this.options.registry.getInbox(existing.inbox_id)!.event, duplicate: true };
      }
      this.#authorize(run);
      if (this.#db.query("SELECT run_id FROM worker_chat_runs WHERE connection_id=? AND message_id=?")
        .get(connection.connectionId, transportEventId) !== null) conflict();
      // Legacy admitted rows keep their original transport IDs and replay bytes.
      const legacy = this.#db.query("SELECT request_json FROM worker_chat_runs WHERE connection_id=? AND message_id=?")
        .get(connection.connectionId, run.messageId) as { request_json: string } | null;
      if (legacy !== null && (JSON.parse(legacy.request_json) as AdmittedRun).agentId === run.agentId) conflict();
      const conversationId = runtimeConversationId(run.roomId, run.agentId);
      const conversationKind = run.roomKind ?? "direct";
      this.options.registry.discover({ provider: "chat", connectionId: connection.connectionId, conversationId,
        conversationKind, displayName: run.context?.title ?? "Chat", seenAt: Date.now() });
      const previous = this.options.registry.findInstallation("chat", connection.connectionId, conversationId);
      if (previous !== null && (previous.agentId !== run.agentId || previous.state !== "active" || !previous.enabled)) {
        throw new AccountHttpError(409, "chat_binding_unavailable", "Chat binding is unavailable.");
      }
      const installation = previous ?? this.options.registry.bindGroup(connection.connectionId, conversationId, run.agentId, null);
      this.options.workspaces?.open(installation);
      const event: ChannelEvent = {
        provider: "chat", connectionId: connection.connectionId, conversationId, transportEventId,
        conversationKind, conversationTitle: run.context?.title ?? "Chat", senderId: run.author.id, senderDisplayName: run.author.displayName,
        senderKind: run.author.kind === "agent" ? "bot" : "human", mentioned: true, messageType: "text", text: run.body, occurredAt: run.createdAt, receivedAt: Date.now(),
        // Validated twice (platform ingest, chatRunSchema); only this adapter sets it.
        ...(run.pushIntent === undefined ? {} : { pushIntent: verifiedPushIntent(run.pushIntent) }),
      };
      // Admission and its stable inbox are one transaction; the existing port can safely receive a replay afterward.
      const accepted = this.options.registry.acceptEvent(event);
      this.#db.query(`INSERT INTO worker_chat_runs
        (run_id,connection_id,conversation_id,message_id,inbox_id,installation_id,request_json) VALUES(?,?,?,?,?,?,?)`)
        .run(run.runId, connection.connectionId, conversationId, transportEventId, accepted.inboxId, installation.installationId, serialized);
      if (documents !== undefined) this.#db.query("INSERT INTO worker_chat_plugin_documents VALUES(?,?)").run(run.runId, JSON.stringify(documents));
      return { row: this.#run(run.runId)!, event, duplicate: false };
    }).immediate();
  }

  #assertOwner(run: AdmittedRun): void {
    const owner = process.env.VOXLOOM_ACCOUNT_ID;
    if (owner !== undefined && owner !== run.ownerAccountId) throw new AccountHttpError(403, "chat_owner_mismatch", "Chat owner does not match this worker.");
  }

  #authorize(run: AdmittedRun): void {
    this.#assertOwner(run);
    const agent = this.options.registry.getAgent(run.agentId);
    const initiatorUserId = run.initiatorUserId ?? run.author.id.slice("human:".length);
    if (agent === null || !agent.enabled || !canFrontConversation(agent) ||
      agent.revision !== run.agentRevision || (run.roomKind === "group" && agent.pzoneAccess === "off") ||
      (agent.pzoneAccess === "off" && initiatorUserId !== run.ownerAccountId) ||
      (agent.pzoneAccess === "registered" && isGuestUserId(initiatorUserId))) {
      throw new AccountHttpError(403, "chat_agent_unavailable", "The Agent is no longer available for this chat.");
    }
  }

  #allowed(row: RunRow): boolean {
    if (row.cancelled !== 0 || this.#run(row.run_id)?.cancelled !== 0) return false;
    try { this.#authorize(JSON.parse(row.request_json) as AdmittedRun); return true; }
    catch (error) {
      if (!(error instanceof AccountHttpError)) throw error;
      this.#markCancelled(row);
      void this.#cancelRuntime(row).catch(() => {});
      return false;
    }
  }

  #markCancelled(row: RunRow): void {
    this.#db.query("UPDATE worker_chat_runs SET cancelled=1 WHERE run_id=?").run(row.run_id);
    const inbox = this.options.registry.getInbox(row.inbox_id);
    if (inbox?.status === "pending" || inbox?.status === "retry") this.options.registry.completeUnclaimedInbox(row.inbox_id);
  }

  async #cancelRuntime(row: RunRow): Promise<void> {
    this.#cancelBackground(row);
    if (this.options.cancelRuntime === undefined) return;
    const runtimeRuns = this.#db.query(`SELECT runtime_run_id FROM worker_chat_runtime_runs
      WHERE run_id=? AND cancellation_sent=0`).all(row.run_id) as Array<{ runtime_run_id: string }>;
    for (const runtime of runtimeRuns) {
      await this.options.cancelRuntime(runtime.runtime_run_id, `chat-cancel:${row.run_id}:${runtime.runtime_run_id}`);
      this.#db.query("UPDATE worker_chat_runtime_runs SET cancellation_sent=1 WHERE run_id=? AND runtime_run_id=?")
        .run(row.run_id, runtime.runtime_run_id);
    }
  }

  async #reconcileCancellations(): Promise<void> {
    // Revisit durable cancellations: intake may have admitted coding work after
    // cancellation, and a stopped worker may have missed its abort callback.
    const rows = this.#db.query(`SELECT * FROM worker_chat_runs WHERE cancelled=1 AND run_id>?
      ORDER BY run_id LIMIT 100`).all(this.#cancellationCursor) as RunRow[];
    this.#cancellationCursor = rows.at(-1)?.run_id ?? "";
    for (const row of rows) {
      if (this.#connection === null) return;
      try { await this.#cancelRuntime(row); } catch { /* A later pass retries the same durable cancellation. */ }
    }
  }

  #cancelBackground(row: RunRow): void {
    const workspaces = this.options.workspaces;
    const registry = this.options.registry;
    const installation = registry.getInstallation(row.installation_id);
    if (workspaces === undefined || installation === null) return;
    const workspace = workspaces.open(installation);
    const service = new CodingTaskService(registry, workspaces);
    for (const task of workspace.listCodingTasks()) {
      if (task.sourceInboxId !== row.inbox_id || ["completed", "failed", "cancelled", "cancelling"].includes(task.status)) continue;
      const schedule = registry.getCodingTaskSchedule(task.taskId);
      // Workspace and scheduler admission can straddle this pass; retry after materialization.
      if (schedule === null) continue;
      service.requestCancellation({ installation, taskId: task.taskId, expectedRevision: task.revision, now: Date.now() });
    }
    for (const task of workspace.listLogicalCodingTasks()) {
      for (const attempt of workspace.listCodingTaskAttempts(task.taskId)) {
        if (task.sourceInboxId !== row.inbox_id && !workspace.listCodingAttemptInputs(attempt.attemptId).some((input) => input.sourceInboxId === row.inbox_id)) continue;
        if (attempt.status !== "queued" && attempt.status !== "running" && attempt.status !== "waiting_user") continue;
        const schedule = registry.getCodingAttemptSchedule(attempt.attemptId);
        if (schedule !== null && !["completed", "failed", "cancelled"].includes(schedule.status)) {
          const cancelled = registry.requestCodingAttemptCancellation(attempt.attemptId, Date.now());
          if (cancelled.status === "cancelled") workspace.cancelCodingTaskAttempt({
            attemptId: attempt.attemptId, expectedRevision: attempt.revision, expectedStatus: attempt.status, endedAt: Date.now(),
          });
        }
        for (const runtime of workspace.listCodingExecutionRuns(attempt.attemptId)) {
          if (runtime.runtimeRunId === "") continue;
          this.#db.query(`INSERT OR IGNORE INTO worker_chat_runtime_runs(run_id,runtime_run_id,runtime_session_id)
            VALUES(?,?,?)`).run(row.run_id, runtime.runtimeRunId, runtime.runtimeSessionId);
        }
      }
    }
  }

  #complete(row: RunRow): boolean {
    if (!chatDocumentUseClosed(this.options.registry, row.run_id)) return false;
    const registry = this.options.registry;
    const inbox = registry.getInbox(row.inbox_id);
    if (inbox === null || !["completed", "dead"].includes(inbox.status)) return false;
    const outbound = registry.getOutboundByInbox(row.inbox_id);
    if (outbound !== null && !["completed", "dead"].includes(outbound.status)) return false;
    // A push-intent run stays open until its confirmation prompt was handed
    // over as a host notice (the platform polls a run only while it is open).
    if (registry.announcements().hasUnpromptedRequest(row.inbox_id, Date.now())) return false;
    if (this.options.workspaces === undefined) return true;
    const installation = registry.getInstallation(row.installation_id);
    if (installation === null) return false;
    const workspace = this.options.workspaces.open(installation);
    const logicalTasks = workspace.listLogicalCodingTasks();
    for (const task of logicalTasks) {
      for (const attempt of workspace.listCodingTaskAttempts(task.taskId)) {
        if (task.sourceInboxId !== row.inbox_id && !workspace.listCodingAttemptInputs(attempt.attemptId).some((input) => input.sourceInboxId === row.inbox_id)) continue;
        if (!["completed", "failed", "cancelled"].includes(attempt.status)) return false;
        if (workspace.listCodingTaskDeliveries(attempt.attemptId).some((delivery) => !["delivered", "dead_letter"].includes(delivery.state))) return false;
      }
    }
    for (const task of workspace.listCodingTasks().filter((task) => task.sourceInboxId === row.inbox_id)) {
      if (logicalTasks.some((logical) => logical.taskId === task.taskId)) continue;
      if (!["completed", "failed", "cancelled"].includes(task.status)) return false;
      if (task.completionDelivery !== "source_stream_delivered" && !["delivered", "failed"].includes(task.notificationState)) return false;
      if (workspace.listCodingTaskMessageEffects(task.taskId).some((effect) => !["delivered", "failed"].includes(effect.state))) return false;
    }
    return true;
  }

  #active(connectionId = this.#connection?.connectionId): ChannelConnection {
    if (this.#connection === null || this.#connection.connectionId !== connectionId) throw new AccountHttpError(503, "chat_disconnected", "Chat worker is unavailable.");
    return this.#connection;
  }

  #run(runId: string): RunRow | null {
    return this.#db.query("SELECT * FROM worker_chat_runs WHERE run_id=?").get(runId) as RunRow | null;
  }

  #target(target: MessageTarget): RunRow {
    this.#active(target.connectionId);
    const row = this.#db.query(`SELECT * FROM worker_chat_runs WHERE connection_id=? AND conversation_id=?
      AND (message_id=? OR inbox_id=?)`).get(target.connectionId, target.conversationId, target.inboundTransportEventId, target.inboundTransportEventId) as RunRow | null;
    if (row === null) throw new ChannelSendError("permanent", "Chat output does not match an admitted run.");
    return row;
  }

  #stream(connectionId: string, streamId: string): StreamRow | null {
    return this.#db.query("SELECT * FROM worker_chat_streams WHERE connection_id=? AND stream_id=?").get(connectionId, streamId) as StreamRow | null;
  }

  #replay(runId: string, key: string, digest: string): OutputRow | null {
    const existing = this.#db.query("SELECT sequence,input_digest,output_json FROM worker_chat_outputs WHERE run_id=? AND operation_key=?")
      .get(runId, key) as OutputRow | null;
    if (existing !== null && existing.input_digest !== digest) conflict();
    return existing;
  }

  #output(run: RunRow, key: string, digest: string, output: WorkerChatOutput): void {
    if (this.#replay(run.run_id, key, digest) !== null) return;
    this.#db.query("INSERT INTO worker_chat_outputs(run_id,operation_key,input_digest,output_json) VALUES(?,?,?,?)")
      .run(run.run_id, key, digest, JSON.stringify(output));
  }
}
