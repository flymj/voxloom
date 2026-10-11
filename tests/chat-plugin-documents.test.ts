import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function resources(root: string) {
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile), workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  return { paths, registry, credentials, workspaces, acceptInbound: async (event: Parameters<Registry["acceptEvent"]>[0]) => {
    const result = registry.acceptEvent(event); return { inboxId: result.inboxId, duplicate: !result.inserted };
  } };
}
function address(adapter: WorkbenchAdapter) {
  const url = new URL(adapter.openUrl()!); return { origin: url.origin, token: new URLSearchParams(url.hash.slice(1)).get("token")! };
}

// The model transport is the only fake: losing parent capture, worker preparation or
// dispatcher propagation removes the literal manual from the second model request.
test("real registered Chat supplies each initiator's installed static help through authenticated worker and Runtime", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chat-plugin-e2e-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const platform = resources(root), accounts = platform.registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = await accounts.register({ username: "alice", password: "long-password-alice", invitationCode: invitation.code });
  const bob = await accounts.register({ username: "bob", password: "long-password-bob", invitationCode: invitation.code });
  const control = PersonalControlStore.open(root, { isUserEnabled: id => accounts.getUser(id)?.enabled === true });
  cleanups.push(() => control.close());
  const plugins = new PluginRegistry(control.plugins());
  const source = writePluginPackage(root, { id: "manual", files: { "skills/guide/one.md": "a".repeat(300*1024), "skills/guide/two.md": "b".repeat(300*1024), "skills/guide/three.md": "c".repeat(300*1024), "skills/guide/SKILL.md": "---\nname: guide\ndescription: Plugin guide\n---\nSTATIC_MANUAL_ALICE\n" } });
  const manifest = JSON.parse(readFileSync(join(source,"plugin.json"),"utf8"));
  const executable = "#!/bin/sh\nexit 79\n";
  writeFileSync(join(source,"cli"),executable);chmodSync(join(source,"cli"),0o755);
  writeFileSync(join(source,"command.ts"),"throw new Error('CHAT_COMMAND_IMPORTED');");
  manifest.commands = [{alias:"manual-cli",adapter:"command.ts",executable:"cli",platforms:[process.platform]}];
  manifest.dependencies = [{id:"cli",source:"package",path:"cli",sha256:createHash("sha256").update(executable).digest("hex"),executable:true}];
  manifest.skills[0].resources = ["skills/guide/one.md","skills/guide/two.md","skills/guide/three.md"];
  writeFileSync(join(source,"plugin.json"),JSON.stringify(manifest));
  const pkg = await plugins.installDirectory(source); await plugins.activate(pkg.ref, 0);
  control.installations().setInstalled(alice.user.userId, "manual", { installed: true, expectedRevision: 0, idempotencyKey: "install" });
  const worker = resources(prepareAccountTenant(platform.paths, alice.user.userId).root);
  const agent = worker.registry.createAgent({ displayName: "Helper", modelId: "fixture:chat", pzoneAccess: "public" });
  const prompts: string[] = [];
  let blockCompletion = false;
  const completionEntered = Promise.withResolvers<void>(), finishCompletion = Promise.withResolvers<void>(), completionAborted = Promise.withResolvers<void>();
  cleanups.push(() => finishCompletion.resolve());
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string }[]; tools?: unknown[] };
    expect(body.tools ?? []).toEqual([]);
    const prompt = body.messages[0]!.content; prompts.push(prompt);
    if (blockCompletion && prompt.includes("STATIC_MANUAL_ALICE")) {
      request.signal.addEventListener("abort", () => completionAborted.resolve(), {once:true});
      completionEntered.resolve();
      await Promise.race([completionAborted.promise,finishCompletion.promise]);
      return new Response(null,{status:499});
    }
    const answer = prompt.includes("STATIC_MANUAL_ALICE") ? "installed manual read" : prompt.includes("manual:guide")
      ? '{"voxloom_builtin_read":[{"skill":"manual:guide"}]}' : "core only";
    return new Response(`data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => provider.stop(true));
  const runtime = await RuntimeHost.start({ paths: worker.paths, sessionStore: worker.registry });
  cleanups.push(() => runtime.close());
  await runtime.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
  await runtime.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
  const chat = new ChatAdapter({ ...worker, cancelRuntime: (runtimeRunId, operationId) => runtime.cancelCodingTask({ runtimeRunId, operationId }) });
  const chatConnection = ensureChatConnection(worker.registry, worker.credentials); await chat.connect(chatConnection);
  cleanups.push(() => chat.disconnect(chatConnection.connectionId));
  const leaf = new WorkbenchAdapter({ ...worker, accountWorker: true, chat, listen: { port: 0 } });
  await leaf.connect(ensureWorkbenchConnection(worker.registry, worker.credentials)); cleanups.push(() => leaf.stopListening());
  const destination = address(leaf);
  const workers = { ensure: async () => destination, reconcile: async () => {}, close: async () => {} };
  const front = new WorkbenchAdapter({ ...platform, accountWorkers: workers, chatWorkers: workers, listen: { port: 0 } });
  await front.connect(ensureWorkbenchConnection(platform.registry, platform.credentials)); cleanups.push(() => front.stopListening());
  const dispatcher = new Dispatcher({ registry: worker.registry, workspaces: worker.workspaces, channels: chat, runtime,
    workerId: "chat-plugin", leaseMs: 30_000, maxAttempts: 2, admitInbox: id => chat.admitInbox(id), onRuntimeStarted: (id, started) => chat.onRuntimeStarted(id, started) });
  cleanups.push(() => dispatcher.stop());
  const origin = address(front).origin;
  const api = (session: string, path: string, body?: unknown) => fetch(`${origin}/api/chat/v1${path}`, { method: body === undefined ? "GET" : "POST",
    headers: { ...(session.startsWith("vlg_") ? { authorization: `Bearer ${session}` } : { cookie: `voxloom_session=${session}` }), origin, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const { guestToken } = await (await fetch(`${origin}/api/chat/v1/session`)).json() as { guestToken: string };
  for (const [person, expected] of [[alice, "installed manual read"], [bob, "core only"], [{ sessionToken: guestToken }, "core only"]] as const) {
    const response = await api(person.sessionToken, "/rooms/direct", { agentRef: { ownerAccountId: alice.user.userId, agentId: agent.agentId } });
    expect(response.status).toBe(200);
    const { room } = await response.json() as { room: { id: string } };
    expect((await api(person.sessionToken, `/rooms/${room.id}/messages`, { body: "Read the manual" })).status).toBe(201);
    let answer = "";
    for (let i = 0; i < 60; i++) {
      await dispatcher.tick();
      const history = await (await api(person.sessionToken, `/rooms/${room.id}/messages`)).json() as { messages: { actorId: string; body: string; state: string }[] };
      answer = history.messages.find(m => m.actorId.startsWith("agent:") && m.state === "published")?.body ?? "";
      if (answer) break; await Bun.sleep(25);
    }
    expect(answer).toBe(expected);
  }
  expect(prompts.some(p => p.includes("STATIC_MANUAL_ALICE"))).toBe(true);
  expect(prompts.at(-1)).not.toContain("manual:guide");
  expect(control.accounts(alice.user.userId).some(a => a.state === "connected")).toBe(false);
  const admitted = worker.registry.chatDatabase().query("SELECT envelope_json FROM worker_chat_plugin_documents").all() as {envelope_json:string}[];
  expect(admitted.some(row => Buffer.byteLength(row.envelope_json) > 1024*1024)).toBe(true);
  expect(admitted.every(row => !row.envelope_json.includes("CHAT_COMMAND_IMPORTED") && !row.envelope_json.includes("manual-cli"))).toBe(true);
  expect(control.plugins().retainedResources().filter(r => r.id.startsWith("chat:"))).toEqual([]);

  // Cancellation is driven by the real parent API while Runtime awaits its
  // second model completion after reading the transferred manual.
  blockCompletion = true;
  const {room} = await (await api(alice.sessionToken,"/rooms/direct",{agentRef:{ownerAccountId:alice.user.userId,agentId:agent.agentId}})).json() as {room:{id:string}};
  const sent = await (await api(alice.sessionToken,`/rooms/${room.id}/messages`,{body:"Read then cancel"})).json() as {message:{id:string}};
  let cancelledRun: {run_id:string;inbox_id:string}|null = null;
  for(let i=0;i<60 && cancelledRun===null;i++) {
    cancelledRun = worker.registry.chatDatabase().query<{run_id:string;inbox_id:string},[string]>("SELECT run_id,inbox_id FROM worker_chat_runs WHERE json_extract(request_json,'$.messageId')=?").get(sent.message.id);
    if(!cancelledRun) await Bun.sleep(25);
  }
  expect(cancelledRun).not.toBeNull();
  const processing = dispatcher.tick();
  await completionEntered.promise;
  expect(control.plugins().retainedResources().some(r=>r.id===`chat:${cancelledRun!.run_id}`)).toBe(true);
  expect((await api(alice.sessionToken,`/rooms/${room.id}/messages/${sent.message.id}/cancel`,{})).status).toBe(200);
  const completionCount=prompts.length;
  let cancellationTimer: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([completionAborted.promise,new Promise<never>((_,reject)=>{
      cancellationTimer=setTimeout(()=>reject(new Error("Chat did not abort its provider request")),1500);
    })]);
    await processing; // Actual host consumer closure precedes parent reference release.
  } finally {
    clearTimeout(cancellationTimer!);
    finishCompletion.resolve(); // Fixture teardown only; never causes successful cancellation.
    await processing;
  }
  for(let i=0;i<60 && control.plugins().retainedResources().some(r=>r.id===`chat:${cancelledRun!.run_id}`);i++) await Bun.sleep(25);
  expect(control.plugins().retainedResources().some(r=>r.id===`chat:${cancelledRun!.run_id}`)).toBe(false);
  expect(prompts).toHaveLength(completionCount);
  const history = await (await api(alice.sessionToken,`/rooms/${room.id}/messages`)).json() as {messages:{actorId:string;body:string}[]};
  expect(history.messages.filter(m=>m.actorId.startsWith("agent:") && m.body==="installed manual read")).toHaveLength(1);
}, 20_000);
