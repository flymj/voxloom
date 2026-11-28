/**
 * Parent-side handlers for `agent_self.watch_*` operations.
 *
 * Enforces strict ownership, destination provenance, and read-tier verification on `mcp_tool` probes.
 */
import type { McpMountHost } from "../../mcp/mount-host.ts";
import { apiConversationOf, fallbackAgentThreadId } from "./api-conversation.ts";
import type { PersonalTaskRequest } from "./model.ts";
import type { ScheduleConversationDelivery } from "./schedule-conversation.ts";
import { scheduleDestinationView, type ScheduleDestination } from "./schedule-store.ts";
import {
  SelfExecutionError,
  watchCancelArgsSchema,
  watchCreateArgsSchema,
  watchGetArgsSchema,
  watchListArgsSchema,
  watchResolveArgsSchema,
  type WatchOperation,
} from "./self-protocol.ts";
import {
  PersonalWatchError,
  toWatchView,
  type PersonalWatchStore,
  type WatchRecord,
} from "./watch-store.ts";
import type { WatchHostEvent } from "./watch-host.ts";

function mapWatchError(error: unknown): never {
  if (error instanceof SelfExecutionError) throw error;
  if (error instanceof PersonalWatchError) {
    if (error.code === "not_found") throw new SelfExecutionError("self_watch_not_found");
    if (error.code === "watch_limit") throw new SelfExecutionError("self_watch_limit");
    if (error.code === "not_active") throw new SelfExecutionError("self_watch_not_active");
    throw new SelfExecutionError("self_invalid_input");
  }
  throw new SelfExecutionError("self_failed");
}

function parseArgs<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  args: unknown,
): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  return parsed.data;
}

function watchSummaryRow(record: WatchRecord) {
  const view = toWatchView(record);
  return {
    watch_id: view.watchId,
    title: view.title,
    mode: view.mode,
    status: view.status,
    checks_run: view.checksRun,
    max_checks: view.maxChecks,
    last_probe_at: view.lastProbeAt === null ? null : new Date(view.lastProbeAt).toISOString(),
    last_probe_summary: view.lastProbeSummary,
    last_error: view.lastError,
    next_check_at: view.nextCheckAt === null ? null : new Date(view.nextCheckAt).toISOString(),
    expires_at: new Date(view.expiresAt).toISOString(),
    destination: view.destination,
  };
}

export async function runWatchOperation(input: {
  store: PersonalWatchStore;
  mcpHost?: Pick<McpMountHost, "tools"> | undefined;
  mountedMcpIds?: readonly string[] | undefined;
  conversations?: ScheduleConversationDelivery | undefined;
  onEvent?: ((userId: string, event: WatchHostEvent) => void) | undefined;
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  requestId: string;
  operation: WatchOperation;
  args: unknown;
  signal: AbortSignal;
  now: number;
}): Promise<Record<string, unknown>> {
  const { store, request, userId, now } = input;
  const watchOrigin = request.source.watch;
  const isRoutineWithoutWatch = (request.source.provider === "routine" || request.source.schedule !== undefined) && watchOrigin === undefined;
  if (isRoutineWithoutWatch) {
    throw new SelfExecutionError("self_scheduled_run");
  }

  const agentThreadId = apiConversationOf(request.source, userId)
    ?? (request.source.agentApi?.management === true ? fallbackAgentThreadId(request.agent.agentId) : null);

  const destinationOf = (value: "task_page" | "conversation" | "initiator" | "agent_thread" | undefined): ScheduleDestination => {
    if (value === "task_page") return { kind: "task_page" };
    if (value === "agent_thread") {
      if (agentThreadId !== null) return { kind: "agent_thread", conversationId: agentThreadId };
      throw new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: ["task_page"] });
    }
    if (value === undefined) {
      if (agentThreadId !== null) return { kind: "agent_thread", conversationId: agentThreadId };
      if (input.conversations) {
        try {
          return input.conversations.bind(request, userId, input.requestId, now, "conversation");
        } catch {
          // fall back to task_page
        }
      }
      return { kind: "task_page" };
    }
    if (input.conversations) return input.conversations.bind(request, userId, input.requestId, now, value);
    throw new SelfExecutionError("self_destination_unsupported", {
      reason: "no_conversation_source",
      supported: [...(agentThreadId === null ? [] : ["agent_thread" as const]), "task_page" as const],
    });
  };

  const emitChanged = (record: WatchRecord): void => {
    try {
      input.onEvent?.(userId, { type: "watch.changed", watchId: record.watchId, status: record.status });
    } catch {
      // observer errors never fail the operation
    }
  };

  try {
    switch (input.operation) {
      case "watch_create": {
        // Prevent recursive watch creation inside an active agent_check loop.
        if (watchOrigin?.mode === "agent_check") {
          throw new SelfExecutionError("self_scheduled_run");
        }
        const args = parseArgs(watchCreateArgsSchema, input.args);
        const mounted = new Set(input.mountedMcpIds ?? []);

        const verifyMcpToolProbe = async (serverId: string, toolName: string): Promise<void> => {
          if (!mounted.has(serverId)) throw new SelfExecutionError("self_mcp_server_unknown");
          if (input.mcpHost === undefined) throw new SelfExecutionError("self_unavailable");
          const listing = await input.mcpHost.tools(request.agent.ownerAccountId, serverId, input.signal);
          if (!listing.ok) {
            if (listing.reason === "unknown_server") throw new SelfExecutionError("self_mcp_server_unknown");
            if (listing.reason === "not_authenticated" || listing.reason === "unauthorized") {
              throw new SelfExecutionError("self_mcp_not_authenticated");
            }
            throw new SelfExecutionError("self_mcp_upstream_unavailable");
          }
          const found = listing.tools.find((item) => item.name === toolName);
          if (found === undefined || found.tier === "denied") {
            throw new SelfExecutionError("self_watch_probe_forbidden");
          }
          if (found.tier !== "read" || found.level !== "read") {
            throw new SelfExecutionError("self_watch_probe_forbidden");
          }
        };

        if (args.probe.kind === "mcp_tool") {
          await verifyMcpToolProbe(args.probe.serverId, args.probe.tool);
        } else if (args.probe.kind === "mcp_task") {
          if (!mounted.has(args.probe.serverId)) throw new SelfExecutionError("self_mcp_server_unknown");
        } else if (args.probe.kind === "event" && args.probe.fallbackProbe !== undefined) {
          if (args.probe.fallbackProbe.kind === "mcp_tool") {
            await verifyMcpToolProbe(args.probe.fallbackProbe.serverId, args.probe.fallbackProbe.tool);
          } else if (!mounted.has(args.probe.fallbackProbe.serverId)) {
            throw new SelfExecutionError("self_mcp_server_unknown");
          }
        }

        const destination = destinationOf(args.destination);
        const executionSource = input.conversations?.capture(request, userId)
          ?? (request.source.provider === "dingtalk" ? null : { kind: "personal" as const });
        if (destination.kind === "conversation" && executionSource?.kind !== "conversation") {
          throw new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: ["task_page"] });
        }

        const { record, wakeToken } = store.create({
          userId,
          ownerAccountId: request.agent.ownerAccountId,
          agentId: request.agent.agentId,
          title: args.title,
          probe: args.probe,
          condition: args.condition,
          cadence: args.cadence,
          onWake: args.on_wake,
          destination,
          executionSource,
          enableWakeWebhook: args.enable_wake_webhook,
          createdFromRequestId: input.requestId,
          now,
        });
        emitChanged(record);
        const note = destination.kind === "agent_thread"
          ? "后台监控已建立，达到条件或超时时会自动唤醒并回到当前对话汇报。现在请用一句话告知用户已开始后台跟踪并结束本轮，不要在当前轮次里等待或轮询。"
          : "后台监控已建立，达到条件或超时时会自动唤醒并汇报。现在请用一句话告知用户已开始后台跟踪并结束本轮，不要在当前轮次里等待或轮询。";
        return {
          watch_id: record.watchId,
          title: record.title,
          mode: record.mode,
          status: record.status,
          next_check_at: record.nextCheckAt === null ? null : new Date(record.nextCheckAt).toISOString(),
          expires_at: new Date(record.expiresAt).toISOString(),
          destination: scheduleDestinationView(record.destination),
          ...(wakeToken === undefined ? {} : { wake_path: `/api/agent/v1/watches/wake/${wakeToken}` }),
          note,
        };
      }

      case "watch_list": {
        const args = parseArgs(watchListArgsSchema, input.args);
        const rows = store.list(userId, { status: args.status ?? "active", limit: 20 });
        return { watches: rows.map(watchSummaryRow) };
      }

      case "watch_get": {
        const args = parseArgs(watchGetArgsSchema, input.args);
        const row = store.get(userId, args.watch_id);
        if (row === null) throw new SelfExecutionError("self_watch_not_found");
        return {
          ...watchSummaryRow(row),
          on_wake_message: row.onWake.message,
          created_at: new Date(row.createdAt).toISOString(),
        };
      }

      case "watch_cancel": {
        const args = parseArgs(watchCancelArgsSchema, input.args);
        if (watchOrigin !== undefined && watchOrigin.watchId !== args.watch_id) {
          throw new SelfExecutionError("self_watch_not_found");
        }
        const cancelled = store.cancel(userId, args.watch_id, now);
        emitChanged(cancelled);
        return { watch_id: cancelled.watchId, status: cancelled.status };
      }

      case "watch_resolve": {
        const args = parseArgs(watchResolveArgsSchema, input.args);
        if (watchOrigin !== undefined && watchOrigin.watchId !== args.watch_id) {
          throw new SelfExecutionError("self_watch_not_found");
        }
        const resolved = store.resolveFromAgent(userId, args.watch_id, {
          outcome: args.outcome,
          nextDelaySeconds: args.next_delay_seconds,
          summary: args.summary,
          now,
        });
        emitChanged(resolved);
        return {
          watch_id: resolved.watchId,
          status: resolved.status,
          next_check_at: resolved.nextCheckAt === null ? null : new Date(resolved.nextCheckAt).toISOString(),
        };
      }
    }
  } catch (error) {
    return mapWatchError(error);
  }
}
