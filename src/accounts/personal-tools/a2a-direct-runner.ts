/**
 * Drives direct human chat runs targeting `kind: "a2a"` Agents via `resolveGuardedA2aClient`,
 * persisting remote context continuity across turns in `A2aDirectStore` and projecting remote
 * A2A stream/task events into standard `RunEventLog` events via `ParentEventSink`.
 */
import { randomUUID } from "node:crypto";
import { Role, TaskState } from "@a2a-js/sdk";
import type { Artifact, Message, Part, StreamResponse, Task } from "@a2a-js/sdk";
import type { Client } from "@a2a-js/sdk/client";
import {
  A2A_CARD_TIMEOUT_MS,
  A2A_PARTS_PER_ARTIFACT_MAX,
  POLL_MAX_CONSECUTIVE_FAILURES,
  cardIdentity,
  fetchGuardedA2aUrl,
  resolveGuardedA2aClient,
  safeName,
  sha256Hex,
  validMedia,
  validateCardUrl,
  type A2aAttachment,
  type A2aP2pConfig,
  type A2aTargetPolicy,
} from "./a2a-client.ts";
import { parseP2pA2aUrl } from "../../p2p/a2a-card.ts";
import type { P2pDialTarget } from "../../p2p/transport.ts";
import { A2aDirectStore, type A2aDirectRunRecord, type A2aDirectState } from "./a2a-direct-store.ts";
import { A2aTlsError } from "./a2a-tls.ts";
import { AGENT_ARTIFACT_LIMITS, type AgentArtifactKind } from "./agent-artifact-protocol.ts";
import type { ArtifactPublishInput, ArtifactRecord } from "./artifact-store.ts";
import { RunEventLog } from "./run-events/log-store.ts";
import { STAGE_CODES, type StageCode } from "./run-events/model.ts";
import { ParentEventSink } from "./run-events/parent-sink.ts";

export interface A2aDirectTarget {
  cardUrl: string;
  auth: "none" | "bearer";
  certPin?: string;
  allowPrivate?: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
}

export interface A2aDirectStartInput {
  requestId: string;
  userId: string;
  agent: { ownerAccountId: string; agentId: string };
  conversation?: string;
  target: A2aDirectTarget;
  message: string;
  attachments?: A2aAttachment[];
}

export interface A2aDirectRunnerOptions {
  store: A2aDirectStore;
  log: RunEventLog;
  /** Where file/json artifacts returned by the remote peer are saved so callers (e.g. Flybots) can render and download them. */
  artifacts?: { publish(input: ArtifactPublishInput): ArtifactRecord; listByProducer?(producerRequestId: string): ArtifactRecord[] } | null;
  token: (ownerAccountId: string, agentId: string) => string | null;
  targetPolicy?: (ownerAccountId: string, agentId: string) => A2aTargetPolicy | null;
  p2pFetchFor?: (target: P2pDialTarget) => typeof fetch;
  fetch?: typeof fetch;
  netResolve?: (hostname: string) => Promise<string[]>;
  pollMs?: number;
  now?: () => number;
}

interface PendingImport {
  name: string;
  description: string;
  groups: Part[][];
}

interface DirectEntry {
  requestId: string;
  userId: string;
  ownerAccountId: string;
  agentId: string;
  conversationId: string | null;
  target: A2aDirectTarget;
  client: Client;
  sink: ParentEventSink;
  taskId: string | null;
  contextId: string | null;
  artifacts: Map<string, { name: string; text: string }>;
  pendingImports: Map<string, PendingImport>;
  queuedImports: Set<string>;
  importChain: Promise<void>;
  outputId: string;
  startedBody: boolean;
  emittedLength: number;
  lastProgress: string;
  lastStage: StageCode | null;
  runRound: number;
  nextSeq: number;
  abort: AbortController;
  cancelRequested: boolean;
  finishing: boolean;
  done: boolean;
  waiting: boolean;
  staleGuard: boolean;
  streaming: boolean;
  work: Promise<void> | null;
}

const textOf = (parts: readonly Part[] | undefined): string =>
  (parts ?? []).map(part => part.content?.$case === "text" ? String(part.content.value ?? "") : "").filter(Boolean).join("\n");

const dataOf = (parts: readonly Part[] | undefined): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const part of parts ?? []) {
    if (part.content?.$case === "data" && typeof part.content.value === "object" && part.content.value !== null && !Array.isArray(part.content.value)) {
      Object.assign(out, part.content.value);
    }
  }
  return out;
};

const isTerminalState = (state: A2aDirectState): boolean => state === "completed" || state === "failed" || state === "cancelled";
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function buildUserMessage(text: string, taskId: string, contextId: string, attachments: readonly A2aAttachment[] = []): Message {
  const extra: Part[] = attachments.map(item => item.kind === "text"
    ? { content: { $case: "text", value: item.text }, metadata: undefined, filename: item.name, mediaType: "text/plain" }
    : item.kind === "json" ? { content: { $case: "data", value: item.data }, metadata: undefined, filename: item.name, mediaType: "application/json" }
    : item.kind === "url" ? { content: { $case: "url", value: item.url }, metadata: undefined, filename: item.name, mediaType: item.mediaType }
    : { content: { $case: "raw", value: Buffer.from(item.bytes) }, metadata: undefined, filename: item.name, mediaType: item.mediaType });
  return {
    messageId: randomUUID(),
    contextId,
    taskId,
    role: Role.ROLE_USER,
    parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" }, ...extra],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

export class A2aDirectRunner {
  readonly #store: A2aDirectStore;
  readonly #log: RunEventLog;
  readonly #artifacts: NonNullable<A2aDirectRunnerOptions["artifacts"]> | null;
  readonly #token: A2aDirectRunnerOptions["token"];
  readonly #targetPolicy: A2aDirectRunnerOptions["targetPolicy"];
  readonly #p2pFetchFor: A2aDirectRunnerOptions["p2pFetchFor"];
  readonly #fetch: typeof fetch | undefined;
  readonly #netResolve: A2aDirectRunnerOptions["netResolve"];
  readonly #pollMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, DirectEntry>();
  readonly #life = new AbortController();

  constructor(options: A2aDirectRunnerOptions) {
    this.#store = options.store;
    this.#log = options.log;
    this.#artifacts = options.artifacts ?? null;
    this.#token = options.token;
    this.#targetPolicy = options.targetPolicy;
    this.#p2pFetchFor = options.p2pFetchFor;
    this.#fetch = options.fetch;
    this.#netResolve = options.netResolve;
    this.#pollMs = options.pollMs ?? 500;
    this.#now = options.now ?? Date.now;
  }

  close(): void {
    this.#life.abort();
    for (const entry of this.#entries.values()) entry.abort.abort();
    this.#entries.clear();
  }

  start(input: A2aDirectStartInput): void {
    const existingContext = input.conversation === undefined
      ? null
      : this.#store.getConversationContext(input.userId, input.agent.ownerAccountId, input.agent.agentId, input.conversation);
    const work = this.#runFresh({ ...input, existingContext }).catch(() => undefined);
    const entry = this.#entries.get(input.requestId);
    if (entry !== undefined) entry.work = work;
  }

  #p2pFor(ownerAccountId: string, agentId: string, target: A2aDirectTarget): A2aP2pConfig | undefined {
    const parsed = parseP2pA2aUrl(target.cardUrl);
    if (parsed === null || this.#p2pFetchFor === undefined) return undefined;
    const policy = this.#targetPolicy?.(ownerAccountId, agentId);
    const publicKey = target.peerPublicKey || policy?.peerPublicKey || "";
    const relayUrl = target.relayUrl || policy?.relayUrl || "";
    const relayCertPin = target.relayCertPin || policy?.relayCertPin || undefined;
    if (publicKey === "" || relayUrl === "") return undefined;
    return { publicKey, relayUrl, ...(relayCertPin === undefined ? {} : { relayCertPin }), dial: this.#p2pFetchFor };
  }

  async #runFresh(input: A2aDirectStartInput & { existingContext: string | null }): Promise<void> {
    const sink = new ParentEventSink({
      log: this.#log,
      taskId: input.requestId,
      userId: input.userId,
      isTerminal: () => isTerminalState(this.#store.get(input.requestId)?.state ?? "queued"),
    });
    await sink.writeParentEvent({ kind: "status", code: "received" }, { taskId: input.requestId, runRound: 0, sourceSeq: 1 });

    if (input.target.auth === "bearer" && !this.#token(input.agent.ownerAccountId, input.agent.agentId)) {
      await this.#failRun(input.requestId, sink, "remote_auth_missing");
      return;
    }

    let resolved: Awaited<ReturnType<typeof resolveGuardedA2aClient>>;
    try {
      const p2p = this.#p2pFor(input.agent.ownerAccountId, input.agent.agentId, input.target);
      resolved = await resolveGuardedA2aClient({
        cardUrl: input.target.cardUrl,
        auth: input.target.auth,
        token: () => this.#token(input.agent.ownerAccountId, input.agent.agentId),
        ...(input.target.certPin ? { certPin: input.target.certPin } : {}),
        ...(p2p === undefined ? {} : { p2p }),
        allowPrivate: input.target.allowPrivate === true,
        ...(this.#netResolve === undefined ? {} : { netResolve: this.#netResolve }),
        ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
        now: this.#now,
      });
    } catch (error) {
      const code = error instanceof A2aTlsError ? error.code : "remote_unreachable";
      await this.#failRun(input.requestId, sink, code);
      return;
    }

    if (this.#life.signal.aborted || this.#store.get(input.requestId)?.state === "cancelled") return;

    const entry: DirectEntry = {
      requestId: input.requestId,
      userId: input.userId,
      ownerAccountId: input.agent.ownerAccountId,
      agentId: input.agent.agentId,
      conversationId: input.conversation ?? null,
      target: input.target,
      client: resolved.client,
      sink,
      taskId: null,
      contextId: input.existingContext,
      artifacts: new Map(),
      pendingImports: new Map(),
      queuedImports: new Set(),
      importChain: Promise.resolve(),
      outputId: `a2a-${randomUUID().slice(0, 8)}`,
      startedBody: false,
      emittedLength: 0,
      lastProgress: "",
      lastStage: null,
      runRound: 0,
      nextSeq: 2,
      abort: new AbortController(),
      cancelRequested: false,
      finishing: false,
      done: false,
      waiting: false,
      staleGuard: false,
      streaming: false,
      work: null,
    };
    this.#entries.set(input.requestId, entry);
    this.#store.setState(input.requestId, "running", { now: this.#now() });
    await this.#emit(entry, { kind: "status", code: "running" });
    await this.#emit(entry, { kind: "stage", code: "run_started" });

    const message = buildUserMessage(input.message, "", input.existingContext ?? "", input.attachments);
    await this.#sendTurn(entry, message);
  }

  async reply(requestId: string, userId: string, message: string): Promise<void> {
    let entry = this.#entries.get(requestId);
    if (entry === undefined) {
      const record = this.#store.get(requestId);
      if (record === null || record.userId !== userId || record.remoteTaskId === null) throw new Error("a2a_no_task");
      entry = await this.#rebuild(record);
    }
    if (entry.done || entry.taskId === null) throw new Error("a2a_no_task");
    entry.waiting = false;
    entry.staleGuard = true;
    entry.runRound += 1;
    entry.nextSeq = 1;
    entry.outputId = `a2a-${randomUUID().slice(0, 8)}`;
    entry.startedBody = false;
    entry.emittedLength = 0;
    entry.artifacts.clear();
    entry.abort = new AbortController();
    this.#store.setState(requestId, "running", { question: null, now: this.#now() });
    await this.#emit(entry, { kind: "status", code: "running" });
    const followUp = buildUserMessage(message, entry.taskId, entry.contextId ?? entry.taskId);
    entry.work = this.#sendTurn(entry, followUp).catch(() => undefined);
  }

  async cancel(requestId: string, userId: string): Promise<void> {
    let entry = this.#entries.get(requestId);
    const record = this.#store.get(requestId);
    if (record === null || record.userId !== userId || isTerminalState(record.state)) return;

    if (entry !== undefined) {
      entry.cancelRequested = true;
      entry.abort.abort();
    }
    if (record.remoteTaskId !== null) {
      try {
        const client = entry?.client ?? (await this.#rebuild(record)).client;
        await client.cancelTask({ tenant: "", id: record.remoteTaskId, metadata: undefined }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
      } catch { /* best effort remote cancel */ }
    }
    const sink = entry?.sink ?? new ParentEventSink({
      log: this.#log, taskId: requestId, userId, isTerminal: () => isTerminalState(this.#store.get(requestId)?.state ?? "cancelled"),
    });
    if (!isTerminalState(this.#store.get(requestId)?.state ?? "cancelled")) {
      await sink.writeFinal("cancelled", { taskStatus: "cancelled", text: null, reasonCode: "owner_cancelled" });
      this.#store.setState(requestId, "cancelled", { reason: "owner_cancelled", now: this.#now() });
    }
    if (entry !== undefined) {
      entry.done = true;
      this.#entries.delete(requestId);
    }
  }

  async reconcile(): Promise<void> {
    for (const row of this.#store.listOpen()) {
      if (this.#life.signal.aborted || this.#entries.has(row.requestId)) continue;
      if (row.remoteTaskId === null) {
        const sink = new ParentEventSink({ log: this.#log, taskId: row.requestId, userId: row.userId, isTerminal: () => false });
        await this.#failRun(row.requestId, sink, "interrupted_by_restart");
        continue;
      }
      try {
        const entry = await this.#rebuild(row);
        const task = await entry.client.getTask({ tenant: "", id: entry.taskId!, historyLength: 0 }, { signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS) });
        await this.#applyTask(entry, task);
        if (!entry.done && !entry.waiting) {
          entry.work = this.#poll(entry).catch(() => undefined);
        }
      } catch { /* keep durable row readable until next pass or user action */ }
    }
  }

  async #rebuild(record: A2aDirectRunRecord): Promise<DirectEntry> {
    const existing = this.#entries.get(record.requestId);
    if (existing !== undefined && !existing.done) return existing;
    const policy = this.#targetPolicy?.(record.ownerAccountId, record.agentId);
    const certPin = record.certPin || policy?.certPin || "";
    const allowPrivate = record.allowPrivate || policy?.allowPrivate === true;
    const target: A2aDirectTarget = {
      cardUrl: record.cardUrl, auth: record.auth,
      ...(certPin === "" ? {} : { certPin }),
      ...(allowPrivate ? { allowPrivate: true } : {}),
      ...(policy?.peerPublicKey ? { peerPublicKey: policy.peerPublicKey } : {}),
      ...(policy?.relayUrl ? { relayUrl: policy.relayUrl } : {}),
      ...(policy?.relayCertPin ? { relayCertPin: policy.relayCertPin } : {}),
    };
    const p2p = this.#p2pFor(record.ownerAccountId, record.agentId, target);
    const { client } = await resolveGuardedA2aClient({
      cardUrl: target.cardUrl,
      auth: target.auth,
      token: () => this.#token(record.ownerAccountId, record.agentId),
      ...(certPin === "" ? {} : { certPin }),
      ...(p2p === undefined ? {} : { p2p }),
      allowPrivate,
      ...(this.#netResolve === undefined ? {} : { netResolve: this.#netResolve }),
      ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
      now: this.#now,
    });
    const sink = new ParentEventSink({
      log: this.#log, taskId: record.requestId, userId: record.userId,
      isTerminal: () => isTerminalState(this.#store.get(record.requestId)?.state ?? "queued"),
    });
    const queuedImports = new Set<string>();
    try {
      for (const existingRecord of this.#artifacts?.listByProducer?.(record.requestId) ?? []) {
        const remote = existingRecord.source?.remote as { artifact_id?: unknown } | undefined;
        if (typeof remote?.artifact_id === "string" && remote.artifact_id !== "") queuedImports.add(remote.artifact_id);
      }
    } catch { /* best effort dedupe across restart */ }
    const entry: DirectEntry = {
      requestId: record.requestId,
      userId: record.userId,
      ownerAccountId: record.ownerAccountId,
      agentId: record.agentId,
      conversationId: record.conversationId,
      target,
      client,
      sink,
      taskId: record.remoteTaskId,
      contextId: record.remoteContextId,
      artifacts: new Map(),
      pendingImports: new Map(),
      queuedImports,
      importChain: Promise.resolve(),
      outputId: `a2a-${randomUUID().slice(0, 8)}`,
      startedBody: false,
      emittedLength: 0,
      lastProgress: "",
      lastStage: null,
      runRound: 1,
      nextSeq: 1,
      abort: new AbortController(),
      cancelRequested: false,
      finishing: false,
      done: false,
      waiting: record.state === "waiting_for_input",
      staleGuard: false,
      streaming: false,
      work: null,
    };
    this.#entries.set(record.requestId, entry);
    return entry;
  }

  async #sendTurn(entry: DirectEntry, message: Message): Promise<void> {
    const signal = AbortSignal.any([entry.abort.signal, this.#life.signal]);
    try {
      const card = await entry.client.getAgentCard({ signal }).catch(() => null);
      entry.streaming = card?.capabilities?.streaming === true;
      const request = { tenant: "", message, configuration: undefined, metadata: undefined };
      if (entry.streaming) {
        const streamAbort = new AbortController();
        const stream = entry.client.sendMessageStream(request, { signal: AbortSignal.any([signal, streamAbort.signal]) });
        for await (const event of stream) {
          if (entry.done || signal.aborted) return;
          await this.#applyEvent(entry, event);
          if (entry.done || entry.waiting) return;
          if (this.#store.get(entry.requestId)?.state === "waiting_for_approval") {
            streamAbort.abort();
            break;
          }
        }
        if (!entry.done && !entry.waiting && !signal.aborted && entry.taskId !== null) {
          await this.#poll(entry);
        }
      } else {
        const result = await entry.client.sendMessage({ ...request, configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true } }, { signal });
        if ("status" in result) await this.#applyTask(entry, result);
        else await this.#applyMessage(entry, result);
        if (!entry.done && !entry.waiting && !signal.aborted && entry.taskId !== null) {
          await this.#poll(entry);
        }
      }
    } catch (error) {
      if (entry.done || entry.cancelRequested || this.#life.signal.aborted) return;
      if (entry.taskId !== null && !entry.abort.signal.aborted) {
        await this.#poll(entry);
        return;
      }
      const code = error instanceof A2aTlsError ? error.code : "remote_unreachable";
      await this.#finish(entry, "failed", null, code);
    }
  }

  async #poll(entry: DirectEntry): Promise<void> {
    let failures = 0;
    while (!entry.done && !entry.waiting && !entry.abort.signal.aborted && !this.#life.signal.aborted && entry.taskId !== null) {
      await sleep(this.#pollMs);
      if (entry.done || entry.waiting || entry.abort.signal.aborted || this.#life.signal.aborted) return;
      try {
        const task = await entry.client.getTask({ tenant: "", id: entry.taskId, historyLength: 0 }, { signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(A2A_CARD_TIMEOUT_MS)]) });
        failures = 0;
        entry.staleGuard = false;
        await this.#applyTask(entry, task);
      } catch {
        if (++failures >= POLL_MAX_CONSECUTIVE_FAILURES) {
          await this.#finish(entry, "failed", null, "remote_unreachable");
          return;
        }
      }
    }
  }

  async #applyEvent(entry: DirectEntry, event: StreamResponse): Promise<void> {
    const payload = event.payload;
    if (payload === undefined) return;
    switch (payload.$case) {
      case "task": await this.#applyTask(entry, payload.value); return;
      case "message": await this.#applyMessage(entry, payload.value); return;
      case "statusUpdate": {
        entry.staleGuard = false;
        this.#bindRemote(entry, payload.value.taskId, payload.value.contextId);
        if (payload.value.status !== undefined) await this.#applyState(entry, payload.value.status.state, payload.value.status.message);
        return;
      }
      case "artifactUpdate": {
        this.#bindRemote(entry, payload.value.taskId, payload.value.contextId);
        const artifact = payload.value.artifact;
        if (artifact !== undefined) await this.#applyArtifact(entry, artifact, payload.value.append, payload.value.lastChunk === true);
      }
    }
  }

  async #applyTask(entry: DirectEntry, task: Task): Promise<void> {
    this.#bindRemote(entry, task.id, task.contextId);
    const status = task.status;
    const state = status?.state;
    const interrupted = state === TaskState.TASK_STATE_INPUT_REQUIRED || state === TaskState.TASK_STATE_AUTH_REQUIRED;
    const settled = state === TaskState.TASK_STATE_COMPLETED
      || state === TaskState.TASK_STATE_FAILED
      || state === TaskState.TASK_STATE_CANCELED
      || state === TaskState.TASK_STATE_REJECTED
      || (interrupted && !entry.staleGuard);
    for (const artifact of task.artifacts) {
      await this.#applyArtifact(entry, artifact, false, settled);
    }
    if (status === undefined) return;
    if (entry.staleGuard && interrupted) return;
    await this.#applyState(entry, status.state, status.message);
  }

  async #applyMessage(entry: DirectEntry, message: Message): Promise<void> {
    if (message.contextId) this.#bindContext(entry, message.contextId);
    const nonText = (message.parts ?? []).filter(part => part.content !== undefined && part.content.$case !== "text");
    if (nonText.length > 0) {
      const id = message.messageId || "message";
      if (!entry.queuedImports.has(id)) {
        entry.pendingImports.set(id, { name: "attachment", description: "", groups: [nonText] });
        this.#enqueueImport(entry, id);
      }
    }
    await this.#finish(entry, "completed", textOf(message.parts), null);
  }

  async #applyArtifact(entry: DirectEntry, artifact: Artifact, append: boolean, lastChunk: boolean): Promise<void> {
    const chunk = textOf(artifact.parts);
    const prev = entry.artifacts.get(artifact.artifactId);
    const nextText = append && prev !== undefined ? `${prev.text}${chunk}` : chunk;
    entry.artifacts.set(artifact.artifactId, { name: artifact.name, text: nextText });
    this.#collectImport(entry, artifact, append, lastChunk);
    const joined = this.#joinedArtifacts(entry);
    if (joined.length > entry.emittedLength) {
      if (!entry.startedBody) {
        entry.startedBody = true;
        await this.#emit(entry, { kind: "body.start", outputId: entry.outputId });
      }
      const delta = joined.slice(entry.emittedLength);
      if (delta !== "") {
        entry.emittedLength = joined.length;
        await this.#emit(entry, { kind: "body.delta", outputId: entry.outputId, delta });
      }
    }
  }

  #collectImport(entry: DirectEntry, artifact: Artifact, append: boolean, lastChunk: boolean): void {
    if (this.#artifacts === null || entry.queuedImports.has(artifact.artifactId)) return;
    const current = entry.pendingImports.get(artifact.artifactId);
    if (append && current !== undefined) current.groups.push([...artifact.parts]);
    else entry.pendingImports.set(artifact.artifactId, { name: artifact.name, description: artifact.description, groups: [[...artifact.parts]] });
    if (lastChunk) this.#enqueueImport(entry, artifact.artifactId);
  }

  #enqueueImport(entry: DirectEntry, artifactId: string): void {
    const pending = entry.pendingImports.get(artifactId);
    if (pending === undefined || entry.queuedImports.has(artifactId)) return;
    entry.pendingImports.delete(artifactId);
    const hasPayload = pending.groups.some(group => group.some(part => part.content !== undefined && part.content.$case !== "text"));
    if (!hasPayload) return;
    entry.queuedImports.add(artifactId);
    entry.importChain = entry.importChain
      .then(() => this.#importArtifact(entry, artifactId, pending))
      .catch(() => undefined);
  }

  #flushPendingImports(entry: DirectEntry): void {
    for (const id of [...entry.pendingImports.keys()]) this.#enqueueImport(entry, id);
  }

  async #importArtifact(entry: DirectEntry, artifactId: string, pending: PendingImport): Promise<void> {
    if (this.#artifacts === null || entry.done || entry.cancelRequested || this.#life.signal.aborted) return;
    const base = safeName(pending.name, "artifact");
    const description = pending.description.length > AGENT_ARTIFACT_LIMITS.descriptionMaxChars
      ? pending.description.slice(0, AGENT_ARTIFACT_LIMITS.descriptionMaxChars)
      : pending.description;
    const parts = pending.groups
      .flat()
      .filter(part => part.content !== undefined && part.content.$case !== "text")
      .slice(0, A2A_PARTS_PER_ARTIFACT_MAX);
    const cardUrl = cardIdentity(entry.target.cardUrl);
    const remoteTaskId = entry.taskId ?? entry.requestId;
    const remoteContextId = entry.contextId ?? remoteTaskId;
    const save = (kind: AgentArtifactKind, name: string, mediaType: string, content: ArtifactPublishInput["content"], url?: string): void => {
      try {
        this.#artifacts!.publish({
          userId: entry.userId,
          producerRequestId: entry.requestId,
          callId: null,
          kind,
          name,
          description,
          mediaType,
          content,
          now: this.#now(),
          external: {
            remoteTaskId,
            remoteArtifactId: artifactId,
            remoteContextId,
            cardUrl,
            ...(url === undefined ? {} : { url }),
          },
        });
      } catch { /* quota or storage failure on one artifact never fails the run */ }
    };
    const signal = AbortSignal.any([entry.abort.signal, this.#life.signal]);
    for (const part of parts) {
      if (entry.done || entry.cancelRequested || this.#life.signal.aborted) return;
      const mediaType = validMedia(part.mediaType);
      const name = safeName(part.filename, base);
      const content = part.content!;
      if (content.$case === "data") {
        const value: unknown = content.value;
        const data = typeof value === "object" && value !== null && !Array.isArray(value)
          ? value as Record<string, unknown>
          : { value };
        save("json", name, "application/json", { data });
      } else if (content.$case === "raw") {
        const bytes = new Uint8Array(content.value);
        if (bytes.byteLength <= AGENT_ARTIFACT_LIMITS.fileMaxBytes) {
          save("file", name, mediaType ?? "application/octet-stream", { bytes, sha256: sha256Hex(bytes) });
        }
      } else if (content.$case === "url") {
        const allowPrivate = entry.target.allowPrivate === true;
        const p2p = this.#p2pFor(entry.ownerAccountId, entry.agentId, entry.target);
        const parsed = p2p !== undefined ? null : validateCardUrl(content.value, { allowPrivate });
        const recorded = parsed === null ? undefined : (parsed.hash = "", parsed.href);
        const fetched = await fetchGuardedA2aUrl({
          rawUrl: content.value,
          cardUrl: entry.target.cardUrl,
          auth: entry.target.auth,
          token: () => this.#token(entry.ownerAccountId, entry.agentId),
          ...(entry.target.certPin === undefined ? {} : { certPin: entry.target.certPin }),
          ...(p2p === undefined ? {} : { p2p }),
          allowPrivate,
          ...(this.#netResolve === undefined ? {} : { netResolve: this.#netResolve }),
          ...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
          signal,
          now: this.#now,
        });
        if (fetched.kind === "ok") {
          save("file", name, mediaType ?? validMedia(fetched.mediaType) ?? "application/octet-stream", { bytes: fetched.bytes, sha256: sha256Hex(fetched.bytes) }, recorded);
        }
      }
    }
  }

  #joinedArtifacts(entry: DirectEntry): string {
    const resultArtifact = [...entry.artifacts.values()].find(a => a.name === "result" && a.text !== "");
    if (resultArtifact !== undefined) return resultArtifact.text;
    return [...entry.artifacts.values()].map(a => a.text).filter(Boolean).join("\n");
  }

  #bindRemote(entry: DirectEntry, taskId: string, contextId: string): void {
    const effectiveContext = contextId || entry.contextId || taskId;
    if (entry.taskId === null && taskId !== "") {
      entry.taskId = taskId;
      entry.contextId = effectiveContext;
      this.#store.bindRemote(entry.requestId, { taskId, contextId: effectiveContext }, this.#now());
    }
    this.#bindContext(entry, effectiveContext);
  }

  #bindContext(entry: DirectEntry, contextId: string): void {
    if (contextId === "") return;
    entry.contextId = contextId;
    if (entry.conversationId !== null) {
      this.#store.setConversationContext(entry.userId, entry.ownerAccountId, entry.agentId, entry.conversationId, contextId, this.#now());
    }
  }

  async #applyState(entry: DirectEntry, state: TaskState, message: Message | undefined): Promise<void> {
    const said = textOf(message?.parts);
    const data = dataOf(message?.parts);
    switch (state) {
      case TaskState.TASK_STATE_SUBMITTED:
      case TaskState.TASK_STATE_WORKING: {
        if (this.#store.get(entry.requestId)?.state === "waiting_for_approval") {
          this.#store.setState(entry.requestId, "running", { now: this.#now() });
          await this.#emit(entry, { kind: "status", code: "running" });
        }
        const stage = typeof data.stage === "string" && (STAGE_CODES as readonly string[]).includes(data.stage)
          ? data.stage as StageCode : null;
        if (stage !== null && stage !== entry.lastStage) {
          entry.lastStage = stage;
          await this.#emit(entry, { kind: "stage", code: stage });
        } else if (stage === null && said.trim() !== "" && said !== entry.lastProgress) {
          entry.lastProgress = said;
          await this.#emit(entry, { kind: "body.commit", outputId: `progress-${entry.runRound}-${entry.nextSeq}`, text: said, purpose: "progress" });
        }
        return;
      }
      case TaskState.TASK_STATE_INPUT_REQUIRED: {
        this.#flushPendingImports(entry);
        await entry.importChain.catch(() => undefined);
        if (entry.done || entry.cancelRequested) return;
        const question = (said.trim() || "对方需要补充信息。").slice(0, 6_000);
        entry.waiting = true;
        this.#store.setState(entry.requestId, "waiting_for_input", { question, now: this.#now() });
        await this.#emit(entry, { kind: "question", text: question });
        await this.#emit(entry, { kind: "status", code: "waiting_input" });
        return;
      }
      case TaskState.TASK_STATE_AUTH_REQUIRED:
        // Unlike a question, approval is resolved on the remote peer, so keep following the task.
        if (this.#store.get(entry.requestId)?.state !== "waiting_for_approval") {
          this.#store.setState(entry.requestId, "waiting_for_approval", { now: this.#now() });
          await this.#emit(entry, { kind: "status", code: "waiting_approval" });
        }
        return;
      case TaskState.TASK_STATE_COMPLETED: {
        const joined = this.#joinedArtifacts(entry);
        const answer = joined !== "" ? joined : said;
        await this.#finish(entry, "completed", answer, null);
        return;
      }
      case TaskState.TASK_STATE_FAILED:
        await this.#finish(entry, "failed", null, typeof data.reason === "string" ? data.reason : "remote_failed");
        return;
      case TaskState.TASK_STATE_REJECTED:
        await this.#finish(entry, "failed", null, "remote_rejected");
        return;
      case TaskState.TASK_STATE_CANCELED:
        await this.#finish(entry, "cancelled", null, entry.cancelRequested ? "owner_cancelled" : "remote_cancelled");
        return;
      default:
        return;
    }
  }

  async #emit(entry: DirectEntry, event: Parameters<ParentEventSink["writeParentEvent"]>[0]): Promise<void> {
    const sourceSeq = entry.nextSeq++;
    await entry.sink.writeParentEvent(event, { taskId: entry.requestId, runRound: entry.runRound, sourceSeq });
  }

  async #failRun(requestId: string, sink: ParentEventSink, reasonCode: string): Promise<void> {
    this.#store.setState(requestId, "failed", { reason: reasonCode, now: this.#now() });
    await sink.writeFinal("failed", { taskStatus: "failed", text: null, reasonCode });
  }

  async #finish(entry: DirectEntry, state: "completed" | "failed" | "cancelled", text: string | null, reasonCode: string | null): Promise<void> {
    if (entry.done || entry.finishing) return;
    entry.finishing = true;
    if (state !== "cancelled" && !entry.cancelRequested) {
      this.#flushPendingImports(entry);
      await entry.importChain.catch(() => undefined);
    }
    if (entry.done) return;
    entry.done = true;
    const code = state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : reasonCode === "remote_rejected" ? "not_started" : "failed";
    this.#store.setState(entry.requestId, state, { ...(reasonCode === null ? {} : { reason: reasonCode }), now: this.#now() });
    await entry.sink.writeFinal(code, {
      taskStatus: state,
      text: state === "completed" ? (text ?? "") : null,
      outputId: entry.outputId,
      ...(reasonCode === null ? {} : { reasonCode: /^[a-z][a-z0-9_]{0,63}$/.test(reasonCode) ? reasonCode : "remote_failed" }),
    });
    this.#entries.delete(entry.requestId);
  }
}
