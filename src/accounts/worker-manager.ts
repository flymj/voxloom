import { createHash } from "node:crypto";
import { join } from "node:path";
import { ACCOUNT_INTEGRATION_ENVIRONMENT, accountIntegrationDigest } from "../config/account-integrations.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { SHARED_SKILL_ROOTS_ENV, SKILL_SOURCE_HOSTS_ENV } from "../config/skill-roots.ts";
import { GIT_HOSTS_ENV, REPO_CACHE_ENV } from "../config/git-hosts.ts";
import { LOCAL_EXECUTION_ENV, resolveLocalExecution } from "../config/local-execution.ts";
import {
  accountProvisionsDigest,
  distributeProvisions,
  readProvisionsRoot,
  type SharedKnowledgeProvision,
} from "../config/provisions.ts";
import { ensureLlmProxy } from "../admin/llm-proxy.ts";
import { LLM_PROXY_ENVIRONMENT } from "../config/model-proxy-contract.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../chat/model.ts";
import { readSettings } from "../config/settings.ts";
import { inspectChannelSender } from "./channel-sender-context.ts";
import type { AccountStore } from "./store.ts";
import { createRootStreamPort, PrivateTaskParentLink, type PrivateTaskStreamSendPort, type PrivateTaskQuestionActionHandler } from "./private-task-channel.ts";
import { parentLinkRunEventsSinkBound } from "./parent-link-run-events.ts";
import type { ChannelTaskLedger } from "./personal-tools/channel-ledger.ts";
import { log } from "../observability/logger.ts";
import { WEB_ACCESS_DEFAULT_ENV, platformWebAccessSnapshot } from "../web/platform-web-access.ts";
import { platformSharedSkillRoots, platformSkillSourceHosts, sharedSkillConfigSnapshot, sharedSkillRootsSnapshot } from "./shared-skill-roots.ts";
import {
  accountSandboxEnabled,
  accountWorkerCommand,
  accountWorkerEnvironment,
  prepareAccountTenant,
  type AccountWorkerKind,
  type AccountTenantLayout,
} from "./tenant-layout.ts";

export interface AccountWorkerHandle {
  origin: string;
  token: string;
}

export interface AccountWorkerPool {
  ensure(userId: string): Promise<AccountWorkerHandle>;
  streams?(userId: string): Promise<PrivateTaskStreamSendPort>;
  reconcile(): Promise<void>;
  close(): Promise<void>;
}

export interface AccountWorkerProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly stdout?: ReadableStream<Uint8Array> | null;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
  disconnect(): void;
  send?(message: unknown): void;
}

export interface AccountWorkerSpawnOptions {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: "ignore";
  stdout: "pipe";
  stderr: "pipe";
  detached: boolean;
  ipc(message: unknown): void;
  onDisconnect(): void;
}

export type AccountWorkerSpawn = (options: AccountWorkerSpawnOptions) => AccountWorkerProcess;

const STARTUP_MS = 15_000;
const SHUTDOWN_MS = 2_000;
const STABLE_MS = 60_000;

interface Relay {
  message: ((message: unknown) => void) | null;
  disconnect: (() => void) | null;
  exit: (() => void) | null;
}

interface Worker {
  userId: string;
  ready: PromiseWithResolvers<AccountWorkerHandle>;
  handle: AccountWorkerHandle | null;
  child: AccountWorkerProcess | null;
  relay: Relay;
  timer: ReturnType<typeof setTimeout> | null;
  drain: (() => void) | null;
  stopped: boolean;
  stop: Promise<void> | null;
  readyAt: number | null;
  integrationDigest: string | null;
  provisionsDigest: string | null;
  sharedSkillRoots: string | null;
  reconfiguring: boolean;
  privateTask: PrivateTaskParentLink | null;
  privateStreams: ReturnType<typeof createRootStreamPort> | null;
}

function spawnWorker(options: AccountWorkerSpawnOptions): AccountWorkerProcess {
  const child = Bun.spawn(options);
  return {
    pid: child.pid,
    exited: child.exited,
    stderr: child.stderr,
    stdout: child.stdout,
    disconnect: () => child.disconnect(),
    send: (message) => child.send(message),
    kill(signal) {
      // Only signal the new group created by this spawn, never the parent's group.
      if (options.detached && process.platform !== "win32") {
        try { process.kill(-child.pid, signal); } catch {}
      } else {
        child.kill(signal);
      }
    },
  };
}

const WORKER_LINE_MAX = 4_000;
const LEVELS = new Set(["debug", "info", "warn", "error"]);

/**
 * Reads a worker pipe line by line and re-emits each line through the root logger (`component: "worker"`, `account_id`).
 * The logger redacts known secrets and token shapes; a line that is already a logger JSON record keeps its level.
 */
function pipeToLogger(stream: ReadableStream<Uint8Array> | null | undefined, accountId: string, name: "stdout" | "stderr"): () => void {
  if (stream === null || stream === undefined) return () => {};
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const emit = (line: string): void => {
    const text = line.trim();
    if (text === "") return;
    let level: "info" | "warn" | "error" | "debug" = name === "stderr" ? "warn" : "info";
    let correlation: string | undefined;
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as { level?: unknown; correlation_id?: unknown };
        if (typeof parsed.level === "string" && LEVELS.has(parsed.level)) level = parsed.level as typeof level;
        if (typeof parsed.correlation_id === "string") correlation = parsed.correlation_id;
      } catch { /* plain text line */ }
    }
    log(level, "worker", text.slice(0, WORKER_LINE_MAX), { account_id: accountId, stream: name, ...(correlation === undefined ? {} : { correlation_id: correlation }) });
  };
  void (async () => {
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = pending.indexOf("\n")) >= 0) { emit(pending.slice(0, index)); pending = pending.slice(index + 1); }
        if (pending.length > WORKER_LINE_MAX * 2) { emit(pending); pending = ""; }
      }
      emit(pending);
    } catch { /* the pipe closed with the worker */ }
    finally { try { reader.releaseLock(); } catch { /* already released */ } }
  })();
  return () => { void reader.cancel().catch(() => {}); };
}

async function bounded(pending: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), milliseconds); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readiness(message: unknown): AccountWorkerHandle {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new Error("Invalid account worker readiness");
  }
  const { type, origin, token } = message as Record<string, unknown>;
  const match = typeof origin === "string" ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin) : null;
  if (type !== "ready" || match === null || Number(match[1]) > 65_535
    || typeof token !== "string" || token.length < 32 || token.length > 256 || /[^A-Za-z0-9_-]/.test(token)) {
    throw new Error("Invalid account worker readiness");
  }
  return Object.freeze({ origin: origin as string, token });
}

export class AccountWorkerManager implements AccountWorkerPool {
  readonly #paths: VoxLoomPaths;
  readonly #accounts: AccountStore;
  readonly #kind: AccountWorkerKind;
  readonly #spawn: AccountWorkerSpawn;
  readonly #provisions: boolean;
  readonly #proxyRoot: string;
  readonly #chatOnly: boolean;
  readonly #localExecutionDisabled: boolean;
  readonly #hostEnv: (() => boolean) | null;
  readonly #knowledge: ((accountId: string) => SharedKnowledgeProvision[]) | null;
  readonly #questionAction: PrivateTaskQuestionActionHandler | undefined;
  readonly #ledger: (() => ChannelTaskLedger | null) | null;
  readonly #workers = new Map<string, Worker>();
  readonly #failures = new Map<string, { count: number; retryAt: number; integrationDigest: string | null; sharedSkillRoots: string | null }>();
  #closed = false;
  #closing: Promise<void> | null = null;
  #reconciling: Promise<void> | null = null;
  readonly #runEventsUnboundWarned = new Set<string>();

  constructor(options: { paths: VoxLoomPaths; accounts: AccountStore; kind: AccountWorkerKind; spawn?: AccountWorkerSpawn;
    provisions?: boolean; proxyRoot?: string; chatOnly?: boolean;
    hostEnv?: () => boolean;
    knowledge?: (accountId: string) => SharedKnowledgeProvision[];
    /** The serve root's platform channel ledger; only a serve-kind, non-chat manager ever uses it. */
    privateTaskLedger?: () => ChannelTaskLedger | null;
    privateTaskQuestionAction?: PrivateTaskQuestionActionHandler }) {
    this.#questionAction = options.privateTaskQuestionAction;
    this.#paths = options.paths;
    this.#accounts = options.accounts;
    this.#kind = options.kind;
    this.#spawn = options.spawn ?? spawnWorker;
    this.#provisions = options.provisions ?? true;
    this.#proxyRoot = options.proxyRoot ?? options.paths.root;
    this.#chatOnly = options.chatOnly ?? false;
    this.#localExecutionDisabled = resolveLocalExecution(options.paths, process.env).disabled;
    this.#hostEnv = options.hostEnv ?? null;
    this.#knowledge = options.knowledge ?? null;
    this.#ledger = this.#kind === "serve" && !this.#chatOnly ? options.privateTaskLedger ?? null : null;
  }

  async streams(userId: string): Promise<PrivateTaskStreamSendPort> {
    await this.ensure(userId);
    const worker = this.#workers.get(userId);
    if (!worker?.privateStreams || worker.stopped || !this.#enabled(userId)) throw new Error("private_task_unavailable");
    return worker.privateStreams.port;
  }

  async ensure(userId: string): Promise<AccountWorkerHandle> {
    if (this.#closed) throw new Error("Account worker manager is closed");
    if (!this.#enabled(userId)) {
      const existing = this.#workers.get(userId);
      if (existing) await this.#stop(existing, "Account unavailable");
      this.#failures.delete(userId);
      throw new Error("Account unavailable");
    }
    let worker = this.#workers.get(userId);
    if (worker?.stopped) {
      await worker.stop;
      return this.ensure(userId);
    }
    if (worker && await this.#reloadIntegrations(worker)) return this.ensure(userId);
    if (worker && await this.#reloadProvisions(worker)) return this.ensure(userId);
    if (worker && await this.#reloadSharedSkillRoots(worker)) return this.ensure(userId);
    if (!worker) {
      const failure = this.#failures.get(userId);
      if (failure?.integrationDigest !== null && failure?.integrationDigest !== undefined &&
          failure.integrationDigest !== this.#integrationDigest(userId)) this.#failures.delete(userId);
      if (failure?.sharedSkillRoots !== null && failure?.sharedSkillRoots !== undefined &&
          failure.sharedSkillRoots !== sharedSkillRootsSnapshot(this.#paths.root)) this.#failures.delete(userId);
      if ((this.#failures.get(userId)?.retryAt ?? 0) > Date.now()) {
        throw new Error("Account worker unavailable; retry later");
      }
      if (this.#closed) throw new Error("Account worker manager is closed");
      worker = {
        userId, ready: Promise.withResolvers<AccountWorkerHandle>(), handle: null, child: null,
        relay: { message: null, disconnect: null, exit: null }, timer: null, drain: null,
        stopped: false, stop: null, readyAt: null, integrationDigest: null,
        provisionsDigest: null, sharedSkillRoots: null, reconfiguring: false, privateTask: null, privateStreams: null,
      };
      this.#workers.set(userId, worker);
      void worker.ready.promise.catch(() => {});
      void this.#launch(worker);
    }
    let result: AccountWorkerHandle;
    try { result = await worker.ready.promise; }
    catch (error) {
      if (worker.reconfiguring) return this.ensure(userId);
      throw error;
    }
    if (this.#closed) throw new Error("Account worker manager is closed");
    if (!this.#enabled(userId)) {
      await this.#stop(worker, "Account unavailable");
      throw new Error("Account unavailable");
    }
    if (worker.reconfiguring) return this.ensure(userId);
    if (worker.stopped) throw new Error("Account worker unavailable; retry later");
    if (await this.#reloadIntegrations(worker)) return this.ensure(userId);
    if (await this.#reloadProvisions(worker)) return this.ensure(userId);
    if (await this.#reloadSharedSkillRoots(worker)) return this.ensure(userId);
    if (!this.#enabled(userId) || this.#closed || worker.stopped) return this.ensure(userId);
    return result;
  }

  #integrationDigest(userId: string): string {
    return accountIntegrationDigest(join(this.#paths.root, "users", userId));
  }

  async #reloadIntegrations(worker: Worker): Promise<boolean> {
    let digest: string;
    try { digest = this.#integrationDigest(worker.userId); }
    catch {
      this.#failures.delete(worker.userId);
      await this.#stop(worker, "Invalid account integration settings");
      throw new Error("Invalid account integration settings");
    }
    if (worker.integrationDigest === null) return false;
    if (digest === worker.integrationDigest) return worker.reconfiguring;
    await this.#reconfigure(worker);
    return true;
  }

  async #reloadProvisions(worker: Worker): Promise<boolean> {
    if (worker.provisionsDigest === null) return false;
    let digest: string;
    try {
      digest = accountProvisionsDigest(
        readProvisionsRoot(this.#paths.root),
        this.#knowledge === null ? null : this.#knowledge(worker.userId),
      );
    }
    catch { return false; }
    if (digest === worker.provisionsDigest) return false;
    await this.#reconfigure(worker);
    return true;
  }

  async #reloadSharedSkillRoots(worker: Worker): Promise<boolean> {
    if (worker.sharedSkillRoots === null) return false;
    if (worker.sharedSkillRoots === sharedSkillRootsSnapshot(this.#paths.root)) return worker.reconfiguring;
    await this.#reconfigure(worker);
    return true;
  }

  #reconfigure(worker: Worker): Promise<void> {
    worker.reconfiguring = true;
    this.#failures.delete(worker.userId);
    return this.#stop(worker, "Account integration settings changed");
  }

  reconcile(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#reconciling) return this.#reconciling;
    this.#reconciling = this.#reconcile().finally(() => { this.#reconciling = null; });
    return this.#reconciling;
  }

  async #reconcile(): Promise<void> {
    const enabled = new Set(this.#accounts.listUsers().filter((user) => user.enabled).map((user) => user.userId));
    if (this.#chatOnly && this.#workers.has(PLATFORM_CHAT_OWNER_ID)) enabled.add(PLATFORM_CHAT_OWNER_ID);
    for (const userId of this.#failures.keys()) if (!enabled.has(userId)) this.#failures.delete(userId);
    await Promise.all([...this.#workers.values()].filter((worker) => !enabled.has(worker.userId))
      .map((worker) => this.#stop(worker, "Account unavailable")));
    // The parent owns the reconciliation timer; individual failures must not starve other accounts.
    await Promise.allSettled([...enabled].map((userId) => this.ensure(userId)));
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#failures.clear();
    this.#closing = Promise.all([...this.#workers.values()].map((worker) => this.#stop(worker, "Account worker manager is closed")))
      .then(() => {});
    return this.#closing;
  }

  #enabled(userId: string): boolean {
    if (this.#chatOnly && userId === PLATFORM_CHAT_OWNER_ID) return true;
    try { return this.#accounts.getUser(userId)?.enabled === true; } catch { return false; }
  }

  async #launch(worker: Worker): Promise<void> {
    const relay = worker.relay;
    let layout: AccountTenantLayout | null = null;
    relay.message = (message) => {
      if (worker.stopped) return;
      if (layout !== null && worker.privateTask?.handle(message) === true) return;
      if (worker.handle !== null) return;
      try {
        const handle = readiness(message);
        if (!this.#enabled(worker.userId)) {
          void this.#stop(worker, "Account unavailable");
          return;
        }
        worker.handle = handle;
        worker.readyAt = Date.now();
        worker.privateTask?.startPump();
        if (worker.timer !== null) clearTimeout(worker.timer);
        worker.timer = null;
        // Keep the fixed-purpose binding branch alive after readiness.
        worker.ready.resolve(handle);
      } catch {
        this.#fail(worker, "Invalid account worker readiness");
      }
    };
    relay.disconnect = () => this.#fail(worker, "Account worker IPC disconnected");
    relay.exit = () => this.#fail(worker, "Account worker exited");
    worker.timer = setTimeout(() => this.#fail(worker, "Account worker startup timed out"), STARTUP_MS);
    try {
      layout = prepareAccountTenant(this.#paths, worker.userId);
      const ledger = this.#ledger;
      if (ledger !== null) {
        const prepared = layout;
        worker.privateStreams = createRootStreamPort(message => {
          if (worker.stopped || !this.#enabled(worker.userId) || typeof worker.child?.send !== "function") throw new Error("private_task_unavailable");
          worker.child.send(message);
        });
        worker.privateTask = new PrivateTaskParentLink({
          streams: worker.privateStreams,
          ...(this.#questionAction ? { acceptQuestionAction: this.#questionAction } : {}),
          inspectSender: input => inspectChannelSender(input, this.#accounts, readSettings(this.#paths), this.#paths.root),
          accountId: worker.userId, layout: prepared, ledger, ingressIsolated: this.#localExecutionDisabled,
          allowed: () => !this.#closed && !worker.stopped && this.#workers.get(worker.userId) === worker
            && this.#enabled(worker.userId) && typeof worker.child?.send === "function",
          send: response => { if (!worker.stopped) worker.child?.send?.(response); },
          runEvents: envelope => {
            const sink = parentLinkRunEventsSinkBound();
            if (sink === null) {
              if (!this.#runEventsUnboundWarned.has(worker.userId)) {
                this.#runEventsUnboundWarned.add(worker.userId);
                console.warn("VoxLoom run events sink is unbound; dropping account worker run events until the root binds it");
              }
              return;
            }
            sink(envelope);
          },
        });
      }
      const sharedSkillRoots = platformSharedSkillRoots(this.#paths.root);
      const environment = accountWorkerEnvironment(layout, {
        sharedSkillRoots,
        skillSourceHosts: platformSkillSourceHosts(this.#paths.root),
        webAccessDefault: platformWebAccessSnapshot(this.#paths.root),
        ...(this.#hostEnv?.() === true ? { hostEnv: true } : {}),
      });
      worker.sharedSkillRoots = sharedSkillConfigSnapshot(environment[SHARED_SKILL_ROOTS_ENV]!, environment[SKILL_SOURCE_HOSTS_ENV]!, environment[WEB_ACCESS_DEFAULT_ENV]!, JSON.stringify([JSON.parse(environment[GIT_HOSTS_ENV]!), JSON.parse(environment[REPO_CACHE_ENV]!)]));
      if (worker.sharedSkillRoots !== sharedSkillRootsSnapshot(this.#paths.root)) {
        void this.#reconfigure(worker);
        return;
      }
      if (this.#chatOnly) environment.VOXLOOM_CHAT_WORKER = "1";
      // A worker is never more permissive than this process.
      if (this.#localExecutionDisabled) environment[LOCAL_EXECUTION_ENV] = "disabled";
      // Tells the worker its filesystem is confined (agent workspace write gate).
      if (accountSandboxEnabled()) environment.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE = "1";
      const proxy = ensureLlmProxy(this.#proxyRoot);
      environment[LLM_PROXY_ENVIRONMENT.url] = proxy.url;
      environment[LLM_PROXY_ENVIRONMENT.token] = proxy.issueToken(worker.userId);
      // Hash the exact validated values handed to spawn, not a separate file
      // read that could observe A -> B -> A while the environment captured B.
      const integrations = Object.fromEntries(Object.entries(ACCOUNT_INTEGRATION_ENVIRONMENT)
        .flatMap(([key, name]) => environment[name] ? [[key, environment[name]]] : []));
      worker.integrationDigest = createHash("sha256").update(JSON.stringify(integrations)).digest("hex");
      if (worker.integrationDigest !== accountIntegrationDigest(layout.root)) {
        void this.#reconfigure(worker);
        return;
      }
      try {
        if (this.#provisions) {
          const knowledge = this.#knowledge;
          const distributed = distributeProvisions(this.#paths.root, layout.root,
            { accountId: worker.userId, ...(knowledge === null ? {} : { knowledge }) });
          // Same input kind as #reloadProvisions: the digest covers exactly what was written.
          worker.provisionsDigest = accountProvisionsDigest(distributed, knowledge === null ? null : distributed.knowledge);
        }
      } catch {
        this.#fail(worker, "Invalid platform provisions");
        return;
      }
      worker.child = this.#spawn({
        cmd: accountWorkerCommand(layout, this.#kind, { sharedSkillRoots }), cwd: layout.root, env: environment,
        stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32",
        // Bun can invoke callbacks before returning the child handle; cleanup must await that handle.
        ipc: (message) => queueMicrotask(() => relay.message?.(message)),
        onDisconnect: () => queueMicrotask(() => relay.disconnect?.()),
      });
      const stopErr = pipeToLogger(worker.child.stderr, worker.userId, "stderr");
      const stopOut = pipeToLogger(worker.child.stdout, worker.userId, "stdout");
      worker.drain = () => { stopErr(); stopOut(); };
      void worker.child.exited.then(() => relay.exit?.(), () => relay.exit?.());
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid account integration settings") {
        this.#failures.delete(worker.userId);
        void this.#stop(worker, "Invalid account integration settings");
      } else this.#fail(worker, "Account worker startup failed");
    }
  }

  #fail(worker: Worker, message: string): void {
    if (worker.stopped) return;
    const stable = worker.readyAt !== null && Date.now() - worker.readyAt >= STABLE_MS;
    const count = Math.min(stable ? 1 : (this.#failures.get(worker.userId)?.count ?? 0) + 1, 8);
    this.#failures.set(worker.userId, { count, retryAt: Date.now() + Math.min(250 * 2 ** (count - 1), 30_000), integrationDigest: worker.integrationDigest, sharedSkillRoots: worker.sharedSkillRoots });
    void this.#stop(worker, message);
  }

  #stop(worker: Worker, message: string): Promise<void> {
    if (worker.stop) return worker.stop;
    worker.stopped = true;
    worker.handle = null;
    worker.privateTask?.stop();
    worker.privateTask = null;
    worker.privateStreams = null;
    worker.relay.message = worker.relay.disconnect = worker.relay.exit = null;
    if (worker.timer !== null) clearTimeout(worker.timer);
    worker.timer = null;
    worker.stop = (async () => {
      if (worker.child) await this.#terminate(worker.child, worker.drain);
      if (this.#workers.get(worker.userId) === worker) this.#workers.delete(worker.userId);
      worker.child = null;
      worker.drain = null;
      worker.ready.reject(new Error(message));
    })();
    return worker.stop;
  }

  async #terminate(child: AccountWorkerProcess, drain: (() => void) | null): Promise<void> {
    try { child.disconnect(); } catch {}
    if (!await bounded(child.exited, SHUTDOWN_MS)) {
      try { child.kill("SIGTERM"); } catch {}
      if (!await bounded(child.exited, 250)) {
        try { child.kill("SIGKILL"); } catch {}
        await bounded(child.exited, 250);
      }
    }
    drain?.();
  }
}
