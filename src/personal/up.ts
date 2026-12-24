// `voxloom up`: personal mode (design 2026-11-14 section 5). One foreground process tree on one data directory: the
// console server on loopback, the owner's account and local key, a supervised same-user executor, a default Agent.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { backupBeforeUpgrade, stampBuild } from "../backup/store.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { readSettings } from "../config/settings.ts";
import { startAdminConsole, resolveExecutorConfig, type AdminConsoleHost, type ExecutorWork } from "../admin/console-server.ts";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import { computeRequireDedicated } from "../accounts/personal-tools/channel-admission.ts";
import { resolveDispatchModel } from "../accounts/personal-tools/agent-run.ts";
import { readExecutorPool } from "../executor/executor-pool.ts";
import { buildExecutorModelConfig } from "../executor/link-server.ts";
import { ExecutorModelSync, executorModelConfigDigest } from "../executor/model-sync.ts";
import { Registry } from "../storage/registry.ts";
import { acquireInstanceLock, InstanceLockHeld, type InstanceLock } from "./instance-lock.ts";
import { personalDwsPin } from "./native-dws-pin.ts";
import { wrapCommandWithMacOsDwsSeatbelt } from "./dws-gate.ts";
import { resolveHostEnv } from "./host-env.ts";
import { inspectHostEnvironment } from "./host-tools-probe.ts";
import { executorCommand, executorEnvironment, ExecutorSupervisor, LocalExecutorRefused, planLocalExecutor, prepareLocalExecutor, type ExecutorState, type LocalExecutorLayout } from "./local-executor.ts";
import { rotateLocalKey } from "./local-key.ts";
import { personalA2aIngress, personalSshA2aIngress } from "./a2a-ingress.ts";
import { p2pRelayConfigFromEnv } from "../p2p/transport.ts";
import type { ComputerHub } from "./computers/hub.ts";
import { ComputerHubs, ownerHub } from "./computers/hubs.ts";
import { OwnerRefused, resolveOwner, type PersonalOwner } from "./owner.ts";

export const UP_EXIT = Object.freeze({ ok: 0, failed: 1, refused: 2, alreadyRunning: 7 } as const);
export const DEFAULT_CONSOLE_PORT = 47_821;
export const DEFAULT_AGENT_NAME = "Assistant";
const READY_WAIT_MS = 30_000;
const MODEL_GRACE_MS = 5_000;

export type UpExecutorState = ExecutorState | "external";
export interface UpReady {
  event: "ready";
  origin: string;
  pid: number;
  owner: { accountId: string; username: string };
  executor: UpExecutorState;
  model: "ready" | "missing";
  agent: string | null;
}
export interface UpOptions {
  paths: VoxLoomPaths;
  /** 0 picks a free port. */
  port?: number;
  json?: boolean;
  exitWithParent?: boolean;
  /** Inherit the user's host OS environment directly (default: `true` in personal mode; pass `false` for `--isolated-cli`). */
  hostEnv?: boolean;
  /** The local desktop opts its supervised personal host into its existing DWS organization profiles. */
  nativeDwsProfiles?: boolean;
  /** Explicit absolute path to the DWS binary or executable wrapper script (overrides `VOXLOOM_DWS_BINARY` and PATH). */
  dwsBinary?: string;
  /** Serve the built-in browser Console Web UI (`false` via `--no-web-ui` or `VOXLOOM_NO_WEB_UI=1`). */
  serveWebUi?: boolean;
  /** Resolves when the process should stop (signals); `exitWithParent` adds stdin EOF to it. */
  shutdown: () => Promise<void>;
  /** Environment for the executor link lookup and the child's inherited settings. */
  env?: Record<string, string | undefined>;
  readyTimeoutMs?: number;
  out?: (text: string) => void;
  err?: (text: string) => void;
  /** Receives the ready report as soon as it is known (tests). */
  onReady?: (ready: UpReady) => void;
  /** Test seams of the model watcher: its period (default {@link MODEL_WATCH_MS}) and a step awaited just before the idle executor is replaced. */
  modelWatchMs?: number;
  beforeModelRestart?: () => Promise<void> | void;
}
export interface UpResult { code: number }

function watchStdinEof(): { promise: Promise<void>; cancel(): Promise<void> } {
  const reader = Bun.stdin.stream().getReader();
  const promise = (async () => {
    try { for (;;) if ((await reader.read()).done) return; } catch { /* closed */ }
  })();
  return { promise, cancel: async () => { try { await reader.cancel(); } catch { /* closed */ } } };
}

const MODEL_WATCH_MS = 2_000;

/** A digest of what the executor is told about models (providers, shared models); null when it cannot be read right now. Never a key or an address. */
export function modelConfigDigest(root: string): string | null {
  try {
    const config = buildExecutorModelConfig(root);
    return executorModelConfigDigest(config);
  } catch { return null; }
}

export interface ModelRefreshOptions {
  digest: () => string | null;
  initial: string | null;
  work: () => ExecutorWork;
  restart: () => Promise<void> | void;
  onDeferred?: (work: ExecutorWork) => void;
  onReplaced?: () => void;
}

/**
 * Replace-when-idle for the supervised executor. A changed model digest sets a pending replacement that survives until it is carried out;
 * each tick carries it out only when the executor holds no run (`work().liveRuns`). A busy executor is never replaced: the replacement
 * waits until its runs end by their own limits, so no running work is lost.
 *
 * A task parked on a question, an approval or an account does not hold the executor: its round was closed only after the executor released
 * the Runtime run and recorded it in `executor-parks.json` (with its session), and that record survives a replacement, so the answer
 * continues the same Runtime run on the new executor. A park that could not be released stays a held run and is counted as one.
 */
export function createModelRefresh(options: ModelRefreshOptions): { tick(): void; readonly pending: boolean } {
  let seen = options.initial;
  let pending = false;
  let announced = false;
  return {
    get pending() { return pending; },
    tick() {
      const now = options.digest();
      if (now !== null && now !== seen) { seen = now; pending = true; announced = false; }
      if (!pending) return;
      const work = options.work();
      if (work.liveRuns > 0) {
        if (!announced) { announced = true; try { options.onDeferred?.(work); } catch { /* diagnostics only */ } }
        return;
      }
      pending = false;
      try { options.onReplaced?.(); } catch { /* diagnostics only */ }
      void Promise.resolve(options.restart()).catch(() => undefined);
    },
  };
}

export function modelReady(paths: VoxLoomPaths, ownerAccountId: string): boolean {
  try { resolveDispatchModel(paths, ownerAccountId, PLATFORM_DEFAULT_MODEL_ID); return true; } catch { return false; }
}

export function modelFixText(paths: VoxLoomPaths): string {
  const base = `voxloom --data-dir "${paths.root}" provisions`;
  return `${base} add-provider --provider ID --label TEXT --base-url URL --api-key KEY --models ID,ID\n    then restart voxloom up`;
}

async function api(origin: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers as Record<string, string> | undefined) } });
}

/** The name of the owner's Agent, creating the default one (through the MCP `create_agent` tool) when there is none. */
async function ensureDefaultAgent(origin: string, token: string, ownerAccountId: string, modelIsReady: boolean): Promise<string | null> {
  const listed = await api(origin, token, "/api/agent/v1/agents");
  if (listed.status !== 200) return null; // never create a second Agent because a listing failed
  {
    const agents = ((await listed.json()) as { agents?: Array<Record<string, any>> }).agents ?? [];
    const own = agents.find(agent => agent.ownerAccountId === ownerAccountId);
    if (own !== undefined) return String(own.name ?? own.displayName ?? own.agentId);
  }
  // Omitting the model takes the platform default; without a shared model that is refused, so name the sentinel: the Agent
  // follows the default once it exists and its runs fail with `personal_model_unavailable` until then.
  const args: Record<string, unknown> = { idempotencyKey: crypto.randomUUID(), name: DEFAULT_AGENT_NAME, ...(modelIsReady ? {} : { model: PLATFORM_DEFAULT_MODEL_ID }) };
  const response = await api(origin, token, "/api/mcp/v1", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: args } }) });
  const result = ((await response.json().catch(() => null)) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } } | null)?.result;
  if (response.status !== 200 || result === undefined || result.isError === true) return null;
  try { return String((JSON.parse(result.content?.[0]?.text ?? "{}") as { name?: string }).name ?? DEFAULT_AGENT_NAME); } catch { return DEFAULT_AGENT_NAME; }
}

export async function runUp(options: UpOptions): Promise<UpResult> {
  const { paths } = options;
  const baseEnv = options.env ?? process.env;
  const dwsBinaryOverride = options.dwsBinary?.trim();
  const env = dwsBinaryOverride ? { ...baseEnv, VOXLOOM_DWS_BINARY: dwsBinaryOverride } : baseEnv;
  const out = options.out ?? ((text: string) => { process.stdout.write(text); });
  const err = options.err ?? ((text: string) => { process.stderr.write(text); });
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });

  // 1. One instance per data directory. `voxloom console` does not take the lock, so a live endpoint file also refuses.
  let lock: InstanceLock;
  const running = (pid: number) => {
    const endpoint = readEndpointFile(paths.root);
    err(`voxloom up: already running on ${paths.root} (pid ${pid})${endpoint === null ? `; if no such process exists, remove ${join(paths.root, "up.lock")}` : `; endpoint ${endpoint.origin}`}\n`);
    if (endpoint !== null && options.json === true) out(`${JSON.stringify({ event: "already_running", origin: endpoint.origin, pid })}\n`);
    return { code: UP_EXIT.alreadyRunning };
  };
  try { lock = acquireInstanceLock(paths.root); } catch (error) {
    if (error instanceof InstanceLockHeld) return running(error.holder.pid);
    throw error;
  }
  const endpointHolder = readEndpointFile(paths.root);
  if (endpointHolder !== null) { lock.release(); return running(endpointHolder.pid); }

  let host: AdminConsoleHost | null = null;
  let supervisor: ExecutorSupervisor | null = null;
  let computers: ComputerHub | null = null;
  let watcher: ReturnType<typeof setInterval> | null = null;
  const stdinLifeline = options.exitWithParent === true ? watchStdinEof() : null;
  const shutdown = stdinLifeline !== null ? Promise.race([options.shutdown(), stdinLifeline.promise]) : options.shutdown();
  try {
    // Before anything is opened: what another version left is copied, so that one can go back to it. Whoever waits for `ready` hears that it takes a while.
    let told = 0;
    const backup = await backupBeforeUpgrade(paths.root, { onProgress: (bytes, total) => {
      if (options.json !== true || Date.now() - told < 1_000) return;
      told = Date.now();
      out(`${JSON.stringify({ event: "backup", bytes, total })}\n`);
    } });
    if (backup !== null) err("id" in backup ? `voxloom up: another version used this data last; backup ${backup.id} made\n` : "voxloom up: not enough disk space for a backup before the upgrade; went on without one\n");
    // 5. The executor: an installed one (link configured by options/env) wins; otherwise ours, never beside dedicated isolation.
    const external = resolveExecutorConfig(undefined, env) !== null;
    let layout: LocalExecutorLayout | null = null;
    if (!external) {
      if (computeRequireDedicated({ isolationMode: readSettings(paths).isolation.mode, poolReason: readExecutorPool(paths.root).reason })) {
        err("voxloom up: this data directory requires dedicated executors (isolation mode dedicated_executors or an executor pool); personal mode runs the Agent as your own OS user and is refused here.\n");
        return { code: UP_EXIT.refused };
      }
      planLocalExecutor(paths.root); // refuses an over-long socket path before anything is created
    }
    // 3. The owner. (Registry handles here are short-lived: the console opens its own.)
    let owner: PersonalOwner;
    {
      const registry = Registry.open(paths.registryDb);
      try { owner = await resolveOwner(paths, registry.accounts()); } finally { registry.close(); }
    }
    if (!external) layout = prepareLocalExecutor(paths.root);
    const hostEnv = !external && options.hostEnv !== false;
    const serveWebUi = options.serveWebUi ?? (env.VOXLOOM_NO_WEB_UI !== "1");
    const resolvedEnv = await resolveHostEnv({ env, hostEnv });
    const hostEnvironment = inspectHostEnvironment({ hostEnv, env: resolvedEnv });
    const nativeDws = personalDwsPin({
      enabled: options.nativeDwsProfiles === true,
      hostEnv,
      ownerAccountId: owner.accountId,
      path: resolvedEnv.PATH ?? "",
      binary: resolvedEnv.VOXLOOM_DWS_BINARY,
    });
    const a2aIngress = personalA2aIngress(env);
    const sshA2aIngress = personalSshA2aIngress(env);
    const p2pRelay = p2pRelayConfigFromEnv(env);
    // What the supervised executor has read of the model configuration; the host feeds it, gates run admission on it and reports it.
    const modelSync = new ExecutorModelSync();
    // The owner's other computers attach here. Without the socket the Agent still works on this computer.
    computers = ownerHub(paths.root, owner.accountId, text => err(`voxloom up: ${text}\n`));
    try { await computers.start(); } catch (error) {
      err(`voxloom up: other computers cannot attach: ${error instanceof Error ? error.message : String(error)}\n`);
      await computers.close().catch(() => undefined);
      computers = null;
    }
    // 2. Console on loopback only, registration closed while we run.
    host = await startAdminConsole({
      paths, hostname: "127.0.0.1", port: options.port ?? DEFAULT_CONSOLE_PORT, registration: "closed", hostEnvironment, serveWebUi,
      // Personal mode has no `serve`: the nightly Dream and hourly memory hygiene run here (feature `personal-memory`).
      memoryUpkeep: true,
      personalOwnerId: owner.accountId,
      ...(nativeDws ? { nativeDws } : {}),
      ...(computers === null ? {} : { computers: new ComputerHubs({ root: paths.root, owner: { id: owner.accountId, hub: computers }, visitor: (accountId) => host?.visitor(accountId) === true }) }),
      ...(hostEnv ? { dwsGateHostEnv: resolvedEnv } : {}),
      ...(a2aIngress === undefined ? {} : { a2aIngress: { ...a2aIngress, ownerId: owner.accountId } }),
      ...(sshA2aIngress === undefined ? {} : { sshA2aIngress: { ...sshA2aIngress, ownerId: owner.accountId } }),
      ...(p2pRelay === undefined ? {} : { p2pRelay }),
      ...(layout === null ? {} : { executor: { mode: "local" as const, linkDir: layout.linkDir, linkGroupGid: layout.linkGroupGid, secretFile: layout.secretFile, modelSync } }),
    });
    const origin = host.origin;
    if (layout !== null) {
      const execCmd = hostEnv ? wrapCommandWithMacOsDwsSeatbelt(executorCommand(layout), resolvedEnv) : executorCommand(layout);
      supervisor = new ExecutorSupervisor({ command: execCmd, env: executorEnvironment(resolvedEnv, { hostEnv }), isLive: () => host!.executorLive() });
      // The executor reads its model configuration (providers and models) once, when it starts. A provider added while we run (the
      // add_model_provider Change, the Console, the CLI) would otherwise stay invisible to it until up is restarted: replace the child, but
      // only when no run is held. Replacing it would end its runs (`executor_disconnected`); tasks parked on a question keep their
      // released Runtime run in the executor's park file and continue on the replacement.
      const refresh = createModelRefresh({
        digest: () => modelConfigDigest(paths.root), initial: modelConfigDigest(paths.root), work: () => host!.executorWork(),
        restart: async () => { await options.beforeModelRestart?.(); await supervisor?.restart(); },
        onDeferred: (work) => err(`voxloom up: the model configuration changed; the executor is replaced once its ${work.liveRuns} running task(s) finish\n`),
        onReplaced: () => err("voxloom up: the model configuration changed; replacing the executor (nothing is running)\n"),
      });
      modelSync.supervise({
        digest: () => modelConfigDigest(paths.root),
        busy: () => host!.executorWork().liveRuns > 0,
        check: () => refresh.tick(),
      });
      supervisor.start();
      watcher = setInterval(() => refresh.tick(), options.modelWatchMs ?? MODEL_WATCH_MS);
      watcher.unref?.();
    }
    const executorState = (): UpExecutorState => external ? "external" : supervisor!.state;

    // 4. The local key. (No account login link: that mechanism is addressed to a staff identity. The browser Console is
    // reached with the operator URL `voxloom console` prints too; it is shown in the human output only.)
    let key: ReturnType<typeof rotateLocalKey>;
    {
      const registry = Registry.open(paths.registryDb);
      try { key = rotateLocalKey(paths, registry.accounts(), { accountId: owner.accountId, origin }); } finally { registry.close(); }
    }
    stampBuild(paths.root);

    // 7. Readiness, bounded: the executor connects (or fails), the model resolves (a short grace, then "missing").
    const started = Date.now();
    const budget = Math.min(options.readyTimeoutMs ?? READY_WAIT_MS, READY_WAIT_MS);
    let model = modelReady(paths, owner.accountId);
    for (;;) {
      const elapsed = Date.now() - started;
      const executorSettled = executorState() !== "starting";
      model = model || modelReady(paths, owner.accountId);
      if (executorSettled && (model || elapsed >= MODEL_GRACE_MS)) break;
      if (elapsed >= budget) break;
      await Bun.sleep(100);
    }
    // 6. The default Agent.
    const agent = await ensureDefaultAgent(origin, key.token, owner.accountId, model).catch(() => null);

    const ready: UpReady = { event: "ready", origin, pid: process.pid, owner: { accountId: owner.accountId, username: owner.username }, executor: executorState(), model: model ? "ready" : "missing", agent };
    if (options.json === true) out(`${JSON.stringify(ready)}\n`);
    else {
      out([
        "VoxLoom personal mode is up",
        `  endpoint: ${origin}`,
        `  owner:    ${owner.username}${owner.created ? " (created)" : ""}`,
        `  executor: ${ready.executor}${ready.executor === "starting" ? " (not connected yet)" : ready.executor === "failed" ? " (the executor child keeps exiting; see its messages above)" : ""}`,
        `  model:    ${ready.model}${model ? "" : `\n    no shared model yet; add one with:\n    ${modelFixText(paths)}`}`,
        `  agent:    ${agent ?? "none (could not create the default Agent)"}`,
        `  host env: ${hostEnvironment.mode}${hostEnvironment.mode === "host" && hostEnvironment.detectedTools.length > 0 ? ` (${hostEnvironment.detectedTools.map(t => t.cli).join(", ")})` : ""}`,
        serveWebUi ? `  console:  ${host.openUrl}` : "  web ui:   disabled",
        "  try:      voxloom ask \"hello\"",
        "",
      ].join("\n"));
    }
    options.onReady?.(ready);
    await shutdown;
    return { code: UP_EXIT.ok };
  } catch (error) {
    if (error instanceof OwnerRefused || error instanceof LocalExecutorRefused) { err(`voxloom up: ${error.message}\n`); return { code: UP_EXIT.refused }; }
    err(`voxloom up: ${error instanceof Error ? error.message : String(error)}\n`);
    return { code: UP_EXIT.failed };
  } finally {
    // The executor first (it holds credentials), then the console (removes endpoint.json), then the lock.
    if (watcher !== null) clearInterval(watcher);
    try { await supervisor?.stop(); } catch { /* best effort */ }
    try { await host?.stop(); } catch (error) { err(`voxloom up: console stop reported ${error instanceof Error ? error.message : String(error)}\n`); }
    try { await computers?.close(); } catch { /* best effort */ }
    lock.release();
    // Release the stdin reader so startup errors exit immediately instead of waiting for parent stdin EOF.
    await stdinLifeline?.cancel();
  }
}
