import { PluginRegistry } from "../../src/plugins/registry.ts";
import { createPersonalCredentialDirs } from "../../src/accounts/personal-tools/credential-dirs.ts";
// R6-3 test world: a group that shares an account's plugins, two accounts (the sharer SOURCE and a group MEMBER) in ONE real
// PersonalToolsService + PersonalControlStore + Registry installation, and a recording provider driver. The personal service is a
// single root process in this tree (account workers host connections, not personal tasks), so "the source's worker" is the source
// account's scope in that service: the delegated call is root-mediated, authorized by the installation's CURRENT shareSource, and executed
// by the ordinary parent port + action driver under the source account's connection. Only the provider CLI (the driver) is replaced.
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { PersonalActionDriver, PersonalExecutionEvent } from "../../src/accounts/personal-tools/action-driver.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../../src/accounts/personal-tools/control-store.ts";
import type { PersonalProvider } from "../../src/accounts/personal-tools/model.ts";
import { createPersonalSharedPlugins } from "../../src/accounts/personal-tools/shared-plugin-layer.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { writeProvisionsRoot } from "../../src/config/provisions.ts";
import type { ConversationInstallation, ShareLevel } from "../../src/domain.ts";
import { Registry } from "../../src/storage/registry.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./plugin-builtins.ts";

export const SOURCE = "11111111-1111-4111-8111-111111111111";
export const MEMBER = "22222222-2222-4222-8222-222222222222";
export const OTHER = "33333333-3333-4333-8333-333333333333";
export const ALL_ACTIONS = ["a1.ci.run.get", "a1.workitem.get", "acode.project.get", "dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"] as never;
export const READ_ACTION = { actionId: "dws.doc.search", arguments: { query: "release notes" } } as const;
export const WRITE_ACTION = { actionId: "dws.todo.self.create", arguments: { title: "Follow up" } } as const;
const identity = (name: string) => ({ subjectId: `${name}-subject`, organizationId: "org", displayName: name });

function connect(store: PersonalControlStore, provider: PersonalProvider, user: string): void {
  installBuiltinFixture(store, user, provider);
  const now = Date.now();
  const claim = store.claimProvider(user, provider, "auth", now);
  const attempt = randomUUID();
  const candidate = store.beginCandidate(claim, attempt, now);
  store.activateCandidate(claim, attempt, candidate.generation, identity(user.slice(0, 4)),
    (provider === "a1" ? ["a1", "acode"] as const : [provider] as const).map((id) => ({ id, ready: true, reason: null })), now);
  store.releaseClaim(claim);
}

export interface DriverCall { userId: string; requestId: string; actionId: string; args: unknown }

export interface SharedPluginWorldOptions {
  /** Level the sharer confirmed for the shared plugin (default read). */
  level?: ShareLevel;
  nativeCommands?: boolean;
  productionDriver?: boolean;
  /** Plugins shared by the group (default `["dws"]`). */
  plugins?: string[];
  memberConnected?: boolean;
  /** The member installed the plugin but did not connect it. */
  memberInstalled?: boolean;
  sourceConnected?: boolean;
  /** Installation shares nothing at all. */
  unshared?: boolean;
}

export async function sharedPluginWorld(cleanups: Array<() => void | Promise<void>>, options: SharedPluginWorldOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shared-plugin-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "Group", seenAt: 1 });
  let installation: ConversationInstallation = registry.bindGroup("c1", "g1", agent.agentId, null);
  const plugins = options.plugins ?? ["dws"];
  const share = (level: ShareLevel = options.level ?? "read", ids: readonly string[] = plugins, accountId: string = SOURCE): ConversationInstallation => {
    installation = registry.setInstallationShareSource(installation.installationId,
      { accountId, plugins: ids.map((pluginId) => ({ pluginId, confirmedLevel: "read" as ShareLevel, requestedLevel: level })), mcp: [], confirmations: [] },
      registry.getInstallation(installation.installationId)!.revision, { actor: { kind: "account", id: accountId } });
    return installation;
  };
  if (options.unshared !== true) share();

  // Accounts and plugins are written before the service opens the same control store.
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  for (const provider of ["a1", "dws"] as const) {
    if (options.sourceConnected !== false) connect(store, provider, SOURCE);
    else installBuiltinFixture(store, SOURCE, provider);
    if (options.memberConnected === true) connect(store, provider, MEMBER);
    else if (options.memberInstalled === true) installBuiltinFixture(store, MEMBER, provider);
  }
  if (options.nativeCommands) {
    const binary=join(root,"shared-command-probe");
    const text='#!/bin/sh\nif [ "$1" = hold ]; then printf started > "$A1_CONFIG_DIR/started"; while [ ! -f "$A1_CONFIG_DIR/release" ]; do /bin/sleep 0.01; done; fi\nprintf "IDENTITY=%s\\n" "$A1_CONFIG_DIR"\nprintf "ARGV="\nprintf "<%s>" "$@"\nprintf "\\n"\ncase "$*" in *stdin-echo*) /bin/cat ;; esac\n';
    writeFileSync(binary,text,{mode:0o700});
    const registry=new PluginRegistry(store.plugins());
    const active=store.plugins().active("a1")!;
    const ref={pluginId:"a1",version:active.version!,digest:active.digest!};
    registry.bind(ref,{cli:{source:"external",path:binary,sha256:createHash("sha256").update(text).digest("hex"),executable:true,platform:process.platform,arch:process.arch}},store.plugins().selectedDependencyBinding(ref).revision);
    const dirs=createPersonalCredentialDirs(root);
    for(const user of [SOURCE,MEMBER]) {
      const account=store.accounts(user).find(a=>a.provider==="a1");
      if(account?.state==="connected")dirs.ensureGenerationDir(user,"a1",account.generation);
    }
  }
  store.close();

  const enabled = new Set([SOURCE, MEMBER, OTHER]);
  const driverCalls: DriverCall[] = [];
  const driver: PersonalActionDriver = {
    async *execute(input) {
      driverCalls.push({ userId: input.userId, requestId: input.requestId, actionId: input.action.actionId, args: input.action.arguments });
      yield { kind: "progress", payload: { note: "working" } } as PersonalExecutionEvent;
      yield { kind: "completed", payload: { result: { servedFor: input.userId, action: input.action.actionId } } } as PersonalExecutionEvent;
    },
  };
  /** `live: false` makes the executor unavailable, so an admitted task stays unstarted until an admission replay finds it live. */
  const executor = { live: true };
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const link: PersonalExecutorLink = {
    isLive: () => executor.live,
    dispatchRun: async (args) => { dispatches.push(args); return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: () => new Promise(() => {}),
    releaseRun: () => {},
  };
  const sharedPlugins = () => createPersonalSharedPlugins({
    installation: (_host, id) => registry.getInstallation(id),
    accountEnabled: (id) => enabled.has(id),
    accountLabel: (id) => id === SOURCE ? "Xavier" : null,
    record: (row) => { registry.recordPluginAudit(row); },
  });
  const build = (): { service: PersonalToolsService; callbacks: NonNullable<ReturnType<PersonalToolsService["executorCallbacks"]>> } => {
    const service = new PersonalToolsService({
      platformRoot: root, isUserEnabled: (id) => enabled.has(id),
      ...(options.nativeCommands ? {nativeCliMultiUser:true} : {}),
      ownerDisplayName: (id) => id === SOURCE ? "Xavier" : null,
      resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
      sharedPlugins: sharedPlugins(),
      execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true, ...(options.nativeCommands ? {mode:"local" as const} : {}) }, ...(options.productionDriver ? {} : {driver}) },
    });
    const callbacks = service.executorCallbacks()!;
    service.setChannelPublisher({ protectKnowledge: () => {} } as never);
    return { service, callbacks };
  };
  const state = build();
  cleanups.push(() => state.service.close());

  const sender = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff-ada-1001", displayName: "Ada" };
  let seq = 0;
  /** Stops the service and starts a fresh one on the same data (a process restart): nothing in memory survives. */
  const restart = async (): Promise<void> => {
    await state.service.close();
    dispatches.length = 0;
    Object.assign(state, build());
    cleanups.push(() => state.service.close());
  };
  /** A group member's own task in the installation's group (principal = the member). */
  const admit = async (userId: string = MEMBER, over: { installationId?: string; withInstallation?: boolean; key?: string } = {}) => {
    const key = over.key ?? `m-${++seq}-${randomUUID()}`;
    const view = await state.service.admitChannelTask(userId, {
      source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: key },
      agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision },
      input: "look it up", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: key,
      requester: { kind: "channel_member", sender, accountId: userId },
      ...(over.withInstallation === false ? {} : { installation: { installationId: over.installationId ?? installation.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } }),
    });
    return view.request.requestId;
  };
  const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
  /** Waits for the task's dispatch and binds the run, as the executor would; returns the opaque binding. */
  const bind = async (n = 1) => {
    await until(() => dispatches.length >= n);
    const run = dispatches[n - 1]!;
    const admissionRef = await run.personal!.bind({ runtimeRunId: `rt-${n}`, executionRunId: `task-${n}` });
    return { binding: { admissionRef } as never, ids: { runtimeRunId: `rt-${n}`, executionRunId: `task-${n}` }, run };
  };
  const port = (): PersonalExecutionPort => state.callbacks.parentPort;
  /** One plugin action call as the Runtime makes it: pre, post, post, then execute; stops at the first non-allow. */
  const act = async (run: Awaited<ReturnType<typeof bind>>, callId: string, action: { actionId: string; arguments: Record<string, unknown> }, signal: AbortSignal = new AbortController().signal) => {
    const ctx = { ...run.ids, callId, deadlineAt: null, signal };
    const pre = await port().authorize(run.binding, ctx, action as never, "pre");
    if (pre.status !== "allow") return { pre, events: [] as PersonalExecutionEvent[] };
    for (const phase of ["post", "post"] as const) {
      const check = await port().authorize(run.binding, ctx, action as never, phase);
      if (check.status !== "allow") return { pre: check, events: [] as PersonalExecutionEvent[] };
    }
    const events: PersonalExecutionEvent[] = [];
    for await (const event of port().execute(run.binding, { ...ctx, attemptId: "attempt-1", leaseGeneration: 1, cancellationRevision: 0 } as never, action as never)) events.push(event);
    return { pre, events };
  };
  const terminal = (events: PersonalExecutionEvent[]) => events.filter((event) => (event as { kind: string }).kind !== "progress").at(-1) as { kind: string; payload: Record<string, any> } | undefined;
  const steps = async (requestId: string, userId: string = MEMBER) => (await state.service.trace(userId, requestId, { after: 0, limit: 200 })).steps;
  const audit = () => registry.listPluginAudit({});
  return { root, paths, registry, agent, get service() { return state.service; }, get callbacks() { return state.callbacks; }, restart, executor, enabled, driverCalls, dispatches, installation: () => registry.getInstallation(installation.installationId)!, share, admit, bind, act, terminal, steps, audit, until };
}
export type SharedPluginWorld = Awaited<ReturnType<typeof sharedPluginWorld>>;
