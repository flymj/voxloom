import { API_BASE_PATH, BUNDLE_MEDIA_TYPE, SSE_EVENT_NAMES } from "./constants.ts";
import { AgentApiError, errorFromResponse } from "./errors.ts";
import { readSse } from "./sse.ts";
import { abortError, sleep } from "./util.ts";
import { decodeDutyResult } from "./dingtalk-duties.ts";
import type { ComputersResult, ConversationComputer } from "./types.ts";
import type { ContactAgentGrantInput, ContactCardPreview, ContactChatResult, ContactGrantsView, ContactGroupInviteAccepted, ContactGroupInviteView, ContactInviteCreated, ContactInviteView, ContactPeerAgentView, ContactView, FriendAsk, FriendLinkView, FriendsView, GroupAgentControls, GroupControlsView, GroupDraft, GroupInvitationCard, GroupInvitationCreated, GroupInvitationView, GroupJoined, GroupPeopleRemoved, OwnPresence, GroupBlobDownload, GroupBlobHead, GroupBlobMeta, GroupBlobUploadResult, DreamDecisionResult, DreamReport, GroupMemorySettings, GroupPin, GroupPinState, PersonalMemoryDreamResult, PersonalMemoryForgetResult, PersonalMemoryList, PersonalMemoryReceipt, PersonalMemoryRemembered, AgentAttestation, GroupHomeInfo, GroupHomeAddress, GroupLinkGrant, GroupLinkInfo, PersonLink, PersonLinkSignature, PostGroupMessageResult, SignedPersonLink, AgentRef, AgentSkillsDetail, CreateGroupInput, GroupEvent, GroupEventsOptions, GroupStreamMessage, GroupSummary, GroupView, PostGroupMessageInput, UpdateGroupInput, AccountEventMessage, AccountEventsOptions, A2aInboxExchange, A2aGrant, A2aInboxListResult, A2aInboundPolicy, A2aInboundPolicyPatch, A2aInvite, A2aInviteInfo, A2aPreviewResult, AgentBackend, AgentExchange, AgentInfo, ChangeInfo, ChangeTool, LibrarySkill, LibrarySkillDetail, MarketplaceSkillSearch, MarketplaceSkillInstallResult, ChangeState, ImagegenProviderListResult, McpOAuthStartResult, McpOAuthStatus, McpServerListResult, McpServerTestResult, ModelChoice, ProviderDiscoverResult, ProviderListResult, QcaOutboundDelivery, QcaOutboundReview, ScheduleInfo, SkillSourceHostsResult, TwinActiveRunInfo, TwinDraftDecisionInput, TwinDraftInfo, WatchInfo, BundleImportOptions, BundleImportResult, BundlePlan, ConversationHistory, ConversationInfo, DingTalkRobot, DingTalkRobotChatDetail, EventsOptions, LoggedRunEvent, Meta, RunActivity, RunView, StartRunInput, TeamCodeView, TeamPreview, TeamRelayMessage, TeamView, AwayTeamBot, AwayTeamBotRef, TransferredAgent, TransferLink, TransferRunPage, UploadedFileRef } from "./types.ts";

export interface AgentClientOptions {
  /** Server origin such as `http://127.0.0.1:47821`. */
  origin: string;
  /** An account access key (`vlu_…`, scope `mcp`). Sent as a bearer, never anywhere else. */
  token: string;
  fetch?: typeof fetch;
  /** Delay before reconnect number `attempt` (1-based) of an event stream. Default: 200 ms doubling, at most 5 s. */
  retryDelayMs?: (attempt: number) => number;
}

/** Consecutive failed attempts after which an event stream gives up. */
export const MAX_STREAM_FAILURES = 5;
const defaultDelay = (attempt: number): number => Math.min(5_000, 200 * 2 ** (attempt - 1));

const lost = (reason: string): AgentApiError => new AgentApiError("unavailable", `The event stream was lost: ${reason}`, 0);

/** The Agent API (`/api/agent/v1`) as an AgentBackend. */
export function createAgentClient(options: AgentClientOptions): AgentBackend {
  const base = `${options.origin.replace(/\/+$/u, "")}${API_BASE_PATH}`;
  const doFetch = options.fetch ?? ((input: Request | string | URL, init?: RequestInit) => fetch(input, init));
  const delayFor = options.retryDelayMs ?? defaultDelay;
  const authorization = { authorization: `Bearer ${options.token}` };

  async function send(path: string, init: { method?: string; auth?: boolean; body?: unknown; bytes?: Uint8Array; contentType?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: { ...(init.auth === false ? {} : authorization), ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.bytes === undefined ? {} : { "content-type": init.contentType ?? BUNDLE_MEDIA_TYPE }), ...init.headers },
        ...(init.body === undefined ? (init.bytes === undefined ? {} : { body: init.bytes as never }) : { body: JSON.stringify(init.body) }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
    } catch (error) {
      if (init.signal?.aborted) throw abortError(init.signal);
      throw new AgentApiError("unavailable", `The server could not be reached: ${error instanceof Error ? error.message : String(error)}`, 0);
    }
    if (!response.ok) throw await errorFromResponse(response);
    return response;
  }
  async function json<T>(path: string, init: Parameters<typeof send>[1] = {}): Promise<T> {
    const response = await send(path, init);
    try { return await response.json() as T; } catch { throw new AgentApiError("internal_error", "The server answered with an unreadable body.", response.status); }
  }
  const limitQuery = (limit: number | undefined): string => limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`;
  const importQuery = (options: BundleImportOptions & { confirm?: string }): string => {
    const query = new URLSearchParams();
    if (options.confirm !== undefined) query.set("confirm", options.confirm);
    if (options.model !== undefined) query.set("model", options.model);
    for (const [index, ref] of Object.entries(options.knowledge ?? {})) query.set(`kb.${index}`, ref);
    const text = query.toString();
    return text === "" ? "" : `?${text}`;
  };
  const runPath = (id: string): string => `/runs/${encodeURIComponent(id)}`;

  async function* events(id: string, opts: EventsOptions = {}): AsyncGenerator<LoggedRunEvent> {
    const { signal } = opts;
    let cursor = opts.after ?? 0;
    let failures = 0;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      let reason: string | null = null;
      let verdict: AgentApiError | null = null;
      let lastError: AgentApiError | null = null;
      try {
        const response = await send(`${runPath(id)}/events`, {
          headers: { accept: "text/event-stream", ...(cursor > 0 ? { "last-event-id": String(cursor) } : {}) },
          ...(signal === undefined ? {} : { signal }),
        });
        if (response.body === null) throw lost("the response has no body");
        let progressed = false;
        for await (const message of readSse(response.body)) {
          if (message.event === SSE_EVENT_NAMES.error) {
            let code = "internal_error";
            try { const parsed = JSON.parse(message.data) as { code?: unknown }; if (typeof parsed.code === "string") code = parsed.code; } catch { /* keep the default */ }
            verdict = new AgentApiError(code, `The event stream reported ${code}.`, code === "events_expired" ? 410 : 500);
            break;
          }
          if (message.event !== SSE_EVENT_NAMES.run) continue; // unknown event names are ignored
          let logged: LoggedRunEvent;
          try { logged = JSON.parse(message.data) as LoggedRunEvent; } catch { continue; }
          if (typeof logged?.readSeq !== "number" || typeof logged.event?.kind !== "string" || logged.readSeq <= cursor) continue;
          cursor = logged.readSeq;
          progressed = true;
          yield logged;
          if (logged.event.kind === "terminal") return;
        }
        if (progressed) failures = 0;
        // A clean close that delivered nothing new from a finished run means the log was already complete (a resume past the end).
        else if (verdict === null && ["completed", "failed", "cancelled"].includes((await json<{ run: RunView }>(runPath(id), signal === undefined ? {} : { signal })).run.status)) return;
        reason = "the connection closed before the run finished";
        if (verdict !== null) throw verdict;
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        // A server verdict (an error event, a 4xx) is final; only transport trouble and 5xx are retried.
        if (error === verdict || (error instanceof AgentApiError && error.status > 0 && error.status < 500)) throw error;
        reason = error instanceof Error ? error.message : String(error);
        lastError = error instanceof AgentApiError ? error : null;
      }
      failures += 1;
      if (failures >= MAX_STREAM_FAILURES) throw lastError ?? lost(reason ?? "unknown");
      await sleep(delayFor(failures), signal);
    }
  }

  async function* accountEvents(opts: AccountEventsOptions = {}): AsyncGenerator<AccountEventMessage> {
    const { signal } = opts;
    let cursor: number | null = opts.after ?? null;
    let failures = 0;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      let reason = "the connection closed";
      let lastError: AgentApiError | null = null;
      let progressed = false;
      try {
        const response = await send("/events", {
          headers: { accept: "text/event-stream", ...(cursor === null ? {} : { "last-event-id": String(cursor) }) },
          ...(signal === undefined ? {} : { signal }),
        });
        if (response.body === null) throw lost("the response has no body");
        for await (const message of readSse(response.body)) {
          let frame: AccountEventMessage;
          try { frame = JSON.parse(message.data) as AccountEventMessage; } catch { continue; }
          if (typeof frame?.type !== "string" || typeof frame.seq !== "number" || message.event !== frame.type) continue; // not a frame of this contract
          progressed = true;
          if (frame.type === "ready") {
            // The newest cursor. With a cursor already held the replay that follows covers the gap, so it is neither adopted nor shown again.
            if (cursor !== null) continue;
            cursor = frame.seq;
            yield frame;
            continue;
          }
          // An event at or before the cursor was already delivered; `reset` moves the cursor to the server's newest.
          if (frame.type !== "reset" && cursor !== null && frame.seq <= cursor) continue;
          cursor = frame.seq;
          yield frame;
        }
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        // A server verdict (unauthorized, scope, an old server without the route) is final; transport trouble and 5xx are retried.
        if (error instanceof AgentApiError && error.status > 0 && error.status < 500) throw error;
        reason = error instanceof Error ? error.message : String(error);
        lastError = error instanceof AgentApiError ? error : null;
      }
      // A stream that delivered something and then closed is normal (a proxy, a slow-reader close): reconnect at once from the cursor.
      if (progressed) { failures = 0; await sleep(0, signal); continue; }
      failures += 1;
      if (failures >= MAX_STREAM_FAILURES) throw lastError ?? lost(reason);
      await sleep(delayFor(failures), signal);
    }
  }

  const groupPath = (id: string): string => `/groups/${encodeURIComponent(id)}`;
  const agentPath = (agent: AgentRef): string => `/agents/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}`;

  async function* groupEvents(groupId: string, opts: GroupEventsOptions = {}): AsyncGenerator<GroupStreamMessage> {
    const { signal } = opts;
    let cursor = opts.after ?? 0;
    let failures = 0;
    let readyShown = false;
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      let reason = "the connection closed";
      let lastError: AgentApiError | null = null;
      let progressed = false;
      try {
        const response = await send(`${groupPath(groupId)}/events`, {
          headers: { accept: "text/event-stream", ...(cursor > 0 ? { "last-event-id": String(cursor) } : {}) },
          ...(signal === undefined ? {} : { signal }),
        });
        if (response.body === null) throw lost("the response has no body");
        for await (const message of readSse(response.body)) {
          let frame: GroupStreamMessage;
          try { frame = JSON.parse(message.data) as GroupStreamMessage; } catch { continue; }
          if (typeof frame?.type !== "string" || message.event !== frame.type) continue; // not a frame of this contract
          progressed = true;
          if (frame.type === "ready") { if (!readyShown) { readyShown = true; yield frame; } continue; }
          // A logged event carries its seq (and the SSE id); a live-only frame has neither and is passed on as it is.
          if (typeof (frame as { eventId?: unknown }).eventId === "string" && typeof (frame as { seq?: unknown }).seq === "number") {
            const logged = frame as GroupEvent;
            if (logged.seq <= cursor) continue;
            cursor = logged.seq;
            yield logged;
            if (logged.type === "group.deleted") return;
            continue;
          }
          yield frame;
        }
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        // A server verdict (unauthorized, an unknown group, a cursor ahead of the log) is final; transport trouble and 5xx are retried.
        if (error instanceof AgentApiError && error.status > 0 && error.status < 500) throw error;
        reason = error instanceof Error ? error.message : String(error);
        lastError = error instanceof AgentApiError ? error : null;
      }
      if (progressed) { failures = 0; await sleep(0, signal); continue; }
      failures += 1;
      if (failures >= MAX_STREAM_FAILURES) throw lastError ?? lost(reason);
      await sleep(delayFor(failures), signal);
    }
  }

  const awayPath = (ref: AwayTeamBotRef): string => `/teams/away/${encodeURIComponent(ref.serverId)}/${encodeURIComponent(ref.teamId)}/${encodeURIComponent(ref.agentId)}`;
  async function* teamRelay(agentIds: readonly string[], options?: { signal?: AbortSignal }): AsyncGenerator<TeamRelayMessage> {
    const response = await send(`/teams/relay?agents=${agentIds.map(encodeURIComponent).join(",")}`, { headers: { accept: "text/event-stream" }, ...(options?.signal === undefined ? {} : { signal: options.signal }) });
    if (response.body === null) throw lost("the response has no body");
    for await (const message of readSse(response.body)) {
      if (message.event !== "ready" && message.event !== "request" && message.event !== "cancel") continue;
      let data: object;
      try { data = JSON.parse(message.data) as object; } catch { continue; }
      yield { type: message.event, ...data } as TeamRelayMessage;
    }
  }
  const teamPath = (id: string): string => `/teams/${encodeURIComponent(id)}`;
  const teamBotPath = (id: string, agent: AgentRef): string => `${teamPath(id)}/bots/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}`;
  /** One A2A 1.0 JSON-RPC request through this API; the answer (JSON or an event stream) is handed over as it is. */
  const rpc = async (path: string, body: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Response> => {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json", "a2a-version": "1.0" },
        body: JSON.stringify(body),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw new AgentApiError("unavailable", `The server could not be reached: ${error instanceof Error ? error.message : String(error)}`, 0);
    }
    if (!response.ok) throw await errorFromResponse(response);
    return response;
  };

  return {
    meta: async () => ({ backend: "agent-api", ...await json<Meta>("/meta", { auth: false }) }),
    dingTalkRobots: async () => (await json<{ robots: DingTalkRobot[] }>("/dingtalk-robots")).robots,
    dingTalkRobotChat: async conversation => await json<DingTalkRobotChatDetail>(`/dingtalk-robots/chats/${encodeURIComponent(conversation)}`),
    clearDingTalkRobotChat: async conversation => await json<DingTalkRobotChatDetail>(`/dingtalk-robots/chats/${encodeURIComponent(conversation)}/clear`, { method: "POST" }),
    dingTalkDuties: async (agent, action) => decodeDutyResult(action, await json<unknown>(`${agentPath(agent)}/dingtalk-duties`, { method: "POST", body: action })),
    listTwinDrafts: async (opts) => (await json<{ drafts: TwinDraftInfo[] }>(`/twin-drafts${opts?.status ? `?status=${encodeURIComponent(opts.status)}` : ""}`)).drafts,
    listTwinState: async (opts) => {
      const data = await json<{ drafts: TwinDraftInfo[]; active?: TwinActiveRunInfo[] }>(`/twin-drafts${opts?.status ? `?status=${encodeURIComponent(opts.status)}` : ""}`);
      return { drafts: data.drafts, active: Array.isArray(data.active) ? data.active : [] };
    },
    decideTwinDraft: async (draftId, input: TwinDraftDecisionInput) => (await json<{ draft: TwinDraftInfo }>(`/twin-drafts/${encodeURIComponent(draftId)}/decide`, { method: "POST", body: input })).draft,
    draftPublicReply: ({ agent, message }, opts = {}) => json(`${agentPath(agent)}/public-draft`, { method: "POST", body: { message }, ...opts }),
    registerQcaOutbound: async target => { await json("/qca-outbound/register", { method: "POST", body: target }); },
    reviewQcaOutbound: async () => (await json<{ reviews: QcaOutboundReview[] }>("/qca-outbound/review", { method: "POST", body: {} })).reviews,
    decideQcaOutbound: async ({ approve, ...body }) => { await json(approve ? "/qca-outbound/approve" : "/qca-outbound/deny", { method: "POST", body }); },
    claimQcaOutbound: async () => (await json<{ delivery: QcaOutboundDelivery | null }>("/qca-outbound/claim", { method: "POST", body: {} })).delivery,
    renewQcaOutbound: input => json("/qca-outbound/renew", { method: "POST", body: input }),
    reportQcaOutbound: async input => { await json("/qca-outbound/report", { method: "POST", body: input }); },
    admitManagedCloudParent: (input) => json("/managed-cloud/admit", { method: "POST", body: input }),
    invokeManagedCloudParent: (input) => json("/managed-cloud/invoke", { method: "POST", body: input }),
    reviewManagedCloudResult: (input) => json("/managed-cloud/review", { method: "POST", body: input }),
    acceptManagedCloudResult: (input) => json("/managed-cloud/accept", { method: "POST", body: input }),
    finishManagedCloudParent: async (input) => { await json("/managed-cloud/finish", { method: "POST", body: input }); },
    agents: async () => (await json<{ agents: AgentInfo[] }>("/agents")).agents,
    agentExchanges: async (agent) => (await json<{ exchanges: AgentExchange[] }>(`/agents/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}/exchanges`)).exchanges,
    uploadFile: async (input) => (await json<{ upload: UploadedFileRef }>("/uploads", {
      method: "POST",
      bytes: input.bytes,
      contentType: input.mediaType || "application/octet-stream",
      headers: { "x-filename": encodeURIComponent(input.name) },
    })).upload,
    startRun: async (input: StartRunInput) => (await json<{ run: RunView }>("/runs", {
      method: "POST",
      body: { agent: input.agent, input: input.input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
        ...(input.context === undefined ? {} : { context: input.context }), ...(input.files === undefined ? {} : { files: input.files }), ...(input.fileRefs === undefined ? {} : { fileRefs: input.fileRefs }), ...(input.images === undefined ? {} : { images: input.images }),
        ...(input.conversation === undefined ? {} : { conversation: input.conversation }),
        },
    })).run,
    getRun: async (id) => (await json<{ run: RunView }>(runPath(id))).run,
    getRunArtifactContent: async (runId, revisionId) => {
      const response = await send(`${runPath(runId)}/artifacts/${encodeURIComponent(revisionId)}/content`, {});
      const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
      return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType };
    },
    events,
    reply: async (id, input) => (await json<{ run: RunView }>(`${runPath(id)}/reply`, { method: "POST", body: { expectedRevision: input.expectedRevision, message: input.message } })).run,
    steerDelivery: (id, input) => json(`${runPath(id)}/steer`, { method: "POST", body: { ...input, continueDelivery: true } }),
    steer: async (id, input) => (await json<{ status: "accepted" | "deferred" | "unsupported" }>(`${runPath(id)}/steer`, { method: "POST", body: input })).status,
    approve: async (id, approvalId, input) => (await json<{ run: RunView }>(`${runPath(id)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: { expectedRevision: input.expectedRevision, decision: input.decision } })).run,
    conversations: async (opts) => (await json<{ conversations: ConversationInfo[] }>(`/conversations${limitQuery(opts?.limit)}`)).conversations,
    conversationRuns: async (id, opts) => await json<ConversationHistory>(`/conversations/${encodeURIComponent(id)}/runs${limitQuery(opts?.limit)}`),
    computers: async () => await json<ComputersResult>("/computers"),
    forgetComputer: async (id) => await json<ComputersResult>(`/computers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    conversationComputer: async (id) => await json<ConversationComputer>(`/conversations/${encodeURIComponent(id)}/computer`),
    setConversationComputer: async (id, computer) => await json<ConversationComputer>(`/conversations/${encodeURIComponent(id)}/computer`, { method: "PUT", body: { computer } }),
    exportBundle: async (agent, opts = {}) => {
      const query = new URLSearchParams();
      if (opts.memory !== undefined) query.set("memory", opts.memory);
      if (opts.knowledge !== undefined) query.set("knowledge", opts.knowledge);
      const text = query.toString();
      const response = await send(`/agents/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}/bundle${text === "" ? "" : `?${text}`}`, {});
      const bundleId = response.headers.get("x-voxloom-bundle-id"), sha256 = response.headers.get("x-voxloom-bundle-sha256");
      if (bundleId === null || sha256 === null) throw new AgentApiError("internal_error", "The server answered without the bundle headers.", response.status);
      const filename = /filename="([^"]+)"/u.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "agent.vxagent";
      return { bytes: new Uint8Array(await response.arrayBuffer()), bundleId, sha256, filename };
    },
    previewBundle: async (bytes, opts = {}) => (await json<{ plan: BundlePlan }>(`/bundles/preview${importQuery(opts)}`, { method: "POST", bytes })).plan,
    importBundle: async (bytes, opts) => (await json<{ imported: BundleImportResult }>(`/bundles/import${importQuery(opts)}`, { method: "POST", bytes })).imported,
    transferAgent: async (bytes, from, opts) => (await json<{ transferred: TransferredAgent }>(`/transfer/agents?${new URLSearchParams({ account: from.accountId, agent: from.agentId, computer: from.computer, ...(opts?.model === undefined ? {} : { model: opts.model }), ...(opts?.update === true ? { update: "1" } : {}) })}`, { method: "POST", bytes })).transferred,
    transferLinks: async () => (await json<{ links: TransferLink[] }>("/transfer/links")).links,
    linkTransfer: async (from, to) => (await json<{ link: TransferLink }>("/transfer/links", { method: "POST", body: { account: from.accountId, agent: from.agentId, to } })).link,
    transferRuns: async (agentId, opts) => await json<TransferRunPage>(`/transfer/agents/${encodeURIComponent(agentId)}/runs${opts?.after === undefined ? "" : `?after=${encodeURIComponent(opts.after)}`}`),
    transferRunFile: async (runId, index) => new Uint8Array(await (await send(`/transfer/runs/${encodeURIComponent(runId)}/files/${index}`, {})).arrayBuffer()),
    missingTransferRuns: async (from, runs) => (await json<{ missing: string[] }>("/transfer/runs/missing", { method: "POST", body: { account: from.accountId, agent: from.agentId, runs: runs.map(({ runId, first }) => ({ runId, first })) } })).missing,
    transferRun: async (from, run, uploads) => (await json<{ run: { runId: string; conversationId: string; state: "imported" | "existing" } }>("/transfer/runs", { method: "POST", body: { account: from.accountId, agent: from.agentId, run, files: uploads.files, artifacts: uploads.artifacts } })).run,
    createChange: async (input) => await json<{ result?: Record<string, unknown>; change: ChangeInfo }>("/changes", { method: "POST", body: { tool: input.tool, args: input.args ?? {} } }),
    createA2aInvite: async (agent, expectedRevision, options) => await json<A2aInvite>(`/agents/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}/a2a-invite`, {
      method: "POST",
      body: {
        expectedRevision,
        ...(options?.ssh === true ? { ssh: true } : {}),
        ...(options?.label !== undefined ? { label: options.label } : {}),
        ...(options?.wakeOnInbound !== undefined ? { wakeOnInbound: options.wakeOnInbound } : {}),
        ...(options?.reusable !== undefined ? { reusable: options.reusable } : {}),
        ...(options?.rotate === true ? { rotate: true } : {}),
      },
    }),
    previewA2a: async (input) => await json<A2aPreviewResult>("/a2a/preview", {
      method: "POST",
      body: {
        cardUrl: input.cardUrl,
        ...(input.token === undefined ? {} : { token: input.token }),
        ...(input.certPin === undefined ? {} : { certPin: input.certPin }),
        ...(input.peerPublicKey === undefined ? {} : { peerPublicKey: input.peerPublicKey }),
        ...(input.relayUrl === undefined ? {} : { relayUrl: input.relayUrl }),
        ...(input.relayCertPin === undefined ? {} : { relayCertPin: input.relayCertPin }),
        ...(input.allowPrivate === undefined ? {} : { allowPrivate: input.allowPrivate }),
      },
    }),
    listA2aInvites: async () => (await json<{ invites: A2aInviteInfo[] }>("/a2a-invites")).invites,
    updateA2aInvite: async (tokenId, patch) => (await json<{ invite: A2aInviteInfo }>(`/a2a-invites/${encodeURIComponent(tokenId)}`, { method: "PATCH", body: patch })).invite,
    revokeA2aInvite: async (tokenId) => await json<{ tokenId: string; revoked: boolean }>(`/a2a-invites/${encodeURIComponent(tokenId)}`, { method: "DELETE" }),
    listA2aInbox: async (agent, options) => {
      const query = new URLSearchParams();
      if (options?.limit !== undefined) query.set("limit", String(options.limit));
      if (options?.after !== undefined && options.after !== "") query.set("after", options.after);
      if (options?.caller !== undefined && options.caller !== "") query.set("caller", options.caller);
      const text = query.toString();
      return await json<A2aInboxListResult>(`${agentPath(agent)}/a2a-inbox${text === "" ? "" : `?${text}`}`);
    },
    getA2aInboxExchange: async (agent, taskId) => (await json<{ exchange: A2aInboxExchange }>(`${agentPath(agent)}/a2a-inbox/${encodeURIComponent(taskId)}`)).exchange,
    listA2aGrants: async (agent) => (await json<{ grants: A2aGrant[] }>(`${agentPath(agent)}/a2a-grants`)).grants,
    setA2aGrant: async (agent, caller, grant) => (await json<{ grants: A2aGrant[] }>(`${agentPath(agent)}/a2a-grants/${encodeURIComponent(caller)}`, { method: "PUT", body: { full: grant.full, servers: grant.servers } })).grants,
    getA2aInboundPolicy: async () => await json<A2aInboundPolicy>("/a2a-inbound-policy"),
    setA2aInboundPolicy: async (patch: A2aInboundPolicyPatch) => await json<A2aInboundPolicy>("/a2a-inbound-policy", { method: "PATCH", body: patch }),
    listChanges: async (opts) => {
      const query = new URLSearchParams();
      if (opts?.state !== undefined) query.set("state", opts.state satisfies ChangeState);
      if (opts?.limit !== undefined) query.set("limit", String(opts.limit));
      const text = query.toString();
      return (await json<{ changes: ChangeInfo[] }>(`/changes${text === "" ? "" : `?${text}`}`)).changes;
    },
    getChange: async (id) => (await json<{ change: ChangeInfo }>(`/changes/${encodeURIComponent(id)}`)).change,
    decideChange: async (id, input) => (await json<{ change: ChangeInfo }>(`/changes/${encodeURIComponent(id)}`, { method: "POST", body: { decision: input.decision, digest: input.digest, ...(input.fields === undefined ? {} : { fields: input.fields }), ...(input.placement === undefined ? {} : { placement: input.placement }) } })).change,
    listChangeTools: async () => (await json<{ tools: ChangeTool[] }>("/changes/tools")).tools,
    undoChange: async (id) => await json<{ change: ChangeInfo; agentRevision: number | null }>(`/changes/${encodeURIComponent(id)}/undo`, { method: "POST" }),
    listLibrarySkills: async () => (await json<{ skills: LibrarySkill[] }>("/skills")).skills,
    inspectLibrarySkill: async (name) => (await json<{ skill: LibrarySkillDetail }>(`/skills/${encodeURIComponent(name)}`)).skill,
    listAgentSkills: async (agent) => await json<AgentSkillsDetail>(`${agentPath(agent)}/skills`),
    listMcpServers: async () => await json<McpServerListResult>("/mcp-servers"),
    testMcpServer: async (serverId) => await json<McpServerTestResult>(`/mcp-servers/${encodeURIComponent(serverId)}/test`, { method: "POST" }),
    listSkillSourceHosts: async () => await json<SkillSourceHostsResult>("/skill-source-hosts"),
    searchMarketplaceSkills: async ({ ref, query, refresh }) => {
      const params = new URLSearchParams({ ref });
      if (query !== undefined) params.set("query", query);
      if (refresh === true) params.set("refresh", "true");
      return await json<MarketplaceSkillSearch>(`/marketplace/skills?${params}`);
    },
    installMarketplaceSkill: async (input) => await json<MarketplaceSkillInstallResult>("/marketplace/skills", { method: "POST", body: input }),
    listModels: async () => (await json<{ models: ModelChoice[] }>("/models")).models,
    modelsState: async () => {
      const body = await json<{ models: ModelChoice[]; executorCurrent?: boolean }>("/models");
      return { models: body.models, executorCurrent: typeof body.executorCurrent === "boolean" ? body.executorCurrent : null };
    },
    providers: async () => await json<ProviderListResult>("/providers"),
    discoverProvider: async (providerId) => await json<ProviderDiscoverResult>(`/providers/${encodeURIComponent(providerId)}/discover`, { method: "POST" }),
    imagegenProviders: async () => await json<ImagegenProviderListResult>("/imagegen/providers"),
    providerRealtime: (providerId, { model, protocol }) => ({
      url: `${base.replace(/^http/u, "ws")}/providers/${encodeURIComponent(providerId)}/realtime?${new URLSearchParams({ model, protocol })}`, headers: { ...authorization },
    }),
    schedules: async (opts) => {
      const query = new URLSearchParams();
      if (opts?.agentId !== undefined) query.set("agentId", opts.agentId);
      const text = query.toString();
      return (await json<{ schedules: ScheduleInfo[] }>(`/schedules${text === "" ? "" : `?${text}`}`)).schedules;
    },
    schedule: async (command) => {
      const { agentId } = command;
      if (command.operation === "create") {
        const { ownerAccountId, message, schedule, idempotencyKey } = command;
        return json("/schedules", { method: "POST", body: { agent: { ownerAccountId, agentId }, message, schedule, idempotencyKey } });
      }
      const query = new URLSearchParams({ agentId });
      const path = `/schedules/${encodeURIComponent(command.scheduleId)}`;
      if (command.operation === "get") return json(`${path}?${query}`);
      if (command.operation === "delete") {
        query.set("expectedRevision", String(command.revision));
        return json(`${path}?${query}`, { method: "DELETE" });
      }
      return json(`${path}?${query}`, { method: "PATCH", body: { expectedRevision: command.revision,
        ...(command.operation === "set_enabled" ? { enabled: command.enabled } : { message: command.message, schedule: command.schedule }) } });
    },
    startMcpOAuth: async (serverId) => await json<McpOAuthStartResult>(`/mcp/${encodeURIComponent(serverId)}/oauth/start`, { method: "POST" }),
    mcpOAuthStatus: async (serverId) => await json<McpOAuthStatus>(`/mcp/${encodeURIComponent(serverId)}/oauth/status`),
    runActivity: async (id, opts = {}) => {
      const query = new URLSearchParams();
      if (opts.after !== undefined) query.set("after", String(opts.after));
      if (opts.limit !== undefined) query.set("limit", String(opts.limit));
      const text = query.toString();
      return await json<RunActivity>(`${runPath(id)}/activity${text === "" ? "" : `?${text}`}`, opts.signal === undefined ? {} : { signal: opts.signal });
    },
    accountEvents,
    listGroups: async () => (await json<{ groups: GroupSummary[] }>("/groups")).groups,
    createGroup: async (input: CreateGroupInput) => (await json<{ group: GroupView }>("/groups", { method: "POST", body: input })).group,
    getGroup: async id => (await json<{ group: GroupView }>(groupPath(id))).group,
    updateGroup: async (id, patch: UpdateGroupInput) => (await json<{ group: GroupView }>(groupPath(id), { method: "PATCH", body: patch })).group,
    deleteGroup: async id => { await json(groupPath(id), { method: "DELETE" }); },
    addGroupAgents: async (id, agents: AgentRef[]) => (await json<{ group: GroupView }>(`${groupPath(id)}/members`, { method: "POST", body: { agents } })).group,
    removeGroupAgent: async (id, agent: AgentRef) => (await json<{ group: GroupView }>(`${groupPath(id)}/members/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}`, { method: "DELETE" })).group,
    personLinks: async () => (await json<{ links: SignedPersonLink[] }>("/person-links")).links,
    signPersonLink: async (link: PersonLink) => (await json<{ signature: PersonLinkSignature }>("/person-links/sign", { method: "POST", body: link })).signature,
    putPersonLink: async (signed: SignedPersonLink) => (await json<{ link: SignedPersonLink }>("/person-links", { method: "PUT", body: signed })).link,
    deletePersonLink: async personId => (await json<{ deleted: boolean }>(`/person-links/${encodeURIComponent(personId)}`, { method: "DELETE" })).deleted,
    attestGroupAgent: async agent => (await json<{ attestation: AgentAttestation }>("/group-links/attest", { method: "POST", body: { agent } })).attestation,
    addRemoteGroupAgents: async (id, remote) => await json<{ group: GroupView; links?: GroupLinkGrant[] }>(`${groupPath(id)}/members`, { method: "POST", body: { remote } }),
    mintGroupLinkToken: async (id, engineId) => (await json<{ link: GroupLinkGrant }>(`${groupPath(id)}/links/${encodeURIComponent(engineId)}/token`, { method: "POST" })).link,
    putGroupLink: async (id, input) => (await json<{ link: GroupHomeInfo }>(`/group-links/${encodeURIComponent(id)}`, { method: "PUT", body: input })).link,
    groupLinks: async () => (await json<{ links: GroupLinkInfo[] }>("/group-links")).links,
    removeGroupLink: async id => { await json(`/group-links/${encodeURIComponent(id)}`, { method: "DELETE" }); },
    withdrawGroupPost: async (id, eventId) => { await json(`${groupPath(id)}/pending/${encodeURIComponent(eventId)}`, { method: "DELETE" }); },
    handoffGroupHome: async (id, to) => (await json<{ group: GroupView }>(`${groupPath(id)}/home/handoff`, { method: "POST", body: { to } })).group,
    takeoverGroupHome: async (id, input) => (await json<{ group: GroupView }>(`${groupPath(id)}/home/takeover`, { method: "POST", body: input })).group,
    createGroupInvitation: async (id, input) => (await json<{ invitation: GroupInvitationCreated }>(`${groupPath(id)}/invitations`, { method: "POST", body: input ?? {} })).invitation,
    groupInvitations: async id => (await json<{ invitations: GroupInvitationView[] }>(`${groupPath(id)}/invitations`)).invitations,
    revokeGroupInvitation: async (id, invitationId) => { await json(`${groupPath(id)}/invitations/${encodeURIComponent(invitationId)}`, { method: "DELETE" }); },
    previewGroupInvitation: async (code, opts) => (await json<{ card: GroupInvitationCard }>("/group-invitations/preview", { method: "POST", body: { code, ...(opts?.allowPrivate === undefined ? {} : { allowPrivate: opts.allowPrivate }) } })).card,
    acceptGroupInvitation: async input => (await json<{ joined: GroupJoined }>("/group-invitations/accept", { method: "POST", body: input })).joined,
    declineGroupInvitation: async (code, opts) => { await json("/group-invitations/decline", { method: "POST", body: { code, ...(opts?.allowPrivate === undefined ? {} : { allowPrivate: opts.allowPrivate }) } }); },
    listContacts: async () => (await json<{ contacts: ContactView[] }>("/contacts")).contacts,
    getContact: async id => (await json<{ contact: ContactView }>(`/contacts/${encodeURIComponent(id)}`)).contact,
    createContactInvite: async input => (await json<{ invite: ContactInviteCreated }>("/contacts/invites", { method: "POST", body: input ?? {} })).invite,
    contactInvites: async () => (await json<{ invites: ContactInviteView[] }>("/contacts/invites")).invites,
    revokeContactInvite: async id => (await json<{ invite: ContactInviteView }>(`/contacts/invites/${encodeURIComponent(id)}`, { method: "DELETE" })).invite,
    previewContactCard: async (code, opts) => (await json<{ preview: ContactCardPreview }>("/contacts/preview", { method: "POST", body: { code, ...(opts?.allowPrivate === undefined ? {} : { allowPrivate: opts.allowPrivate }) } })).preview,
    connectContact: async (code, opts) => (await json<{ contact: ContactView }>("/contacts/connect", { method: "POST", body: { code, ...(opts?.allowPrivate === undefined ? {} : { allowPrivate: opts.allowPrivate }), ...(opts?.friend === undefined ? {} : { friend: opts.friend }) } })).contact,
    acceptContact: async id => (await json<{ contact: ContactView }>(`/contacts/${encodeURIComponent(id)}/accept`, { method: "POST" })).contact,
    declineContact: async id => (await json<{ contact: ContactView }>(`/contacts/${encodeURIComponent(id)}/decline`, { method: "POST" })).contact,
    removeContact: async id => (await json<{ contact: ContactView }>(`/contacts/${encodeURIComponent(id)}`, { method: "DELETE" })).contact,
    syncContacts: async () => (await json<{ contacts: ContactView[] }>("/contacts/sync", { method: "POST" })).contacts,
    requestContact: async input => (await json<{ contact: ContactView }>("/contacts/request", { method: "POST", body: input })).contact,
    friendCode: (action, code) => json("/contacts/friend-code", { method: "POST", body: { action, code } }),
    openContactChat: async id => (await json<{ chat: ContactChatResult }>(`/contacts/${encodeURIComponent(id)}/chat`, { method: "POST" })).chat,
    contactGrants: async id => (await json<{ grants: ContactGrantsView }>(`/contacts/${encodeURIComponent(id)}/grants`)).grants,
    setContactGrants: async (id, input: { allowGroupInvites?: boolean; joinGroups?: boolean; agents?: ContactAgentGrantInput[] }) => (await json<{ grants: ContactGrantsView }>(`/contacts/${encodeURIComponent(id)}/grants`, { method: "PUT", body: input })).grants,
    contactPeerAgents: async id => (await json<{ agents: ContactPeerAgentView[] }>(`/contacts/${encodeURIComponent(id)}/peer-agents`)).agents,
    contactPeerAgentCard: async (id, agentId) => (await json<{ card: Record<string, unknown> }>(`/contacts/${encodeURIComponent(id)}/peer-agents/${encodeURIComponent(agentId)}/card`)).card,
    contactPeerAgentRpc: (id, agentId, body, options) => rpc(`/contacts/${encodeURIComponent(id)}/peer-agents/${encodeURIComponent(agentId)}/rpc`, body, options),
    friends: async () => await json<FriendsView>("/friends"),
    registerFriendEngine: async engine => await json<FriendsView>("/friends/engine", { method: "PUT", body: engine }),
    requestFriend: async input => await json<FriendsView & { crossed: string | null }>("/friends/requests", { method: "POST", body: input }),
    acceptFriend: async (id, engineId) => await json<{ card: string; name: string }>(`/friends/requests/${encodeURIComponent(id)}/accept`, { method: "POST", body: { engineId } }),
    finishFriend: async id => await json<FriendsView>(`/friends/requests/${encodeURIComponent(id)}/finish`, { method: "POST" }),
    removeFriendRequest: async id => await json<FriendsView>(`/friends/requests/${encodeURIComponent(id)}`, { method: "DELETE" }),
    blockFriend: async username => await json<FriendsView>(`/friends/blocks/${encodeURIComponent(username)}`, { method: "PUT" }),
    unblockFriend: async username => await json<FriendsView>(`/friends/blocks/${encodeURIComponent(username)}`, { method: "DELETE" }),
    takeFriendAsk: async id => await json<FriendAsk>(`/friends/asks/${encodeURIComponent(id)}/take`, { method: "POST" }),
    answerFriendAsk: async (id, answer) => { await json(`/friends/asks/${encodeURIComponent(id)}/answer`, { method: "POST", body: answer }); },
    friendLink: async () => await json<FriendLinkView>("/friends/link"),
    setFriendLink: async link => await json<FriendLinkView>("/friends/link", { method: "PUT", body: link ?? { relayUrl: null } }),
    listTeams: async () => (await json<{ teams: TeamView[] }>("/teams")).teams,
    createTeam: async input => (await json<{ team: TeamView }>("/teams", { method: "POST", body: input })).team,
    updateTeam: async (id, input) => (await json<{ team: TeamView }>(teamPath(id), { method: "PATCH", body: input })).team,
    deleteTeam: async id => { await json(teamPath(id), { method: "DELETE" }); },
    previewTeam: async code => (await json<{ preview: TeamPreview }>("/teams/preview", { method: "POST", body: { code } })).preview,
    joinTeam: async code => (await json<{ team: TeamView }>("/teams/join", { method: "POST", body: { code } })).team,
    leaveTeam: async id => { await json(`${teamPath(id)}/leave`, { method: "POST" }); },
    teamCode: async id => (await json<{ code: TeamCodeView | null }>(`${teamPath(id)}/code`)).code,
    resetTeamCode: async (id, input) => (await json<{ code: TeamCodeView }>(`${teamPath(id)}/code`, { method: "POST", body: input ?? {} })).code,
    removeTeamMember: async (id, accountId) => (await json<{ team: TeamView }>(`${teamPath(id)}/members/${encodeURIComponent(accountId)}`, { method: "DELETE" })).team,
    removeTeamMembersByCode: async (id, codeId) => json<{ removed: number; team: TeamView }>(`${teamPath(id)}/members/remove`, { method: "POST", body: { codeId } }),
    setTeamRole: async (id, accountId, role) => (await json<{ team: TeamView }>(`${teamPath(id)}/members/${encodeURIComponent(accountId)}/role`, { method: "PUT", body: { role } })).team,
    openTeamBot: async (id, agent, input) => (await json<{ team: TeamView }>(teamBotPath(id, agent), { method: "PUT", body: input ?? {} })).team,
    closeTeamBot: async (id, agent) => (await json<{ team: TeamView }>(teamBotPath(id, agent), { method: "DELETE" })).team,
    teamRelay,
    answerTeamRelay: async (requestId, answer) => { await json(`/teams/relay/${encodeURIComponent(requestId)}`, { method: "POST", body: answer }); },
    awayTeamBots: async () => (await json<{ bots: AwayTeamBot[] }>("/teams/away")).bots,
    openAwayTeamBot: async (ref, input) => await json<{ bot: AwayTeamBot; name: string; description: string }>(awayPath(ref), { method: "PUT", body: input ?? {} }),
    closeAwayTeamBot: async ref => { await json(awayPath(ref), { method: "DELETE" }); },
    cancelAwayTeamBot: async (ref, accountId) => { await json(`${awayPath(ref)}/cancel`, { method: "POST", body: { accountId } }); },
    awayTeamBotRpc: (ref, input, options) => rpc(`${awayPath(ref)}/rpc`, { ...input }, options),
    teamBotRpc: (id, agent, body, options) => rpc(`${teamBotPath(id, agent)}/rpc`, body, options),
    inviteContactToGroup: async (id, input) => (await json<{ invite: ContactGroupInviteView }>(`/contacts/${encodeURIComponent(id)}/group-invites`, { method: "POST", body: input })).invite,
    contactGroupInvites: async () => (await json<{ invites: ContactGroupInviteView[] }>("/contacts/group-invites")).invites,
    acceptContactGroupInvite: async (inviteId, input) => (await json<{ joined: ContactGroupInviteAccepted }>(`/contacts/group-invites/${encodeURIComponent(inviteId)}/accept`, { method: "POST", body: input ?? {} })).joined,
    declineContactGroupInvite: async inviteId => (await json<{ invite: ContactGroupInviteView }>(`/contacts/group-invites/${encodeURIComponent(inviteId)}/decline`, { method: "POST" })).invite,
    setGroupRole: async (id, accountId, role) => (await json<{ group: GroupView }>(`${groupPath(id)}/people/${encodeURIComponent(accountId)}/role`, { method: "PUT", body: { role } })).group,
    removeGroupPerson: async (id, accountId) => await json<{ group: GroupView; removed: GroupPeopleRemoved }>(`${groupPath(id)}/people/${encodeURIComponent(accountId)}`, { method: "DELETE" }),
    stopGroup: async id => await json<{ stopped: boolean; seq: number | null; floor: "running" | "quiet"; pending?: true }>(`${groupPath(id)}/stop`, { method: "POST", body: {} }),
    leaveGroup: async id => await json<{ state: "left" | "pending"; eventId: string }>(`${groupPath(id)}/leave`, { method: "POST", body: {} }),
    addMyGroupAgents: async (id, agents) => await json<{ state: "added" | "pending"; group: GroupView }>(`${groupPath(id)}/my-agents`, { method: "POST", body: { agents } }),
    removeMyGroupAgent: async (id, agent) => await json<{ state: "removed" | "pending"; group: GroupView }>(`${groupPath(id)}/my-agents/${encodeURIComponent(agent.ownerAccountId)}/${encodeURIComponent(agent.agentId)}`, { method: "DELETE" }),
    groupAgentControls: async (agent, groupId) => await json<GroupControlsView>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/controls`),
    setGroupAgentControls: async (agent, groupId, controls) => await json<{ controls: GroupAgentControls }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/controls`, { method: "PUT", body: controls }),
    groupAgentDrafts: async (agent, groupId) => (await json<{ drafts: GroupDraft[] }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/drafts`)).drafts,
    decideGroupDraft: async (agent, groupId, grantSeq, decision) => await json<{ grantSeq: number; state: "approved" | "rejected" }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/drafts/${grantSeq}/decision`, { method: "POST", body: { decision } }),
    putPresence: async input => (await json<{ presence: OwnPresence }>("/presence", { method: "PUT", body: input })).presence,
    getPresence: async () => (await json<{ presence: OwnPresence }>("/presence")).presence,
    postGroupMessage: async (id, input: PostGroupMessageInput) => await json<PostGroupMessageResult>(`${groupPath(id)}/messages`, { method: "POST", body: input }),
    decideGroupPin: async (id, pinId, decision) => await json<{ pinId: string; state: GroupPinState; pin?: GroupPin }>(`${groupPath(id)}/pins/${encodeURIComponent(pinId)}/decision`, { method: "POST", body: { decision } }),
    removeGroupPin: async (id, pinId) => await json<{ pinId: string; state: GroupPinState }>(`${groupPath(id)}/pins/${encodeURIComponent(pinId)}`, { method: "DELETE" }),
    putGroupBlob: async (id, sha256, range, options) => await json<GroupBlobUploadResult>(`${groupPath(id)}/blobs/${sha256}`, {
      method: "PUT", bytes: range.bytes, contentType: "application/octet-stream", ...(options?.signal === undefined ? {} : { signal: options.signal }),
      headers: { "content-range": `bytes ${range.start}-${range.start + range.bytes.byteLength - 1}/${range.total}` },
    }),
    headGroupBlob: async (id, sha256) => {
      let response: Response;
      try { response = await doFetch(`${base}${groupPath(id)}/blobs/${sha256}`, { method: "HEAD", headers: authorization }); }
      catch (error) { throw new AgentApiError("unavailable", `The server could not be reached: ${error instanceof Error ? error.message : String(error)}`, 0); }
      const state = response.headers.get("x-blob-state");
      if (response.status === 200 || response.status === 202) {
        return { state: (state ?? "held") as GroupBlobHead["state"], ...(response.headers.get("content-length") === null ? {} : { size: Number(response.headers.get("content-length")) }),
          ...(response.headers.get("content-type") === null ? {} : { mediaType: response.headers.get("content-type")! }), ...(response.headers.get("x-blob-received") === null ? {} : { received: Number(response.headers.get("x-blob-received")) }) };
      }
      if (response.status === 404 && state === "absent") return { state: "absent" };
      if (response.status === 404 && response.headers.get("x-blob-state") === null) { const error = await errorFromResponse(response); if (error.toolCode === "group_not_found") throw error; return { state: "absent" }; }
      if (response.status === 404) return { state: "absent" };
      if (response.status === 410) return { state: (state ?? "removed") as GroupBlobHead["state"] };
      throw await errorFromResponse(response);
    },
    groupBlobMeta: async (id, sha256) => await json<GroupBlobMeta>(`${groupPath(id)}/blobs/${sha256}/meta`),
    getGroupBlob: async (id, sha256, range, options) => {
      const response = await send(`${groupPath(id)}/blobs/${sha256}`, { ...(range === undefined ? {} : { headers: { range: `bytes=${range.start}-${range.end ?? ""}` } }), ...(options?.signal === undefined ? {} : { signal: options.signal }) });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const content = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
      return { status: response.status === 206 ? 206 : 200, bytes, mediaType: response.headers.get("content-type") ?? "application/octet-stream", size: content === null ? bytes.byteLength : Number(content[3]),
        ...(content === null ? {} : { range: { start: Number(content[1]), end: Number(content[2]) } }) };
    },
    removeGroupFile: async (id, messageSeq, sha256) => await json<{ eventId: string; state: "removed" | "pending"; replayed: boolean }>(`${groupPath(id)}/messages/${messageSeq}/attachments/${sha256}`, { method: "DELETE" }),
    uploadGroupBlob: async function (this: AgentBackend, id, bytes, uploadOptions) {
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer)), byte => byte.toString(16).padStart(2, "0")).join("");
      const chunk = Math.min(8 * 1024 * 1024, Math.max(1, uploadOptions?.chunkBytes ?? 4 * 1024 * 1024));
      const head = await this.headGroupBlob!(id, digest);
      if (head.state === "held") return { sha256: digest, state: "complete", size: bytes.byteLength, replayed: true };
      let offset = head.state === "partial" ? Math.min(head.received ?? 0, bytes.byteLength) : 0;
      for (let attempts = 0; ; attempts += 1) {
        const end = Math.min(bytes.byteLength, offset + chunk);
        try {
          const result = await this.putGroupBlob!(id, digest, { bytes: bytes.subarray(offset, end), start: offset, total: bytes.byteLength }, uploadOptions?.signal === undefined ? undefined : { signal: uploadOptions.signal });
          if (result.state === "complete") return result;
          offset = result.received ?? end;
        } catch (error) {
          // A wrong offset says where the engine is: go on from there (a few times), anything else is the caller's.
          const received = error instanceof AgentApiError ? error.details?.received : undefined;
          if (error instanceof AgentApiError && error.toolCode === "offset_mismatch" && typeof received === "number" && attempts < 4) { offset = received; continue; }
          throw error;
        }
      }
    },
    dreamReport: async agent => (await json<{ report: DreamReport }>(`${agentPath(agent)}/dream-report`)).report,
    decideDream: async (agent, input) => await json<DreamDecisionResult>(`${agentPath(agent)}/dream-report/decisions`, { method: "POST", body: input }),
    groupMemorySettings: async (agent, groupId) => (await json<{ settings: GroupMemorySettings }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/memory`)).settings,
    setGroupMemorySettings: async (agent, groupId, patch) => (await json<{ settings: GroupMemorySettings }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/memory`, { method: "PUT", body: patch })).settings,
    forgetGroupMemory: async (agent, groupId, alsoPromoted) => (await json<{ forgotten: { notebook: boolean; candidates: number; promoted: number } }>(`${agentPath(agent)}/groups/${encodeURIComponent(groupId)}/forget`, { method: "POST", body: { alsoPromoted } })).forgotten,
    setMemoryShareable: async (agent, candidateId, shareable) => await json<{ candidateId: string; shareable: string | null }>(`${agentPath(agent)}/memories/${encodeURIComponent(candidateId)}/shareable`, { method: "PUT", body: { shareable } }),
    listPersonalMemories: async (agent, opts) => {
      const query = new URLSearchParams();
      if (opts?.status !== undefined) query.set("status", opts.status);
      if (opts?.limit !== undefined) query.set("limit", String(opts.limit));
      const text = query.toString();
      return await json<PersonalMemoryList>(`${agentPath(agent)}/memories${text === "" ? "" : `?${text}`}`);
    },
    rememberPersonalMemory: async (agent, input) => (await json<{ remembered: PersonalMemoryRemembered }>(`${agentPath(agent)}/memories`, {
      method: "POST",
      body: {
        text: input.text,
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      },
    })).remembered,
    editPersonalMemory: async (agent, candidateId, input) => (await json<{ memory: PersonalMemoryReceipt }>(`${agentPath(agent)}/memories/${encodeURIComponent(candidateId)}`, {
      method: "PUT",
      body: { content: input.content, ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }) },
    })).memory,
    confirmPersonalMemory: async (agent, candidateId, input = {}) => (await json<{ memory: PersonalMemoryReceipt }>(`${agentPath(agent)}/memories/${encodeURIComponent(candidateId)}/confirm`, {
      method: "POST",
      body: { ...(input.use === undefined ? {} : { use: input.use }), ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }) },
    })).memory,
    forgetPersonalMemory: async (agent, candidateId, opts) => {
      const query = opts?.expectedRevision === undefined ? "" : `?expectedRevision=${encodeURIComponent(String(opts.expectedRevision))}`;
      return (await json<{ forgotten: PersonalMemoryForgetResult }>(`${agentPath(agent)}/memories/${encodeURIComponent(candidateId)}${query}`, { method: "DELETE" })).forgotten;
    },
    dreamPersonalMemory: async (agent) => (await json<{ dream: PersonalMemoryDreamResult }>(`${agentPath(agent)}/dream`, { method: "POST" })).dream,
    readGroup: async (id, seq) => await json<{ readSeq: number; unread: number }>(`${groupPath(id)}/read`, { method: "POST", body: { seq } }),
    listWatches: async (opts) => {
      const query = new URLSearchParams();
      if (opts?.agentId !== undefined && opts.agentId !== "") query.set("agentId", opts.agentId);
      if (opts?.status !== undefined) query.set("status", opts.status);
      const text = query.toString();
      return (await json<{ watches: WatchInfo[] }>(`/watches${text === "" ? "" : `?${text}`}`)).watches;
    },
    checkWatch: async (watchId) => (await json<{ watch: WatchInfo }>(`/watches/${encodeURIComponent(watchId)}/check`, { method: "POST" })).watch,
    cancelWatch: async (watchId) => (await json<{ watch: WatchInfo }>(`/watches/${encodeURIComponent(watchId)}`, { method: "DELETE" })).watch,
    groupEvents,
    cancel: async (id) => (await json<{ run: RunView }>(`${runPath(id)}/cancel`, { method: "POST" })).run,
  };
}
