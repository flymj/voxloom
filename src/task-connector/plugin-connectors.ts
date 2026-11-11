import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { PersonalControlStore } from "../accounts/personal-tools/control-store.ts";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import type { PersonalCredentialDirs } from "../accounts/personal-tools/credential-dirs.ts";
import type { PersonalProviderClaim } from "../accounts/personal-tools/model.ts";
import type { PersonalProcessHost } from "../accounts/personal-tools/process-host.ts";
import { PluginCommandHost } from "../plugins/command-host.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import type { ConnectorCliResult, TaskConnector, TaskConnectorFactory, TaskConnectorHost } from "../plugins/task-connector-contract.ts";
import type { TaskConnectorInstanceConfig } from "./config.ts";
import type { ConnectorResolver } from "./ports.ts";
import { createReferenceConnector } from "./reference/file-connector.ts";

export interface PluginConnectorResolverOptions {
  store: PersonalControlStore;
  /** Process/credential runtime of a plugin, as native-cli-host gets it; undefined when the plugin has none. */
  runtime(pluginId: string): { dirs: PersonalCredentialDirs; host: PersonalProcessHost; policy(): "unsandboxed" | "seatbelt" } | undefined;
  now?: () => number;
}

const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 5 * 60_000;
const CLAIM_ATTEMPTS = 6;
const CLAIM_RETRY_MS = 250;

function refused(reason: string, status: ConnectorCliResult["status"] = "failed"): ConnectorCliResult {
  return { status, returncode: null, stdout: "", stderr: "", truncated: false, reason };
}

const CREDENTIAL_ASSIGNMENT = /(["']?(?:token|(?:access|refresh|id|auth|oauth|session)[_-]?token|(?:app|client)[_-]?secret|secret|password|passwd|credential|api[_-]?key)["']?\s*[:=]\s*)("(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s"'\\,;]+)/gi;
function redact(text: string, secrets: readonly string[]): string {
  let safe = text.replace(CREDENTIAL_ASSIGNMENT, (_match, label: string, value: string) => {
    const quote = value.startsWith("\"") ? "\"" : value.startsWith("'") ? "'" : "";
    return `${label}${quote}[redacted]${quote}`;
  }).replace(/(authorization["']?\s*[:=]\s*["']?)bearer\s+[^\s"'\\,;]+/gi, "$1Bearer [redacted]");
  for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, "[redacted]");
  return safe;
}
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); resolve(); };
  signal.addEventListener("abort", onAbort, { once: true });
});

/**
 * Resolves a connector instance to its implementation. A plugin connector's `exec` is a HOST-initiated launch
 * of the package CLI under the router's own connected account: a "health" claim (the same path account checks
 * and the DingTalk import use), no model involved. stdin is not available on that path; adapters pass bodies in argv.
 */
export function createPluginConnectorResolver(options: PluginConnectorResolverOptions): ConnectorResolver {
  const { store } = options;
  const now = options.now ?? Date.now;
  const hosts = new Map<string, PluginCommandHost>();

  async function launchCli(pluginId: string, userId: string, argv: readonly string[], opts: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } | undefined): Promise<ConnectorCliResult> {
    if (opts?.stdin !== undefined) return refused("stdin_unsupported");
    const signal = opts?.signal ?? new AbortController().signal;
    if (signal.aborted) return refused("cancelled", "cancelled");
    const runtime = options.runtime(pluginId);
    if (!runtime) return refused("plugin_launch_refused");
    const account = store.accounts(userId).find(item => item.provider === pluginId);
    if (!account || account.state !== "connected" || !account.identity) return refused("plugin_account_unavailable");
    const generation = account.generation;

    let claim: PersonalProviderClaim | null = null;
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS && claim === null; attempt++) {
      try { claim = store.claimProvider(userId, pluginId, "health"); }
      catch (error) {
        if (!(error instanceof PersonalControlError) || error.code !== "CONFLICT") return refused("plugin_account_unavailable");
        if (attempt + 1 < CLAIM_ATTEMPTS) await sleep(CLAIM_RETRY_MS * (attempt + 1), signal);
        if (signal.aborted) return refused("cancelled", "cancelled");
      }
    }
    if (claim === null) return refused("busy");
    const held = claim;

    let armed = false;
    try {
      const capture = store.claimPluginResources(held);
      if (!capture) throw new Error("plugin_launch_refused");
      const pkg = await new PluginRegistry(store.plugins()).resolve(capture.selection.ref);
      const executable = pkg.definition.taskConnector?.executable;
      const alias = (pkg.definition.commands.find(command => command.executable === executable) ?? pkg.definition.commands[0])?.alias;
      if (!alias) throw new Error("plugin_command_unavailable");
      let host = hosts.get(pluginId);
      if (!host) {
        host = new PluginCommandHost(store, { dirs: runtime.dirs, processHost: runtime.host, policy: () => runtime.policy() });
        hosts.set(pluginId, host);
      }
      const timeoutMs = Math.min(Math.max(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
      const launch = await host.prepare({
        userId, pluginId, generation, claim: held, selection: capture.selection, config: { ...capture.config },
        identity: account.identity, purpose: "health", alias, argv: [...argv], signal, deadline: now() + timeoutMs,
      });
      const outcome = await host.runPrepared(launch, () => { const intent = store.armHealth(held, generation); armed = true; return intent; }, undefined, OUTPUT_LIMIT_BYTES);
      if (outcome.cleanup !== "confirmed") return refused("cleanup_pending"); // claim and armed intent stay; recovery owns them
      armed = false;
      try { store.releaseClaim(held); } catch { /* confirmed closed; a stuck release is an operator concern */ }
      const masks = [...launch.credentialMasks, ...launch.refreshCredentialMasks()];
      const clean = outcome.processStatus === "completed" && outcome.returncode === 0;
      const status: ConnectorCliResult["status"] = outcome.processStatus === "timeout" ? "timeout"
        : outcome.processStatus === "cancelled" || outcome.authority !== "valid" || (signal.aborted && !clean) ? "cancelled"
        : clean ? "completed" : "failed";
      return {
        status, returncode: outcome.returncode, stdout: redact(outcome.stdout, masks), stderr: redact(outcome.stderr, masks),
        truncated: outcome.truncated, reason: outcome.publicError === "START_UNCONFIRMED" ? "start_unconfirmed" : status === "timeout" ? "timeout" : null,
      };
    } catch (error) {
      // Never release a claim whose process closure is unconfirmed.
      let intents = 1;
      try { intents = store.inspectProviderClaim(userId, pluginId)?.intents.length ?? 1; } catch { /* treat as pending */ }
      if (armed && intents > 0) return refused("cleanup_pending");
      try { store.releaseClaim(held); } catch { /* stays held; never forced */ }
      const code = error instanceof Error && /^[a-z][a-z0-9_]{0,95}$/.test(error.message) ? error.message : "exec_failed";
      return refused(code);
    }
  }

  return {
    async resolve(instance: TaskConnectorInstanceConfig): Promise<TaskConnector | null> {
      const pluginId = instance.connector;
      const settings = Object.freeze({ ...instance.settings });
      if (pluginId === "reference") {
        const host: TaskConnectorHost = {
          settings, now,
          exec: async () => refused("exec_unavailable"),
        };
        return createReferenceConnector(host);
      }
      try {
        const active = store.plugins().active(pluginId);
        if (!active?.enabled || !active.version || !active.digest) return null;
        const pkg = await new PluginRegistry(store.plugins()).resolve({ pluginId, version: active.version, digest: active.digest });
        const declaration = pkg.definition.taskConnector;
        if (!declaration || !options.runtime(pluginId)) return null;
        const account = store.accounts(instance.router.userId).find(item => item.provider === pluginId);
        if (!account || account.state !== "connected") return null;
        const module = await import(pathToFileURL(join(pkg.root, declaration.adapter)).href);
        if (typeof module.createTaskConnector !== "function") return null;
        const host: TaskConnectorHost = {
          settings, now,
          exec: (argv, opts) => launchCli(pluginId, instance.router.userId, argv, opts),
        };
        return (module.createTaskConnector as TaskConnectorFactory)(host);
      } catch { return null; }
    },
  };
}
