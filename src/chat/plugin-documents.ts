import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { openPluginDocumentStore } from "../accounts/personal-tools/control-store.ts";
import { buildPluginResourceTransfers, validatePluginPreparationReceipts } from "../executor/plugin-resources.ts";
import type { PluginPackageRef, PluginSkillId } from "../plugins/model.ts";
import { CHAT_PLUGIN_ENVELOPE_BYTES, chatPluginDocumentsSchema, type ChatPluginDocumentEnvelope } from "../channels/chat/run-context.ts";
import { ChatError, isGuestUserId, type ChatRun } from "./model.ts";

type Capture = { captureId: string; runId: string; initiatorUserId: string | null; ownerAccountId: string; agentId: string;
  entries: Array<{ ref: PluginPackageRef; generation: number; skillIds: PluginSkillId[] }> };
type Row = { run_id: string; capture_json: string; state: "captured" | "sending" | "delivered" | "unavailable" | "released"; envelope_json: string | null };

/** Parent-owned static document consumers; never personal requests or executable grants. */
export class ChatPluginDocuments {
  readonly #host: ReturnType<typeof openPluginDocumentStore>;
  #closed = false;
  constructor(platformRoot: string, readonly db: Database, readonly enabled: (id: string) => boolean) {
    this.#host = openPluginDocumentStore(platformRoot, enabled);
    db.exec(`CREATE TABLE IF NOT EXISTS chat_plugin_documents (
      run_id TEXT PRIMARY KEY, capture_json TEXT NOT NULL, state TEXT NOT NULL
        CHECK(state IN ('captured','sending','delivered','unavailable','released')), envelope_json TEXT);
      CREATE TRIGGER IF NOT EXISTS chat_plugin_capture_immutable BEFORE UPDATE OF run_id,capture_json ON chat_plugin_documents
        BEGIN SELECT RAISE(ABORT,'immutable Chat plugin capture'); END;
      CREATE TRIGGER IF NOT EXISTS chat_plugin_terminal_monotonic BEFORE UPDATE OF state ON chat_plugin_documents
        WHEN OLD.state='released' OR (OLD.state='unavailable' AND NEW.state!='released')
        BEGIN SELECT RAISE(ABORT,'terminal Chat plugin capture'); END;`);
  }
  #row(runId: string): Row | null { return this.db.query<Row, [string]>("SELECT * FROM chat_plugin_documents WHERE run_id=?").get(runId); }
  #owner(runId: string) { return { kind: "run" as const, id: `chat:${runId}` }; }
  /** Called inside ChatStore's admission write transaction, before its commit. */
  capture(run: ChatRun): void {
    if (this.#closed || !this.db.inTransaction) throw new Error("Chat capture requires admission transaction");
    if (this.#row(run.runId)) throw new Error("Chat capture already exists");
    const capture: Capture = { captureId: randomUUID(), runId: run.runId, initiatorUserId: run.initiatorUserId ?? null,
      ownerAccountId: run.ownerAccountId, agentId: run.agentId, entries: [] };
    let unavailable = false;
    try {
      if (run.pushIntent === undefined && capture.initiatorUserId !== null && !isGuestUserId(capture.initiatorUserId) && this.enabled(capture.initiatorUserId)) {
        this.#host.registry.store.transaction(() => {
          for (const installation of this.#host.installed(capture.initiatorUserId!)) {
            const selected = this.#host.registry.capture(installation.pluginId);
            if (!selected) continue;
            const pkg = this.#host.registry.store.version(selected.selection.ref).pkg;
            this.#host.references.retainPluginRef(this.#owner(run.runId), pkg.ref);
            capture.entries.push({ ref: pkg.ref, generation: installation.grantGeneration, skillIds: pkg.definition.skills.map(s => `${pkg.ref.pluginId}:${s.name}`) });
          }
        });
      }
    } catch { unavailable = true; capture.entries = []; }
    this.db.query("INSERT INTO chat_plugin_documents VALUES(?,?,?,NULL)").run(run.runId, JSON.stringify(capture), unavailable ? "unavailable" : "captured");
  }
  #bound(run: ChatRun, row: Row): Capture {
    const value = JSON.parse(row.capture_json) as Capture;
    if (value.runId !== run.runId || value.initiatorUserId !== (run.initiatorUserId ?? null) || value.ownerAccountId !== run.ownerAccountId || value.agentId !== run.agentId)
      throw new ChatError(409, "chat_plugin_capture_mismatch");
    return value;
  }
  /** Resolve only retained selections. Unknown delivery is never promoted to delivered. */
  async dispatch(run: ChatRun): Promise<ChatPluginDocumentEnvelope | null> {
    if (this.#closed) throw new ChatError(503, "chat_plugin_unavailable");
    const row = this.#row(run.runId); if (!row) return null; // Legacy runs never acquire today's plugins.
    const capture = this.#bound(run, row);
    if (row.state === "released") throw new ChatError(409, "chat_plugin_released");
    if (row.state === "sending") { this.unavailable(run.runId); throw new ChatError(409, "chat_plugin_delivery_unknown"); }
    if (row.state === "delivered") return chatPluginDocumentsSchema.parse(JSON.parse(row.envelope_json!));
    const empty = (reason: "plugin_documents_unavailable" | null): ChatPluginDocumentEnvelope => ({ captureId: capture.captureId, runId: run.runId,
      initiatorUserId: capture.initiatorUserId, snapshot: [], packages: [], reason });
    if (row.state === "unavailable") return empty("plugin_documents_unavailable");
    let envelope: ChatPluginDocumentEnvelope;
    try {
      const packages = await buildPluginResourceTransfers(capture.entries.map(e => this.#host.registry.store.version(e.ref).pkg));
      // Last check after asynchronous package verification, directly before admission is sent.
      for (const e of capture.entries) this.#host.assertGrant(capture.initiatorUserId!, e.ref.pluginId, e.generation);
      envelope = chatPluginDocumentsSchema.parse({ ...empty(null), packages, snapshot: capture.entries.map(e => ({ ref: e.ref,
        skillIds: e.skillIds, commandBindings: [], preparation: null })) });
      if (Buffer.byteLength(JSON.stringify({ run, pluginDocuments: envelope })) > CHAT_PLUGIN_ENVELOPE_BYTES) throw new Error("oversized Chat plugin envelope");
    } catch {
      this.unavailable(run.runId);
      return empty("plugin_documents_unavailable");
    }
    // A cancelled run may have changed while package verification awaited.
    const current = this.db.query<{status:string},[string]>("SELECT status FROM chat_runs WHERE id=?").get(run.runId);
    if (!current || !["queued","running"].includes(current.status)) throw new ChatError(409,"chat_plugin_run_closed");
    const update = this.db.query("UPDATE chat_plugin_documents SET state='sending',envelope_json=? WHERE run_id=? AND state='captured'").run(JSON.stringify(envelope), run.runId);
    if (update.changes !== 1) throw new ChatError(409,"chat_plugin_delivery_conflict");
    return envelope;
  }
  delivered(run: ChatRun, receipts: unknown): void {
    const row = this.#row(run.runId); if (!row || row.state === "unavailable") return;
    if (row.state !== "sending" && row.state !== "delivered") throw new ChatError(409,"chat_plugin_run_closed");
    const envelope = chatPluginDocumentsSchema.parse(JSON.parse(row.envelope_json!));
    validatePluginPreparationReceipts(envelope.packages, receipts);
    this.db.query("UPDATE chat_plugin_documents SET state='delivered' WHERE run_id=? AND state='sending'").run(run.runId);
  }
  undelivered(runId: string): boolean { return this.#row(runId)?.envelope_json == null; }
  unavailable(runId: string): void {
    this.db.query("UPDATE chat_plugin_documents SET state='unavailable' WHERE run_id=? AND state IN ('captured','sending')").run(runId);
  }
  /** Caller has positively observed worker closure, or cancelled before any delivery. */
  release(runId: string): void {
    this.db.transaction(() => { this.db.query("UPDATE chat_plugin_documents SET state='released' WHERE run_id=? AND state!='released'").run(runId); }).immediate();
    this.#host.references.releasePluginRefs(this.#owner(runId));
  }
  /** Chat write lock excludes all admission captures, including other parent connections. */
  recover(): void {
    const releases: string[] = [];
    this.db.transaction(() => {
      const owners = new Set(this.#host.registry.store.retainedResources().filter(r => r.kind === "run" && r.id.startsWith("chat:")).map(r => r.id));
      for (const owner of owners) {
        const runId = owner.slice(5), row = this.#row(runId);
        if (!row) { this.#host.references.releasePluginRefs({kind:"run",id:owner}); continue; }
        const terminal = this.db.query("SELECT 1 FROM chat_runs WHERE id=? AND status IN ('completed','failed','cancelled') AND cancel_delivered=1").get(runId);
        if (row.state === "released" || terminal) {
          if (row.state !== "released") this.db.query("UPDATE chat_plugin_documents SET state='released' WHERE run_id=?").run(runId);
          releases.push(runId);
        }
      }
      // Unknown closure deliberately keeps refs; no timeout/PID inference.
    }).immediate();
    // Tombstones above are durable before reference deletion in the other DB.
    for (const runId of releases) this.#host.references.releasePluginRefs(this.#owner(runId));
  }
  close(): void { if (!this.#closed) { this.#closed = true; this.#host.close(); } }
}
