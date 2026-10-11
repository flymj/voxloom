import type { ChatPluginDocuments } from "./plugin-documents.ts";
import { z } from "zod";
import type { AccountWorkerPool } from "../accounts/worker-manager.ts";
import type { ChatExecutionPort } from "./coordinator.ts";
import { ChatError, type ChatRun } from "./model.ts";

const pageSchema = z.object({
  events: z
    .array(
      z.object({
        sequence: z.number().int().positive(),
        output: z.object({
          messageKey: z.string().min(1).max(512),
          body: z.string().max(64_000),
          state: z.enum(["streaming", "published", "failed"]),
          streamId: z.string().max(512),
          streamSeq: z.number().int().nonnegative(),
          kind: z.literal("host_notice").optional(),
        }),
      }),
    )
    .max(200),
  complete: z.boolean(),
});
export class ChatWorkerClient implements ChatExecutionPort {
  constructor(readonly workers: AccountWorkerPool, readonly pluginDocuments?: ChatPluginDocuments) {}
  async #request(run: ChatRun, path: string, body?: unknown | (() => Promise<unknown>)): Promise<unknown> {
    const worker = await this.workers.ensure(run.ownerAccountId);
    const target = new URL(worker.origin);
    if (
      target.protocol !== "http:" ||
      target.hostname !== "127.0.0.1" ||
      target.port === "" ||
      target.username ||
      target.password ||
      target.pathname !== "/" ||
      target.search ||
      target.hash
    ) {
      throw new ChatError(503, "worker_unavailable");
    }
    const payload = typeof body === "function" ? await body() : body;
    const response = await fetch(new URL(path, target), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${worker.token}`,
        origin: worker.origin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ChatError(response.status, "worker_unavailable");
    }
    if (response.status === 204) return undefined;
    const reader = response.body?.getReader();
    if (reader === undefined)
      throw new ChatError(502, "invalid_worker_response");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 16 * 1024 * 1024) {
          await reader.cancel();
          throw new ChatError(502, "invalid_worker_response");
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ChatError(502, "invalid_worker_response");
    }
  }
  async dispatch(run: ChatRun): Promise<void> {
    let supplied = false;
    const response = await this.#request(run, "/internal/chat/runs", async () => {
      const pluginDocuments = await this.pluginDocuments?.dispatch(run);
      supplied = pluginDocuments != null;
      return pluginDocuments == null ? run : { run, pluginDocuments };
    });
    if (supplied) this.pluginDocuments!.delivered(run, (response as {pluginReceipts?: unknown})?.pluginReceipts);
  }
  async cancel(run: ChatRun): Promise<void> {
    try {
      const response = await this.#request(
        run,
        `/internal/chat/runs/${encodeURIComponent(run.runId)}/cancel`,
        {},
      );
      if (response !== undefined) throw new ChatError(503, "chat_documents_cleanup_pending");
    } catch (error) {
      // Admission may have been revoked before the worker ever saw this run.
      if (!(error instanceof ChatError && error.status === 404)) throw error;
      if (this.pluginDocuments && !this.pluginDocuments.undelivered(run.runId)) throw new ChatError(503,"chat_documents_cleanup_pending");
    }
  }
  release(run: ChatRun): void { this.pluginDocuments?.release(run.runId); }
  async poll(run: ChatRun) {
    const page = pageSchema.safeParse(
      await this.#request(
        run,
        `/internal/chat/runs/${encodeURIComponent(run.runId)}/events?after=${run.cursor}`,
      ),
    );
    if (!page.success) throw new ChatError(502, "invalid_worker_response");
    return {
      complete: page.data.complete,
      events: page.data.events.map(({ sequence, output: { kind, ...output } }) => ({
        sequence, output: kind === undefined ? output : { ...output, kind },
      })),
    };
  }
}
