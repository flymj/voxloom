import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(prepare: (args: { root: string; owner: string; owner2: string }) => void, upstream: string) {
  const root = process.env.VOXLOOM_TASK6_CRASH_ROOT ?? realpathSync(mkdtempSync(join(tmpdir(), "personal-account-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const linkDir = join(root, "link"), executorRoot = join(root, "executor"), secretFile = join(root, "executor-secret");
  mkdirSync(linkDir, { mode: 0o750 }); mkdirSync(executorRoot, { mode: 0o700 });
  writeFileSync(secretFile, "controlled-executor-secret-0123456789\n", { mode: 0o600 });
  if (upstream) writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: upstream, apiKey: "fixture-key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const paths = resolvePaths(root, {}); const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const a = await accounts.register({ username: "alice", password: "Account-password-123" });
  const b = await accounts.register({ username: "bobby", password: "Account-password-123" });
  const tenantRoot = join(root, "users", a.user.userId); mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
  const tenant = Registry.open(join(tenantRoot, "registry.sqlite")); cleanups.push(() => tenant.close());
  const agent = tenant.createAgent({ displayName: "Private assistant", modelId: "fixture.model", pzoneAccess: "off" });
  mkdirSync(join(root, "users", b.user.userId), { recursive: true, mode: 0o700 });
  const tenant2 = Registry.open(join(root, "users", b.user.userId, "registry.sqlite")); cleanups.push(() => tenant2.close());
  const agent2 = tenant2.createAgent({ displayName: "Private assistant", modelId: "fixture.model", pzoneAccess: "off" });
  prepare({ root, owner: a.user.userId, owner2: b.user.userId });
  const host = await startAdminConsole({ paths, port: 0, token: "parent-operator-token", accountWorkers: {
    ensure: async () => { throw new Error("Personal routes must never reach account workers"); }, reconcile: async () => {}, close: async () => {},
  }, executor: { linkDir, secretFile, linkGroupGid: process.getgid!(), mode: "local", boundaryVerified: () => true } });
  cleanups.push(() => host.stop());
  if (upstream) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile], { cwd: join(import.meta.dir, ".."), env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "ignore", stderr: "ignore" });
    if (process.env.VOXLOOM_TASK6_CRASH_ROOT) writeFileSync(join(root, "executor-pid"), String(proc.pid));
    cleanups.push(() => { proc.kill("SIGKILL"); });
    await Bun.sleep(1000);
  }
  const call = (session: typeof a | null, path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => fetch(host.origin + "/api/auth/v1/" + path, {
    method, headers: { ...(session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {}), origin: host.origin, "content-type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { root, paths, host, a, b, agent, agent2, call };
}

test.each([
  ["approval", "none"], ["automatic", "none"], ["approval", "alias"],
  ["approval", "before"], ["automatic", "before"], ["approval", "after"], ["automatic", "during"], ["approval", "disable"], ["automatic", "disable_during"], ["approval", "accepted"], ["approval", "crossowner"], ["approval", "rotation"], ["approval", "busy"], ["approval", "busy_before"],
  ...(process.env.VOXLOOM_TASK6_CRASH_ROOT ? [["automatic", "crash"] as const] : []),
] as const)("root handles %s delivery with %s resource change", async (mode, change) => {
  const priorBinary = process.env.VOXLOOM_DWS_BINARY, priorHash = process.env.VOXLOOM_DWS_SHA256, priorSandbox = process.env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX, priorMulti = process.env.VOXLOOM_NATIVE_CLI_MULTI_USER;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requests: Array<{ phase: "agent" | "completion_confirmation" | "final_delivery"; taskAnswer: string | null }> = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { stream?: boolean; tools?: unknown[]; messages?: Array<{ role?: string; content?: unknown }> };
    if (change === "during" || change === "disable_during") { entered.resolve(); await release.promise; }
    let answer = "Controlled answer";
    if ((body.tools?.length ?? 0) > 0) requests.push({ phase: "agent", taskAnswer: null });
    else {
      const system = body.messages?.find(message => message.role === "system")?.content;
      const content = body.messages?.find(message => message.role === "user")?.content;
      let payload: Record<string, unknown> | null = null;
      if (typeof content === "string") {
        try {
          const parsed = JSON.parse(content) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
        } catch { /* Rejected below as an unknown tool-free request. */ }
      }
      if (typeof system === "string" && system.startsWith("You confirm whether an agent's final answer actually delivers the goals it was given.") && typeof payload?.final_answer === "string") {
        requests.push({ phase: "completion_confirmation", taskAnswer: payload.final_answer });
        answer = '{"aligned":true,"gaps":[]}';
      } else if (typeof system === "string" && system.startsWith("Deliver the completed task result to the user.") && typeof payload?.checked_task_answer === "string") {
        requests.push({ phase: "final_delivery", taskAnswer: payload.checked_task_answer });
        answer = payload.checked_task_answer;
      } else throw new Error("Unknown tool-free model request");
    }
    const chunk = (delta: Record<string, unknown>, finish_reason: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason }] });
    if (body.stream === false) return Response.json({ id: "fixture", object: "chat.completion", created: 1, model: "model", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }] });
    return new Response(`data: ${JSON.stringify(chunk({ role: "assistant", content: answer }, null))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => model.stop(true));
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    process.env.VOXLOOM_NATIVE_CLI_MULTI_USER = "1";
    f = await fixture(({ root, owner, owner2 }) => {
      const binary = join(root, "controlled-dws"), fields = { type: { type: "string" }, conversation_id: { type: "string", format: "open_conversation_id" }, message_id: { type: "string", format: "open_message_id" }, sender_open_dingtalk_id: { type: "string", format: "open_dingtalk_id" }, content: { type: "string" } };
      const event = (key: string, rule: string, required: string[]) => JSON.stringify({ event_key: key, rule_type: rule, required_params: required, schema: { type: "object", properties: fields } });
      const search = JSON.stringify({ cli_path: "chat +chat-search", availability: "available", effect: "read", parameters: { query: { type: "string" }, "page-all": { type: "boolean" }, "page-limit": { type: "integer" } } });
      const reply = JSON.stringify({ cli_path: "chat +messages-reply", canonical_path:"chat.shortcut_messages_reply",availability: "available", effect: "write", confirmation: "user_required", parameters: { group: { type: "string" }, "message-id": { type: "string" }, content: { type: "string" }, "idempotency-key": { type: "string" } } });
      const line = (type: string, id: string) => JSON.stringify({ type, conversation_id: "room", message_id: id, sender_open_dingtalk_id: "member", content: change === "alias" && type === "user_im_message_receive_group" && id === "trigger" ? "@kafe hello" : "hello" });
      const script = `#!/bin/sh\ncase "$*" in\n*' version') printf 'Version: v1.0.62\\nCommit: 70323e1\\n' ;;\n*' event schema user_im_message_receive_group --flatten') echo '${event("user_im_message_receive_group", "group", ["group"])}' ;;\n*' event schema user_im_message_receive_at --flatten') echo '${event("user_im_message_receive_at", "at", [])}' ;;\n*' schema --cli-path chat +chat-search --compact') echo '${search}' ;;\n*' schema --cli-path chat +messages-reply --compact') echo '${reply}' ;;\n*' schema --cli-path contact user search --compact') echo '{"cli_path":"contact user search","canonical_path":"contact.search_contact_by_key_word","availability":"available","effect":"read","parameters":{"query":{"type":"string","property":"keyword"}}}' ;;\n*' contact user search --query person --format json') echo '{"result":[{"userId":"person","openDingTalkId":"self"}]}' ;;\n*' event consume --help') echo 'Usage: dws event consume --flatten --group' ;;\n*' event stop --help') echo 'Usage: dws event stop [subscribe_id] --yes' ;;\n*' chat +chat-search --query test --page-all --page-limit 10 -f json') echo '{"chats":[{"openConversationId":"room","name":"Room"}],"count":1,"complete":true,"hasMore":false,"partial":false,"failedCount":0,"failures":[]}' ;;\n*' event consume user_im_message_receive_group --group room --flatten') echo '[event] ready event_key=user_im_message_receive_group bus_pid=1 subscribe_id=group' >&2; echo '${line("user_im_message_receive_group", "context")}'; echo '${line("user_im_message_receive_group", "trigger")}'; echo '${line("user_im_message_receive_group", "trigger")}'; trap 'exit 0' TERM; while :; do sleep 1; done ;;\n*' event consume user_im_message_receive_at --flatten') echo '[event] ready event_key=user_im_message_receive_at bus_pid=1 subscribe_id=mention' >&2; echo '${line("user_im_message_receive_at", "trigger")}'; echo '${line("user_im_message_receive_at", "trigger")}'; trap 'exit 0' TERM; while :; do sleep 1; done ;;\n*' chat +messages-reply '*) echo "$*" >> '${root}/sends'; while [ "$#" -gt 0 ]; do case "$1" in --idempotency-key) key="$2"; shift ;; esac; shift; done; echo "{\\"contractVersion\\":\\"im.message-reply.v1\\",\\"conversationId\\":\\"room\\",\\"referencedMessage\\":{\\"messageId\\":\\"trigger\\",\\"senderOpenDingTalkId\\":\\"member\\"},\\"idempotencyKey\\":\\"$key\\",\\"deliveryStatusKnown\\":true,\\"deliveryStatus\\":\\"accepted\\"}" ;;\n*' event stop group --yes') echo 'cancelled personal subscription group; personal bus still running' ;;\n*' event stop mention --yes') echo 'cancelled personal subscription mention; personal bus still running' ;;\n*) exit 8 ;; esac\n`;
      const otherGroup = JSON.stringify({ type: "user_im_message_receive_at", conversation_id: "other-room", message_id: "other", sender_open_dingtalk_id: "member", content: "private other group" });
      let controlledScript = script.replace(`echo '${line("user_im_message_receive_at", "trigger")}'`, `echo '${otherGroup}'; echo '${line("user_im_message_receive_at", "trigger")}'`);
      if (change === "alias") controlledScript = controlledScript.replaceAll(`echo '${line("user_im_message_receive_at", "trigger")}';`, ":;");
      if (change === "busy" || change === "busy_before") controlledScript = controlledScript.replace("echo '{\"chats\":[", `if [ -f '${root}/hold-search' ]; then touch '${root}/search-started'; while [ -f '${root}/hold-search' ]; do sleep 0.1; done; fi; echo '{"chats":[`);
      if (change === "crash") {
        controlledScript = controlledScript.replaceAll("trap 'exit 0' TERM", `echo $$ >> '${root}/stream-pids'; trap 'exit 0' TERM`);
        controlledScript = controlledScript.replace(`echo "$*" >> '${root}/sends';`, `echo "$*" >> '${root}/sends'; if [ ! -f '${root}/crashed' ]; then touch '${root}/crashed'; kill -9 "$PPID"; exit 0; fi;`);
      }
      writeFileSync(binary, controlledScript, { mode: 0o700 }); chmodSync(binary, 0o700);
      process.env.VOXLOOM_DWS_BINARY = binary; process.env.VOXLOOM_DWS_SHA256 = createHash("sha256").update(controlledScript).digest("hex"); delete process.env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX;
      const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
      try {
        bootstrapBuiltinPlugins(store, process.env);
        for (const account of change === "crossowner" ? [owner, owner2] : [owner]) {
          store.installations().setInstalled(account, "dws", { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
          const claim = store.claimProvider(account, "dws", "auth"), attempt = randomUUID(), candidate = store.beginCandidate(claim, attempt);
          store.activateCandidate(claim, attempt, candidate.generation, { subjectId: "person", organizationId: "org", displayName: "test" }, [{ id: "dws", ready: true, reason: null }]); store.releaseClaim(claim);
          createPersonalCredentialDirs(root).ensureGenerationDir(account, "dws", candidate.generation);
        }
      } finally { store.close(); }
      if (!["none", "alias", "crossowner", "rotation", "disable_during", "crash", "busy"].includes(change)) {
        const skill = join(root, "shared-reader"); mkdirSync(skill);
        writeFileSync(join(skill, "SKILL.md"), "---\nname: shared-reader\ndescription: shared reader\nvoxloom-access: read\n---\nRead shared information.\n");
        SkillLibrary.open(prepareAccountTenant(resolvePaths(root, {}), owner).root).install({ kind: "path", path: skill }, { actor: owner });
      }
    }, `http://127.0.0.1:${model.port}`);
    if (change === "crash") writeFileSync(join(f.root, "crash-session.json"), JSON.stringify({ owner: f.a.user.userId, session: f.a.sessionToken }));
    const base = "personal-digital-twin";
    expect((await f.call(f.a, base + "/config", "PATCH", { agentId: f.agent.agentId, enabled: false, expectedRevision: 0 })).status).toBe(200);
    const search = await f.call(f.a, base + "/group-search", "POST", { query: "test" }); expect(search.status).toBe(200);
    const candidates = await search.json() as { candidates: Array<{ id: string }> };
    const selected = await f.call(f.a, base + "/groups", "POST", { candidateIds: [candidates.candidates[0]!.id] }); expect(selected.status).toBe(200);
    const groups = await selected.json() as Array<{ id: string; revision: number }>;
    const instanceList=await (await f.call(f.a,"personal-digital-twins")).json() as {legacyDefaultId:string};
    const defaultReceiver=await f.call(f.a,`personal-digital-twins/${instanceList.legacyDefaultId}/groups/${groups[0]!.id}`,"PATCH",{expectedRevision:groups[0]!.revision,defaultReceiver:true});
    expect(defaultReceiver.status).toBe(200);groups[0]=await defaultReceiver.json() as typeof groups[number];
    if (!["none", "alias", "crossowner", "rotation", "disable_during", "crash", "busy"].includes(change)) {
      const planned = await f.call(f.a, base + `/groups/${groups[0]!.id}/share-plan`, "POST", { expectedRevision: groups[0]!.revision, skills: ["shared-reader"], plugins: [], mcp: [] });
      expect(planned.status).toBe(200);
      const plan = await planned.json() as { token: string };
      const confirmed = await f.call(f.a, base + `/groups/${groups[0]!.id}/share-confirm`, "POST", { expectedRevision: groups[0]!.revision, token: plan.token });
      expect(confirmed.status).toBe(200);
      groups[0] = await confirmed.json() as typeof groups[number];
    }
    const installedSkill = join(f.root, "users", f.a.user.userId, "skill-library", "skills", "shared-reader", "SKILL.md");
    if (change === "before" || change === "busy_before") writeFileSync(installedSkill, "private altered content");
    const enabledResponse = await f.call(f.a, base + "/groups/" + groups[0]!.id, "PATCH", { expectedRevision: groups[0]!.revision, enabled: true, replyMode: mode, hostExecutionAuthorized: true, ...(change === "alias" ? { triggerAliases: ["kafe"] } : {}) });
    expect(enabledResponse.status).toBe(200);
    const enabledGroup = await enabledResponse.json() as typeof groups[number];
    if (change === "crossowner") {
      expect((await f.call(f.b, base + "/config", "PATCH", { agentId: f.agent2.agentId, enabled: false, expectedRevision: 0 })).status).toBe(200);
      const found = await (await f.call(f.b, base + "/group-search", "POST", { query: "test" })).json() as { candidates: Array<{ id: string }> };
      const chosen = await (await f.call(f.b, base + "/groups", "POST", { candidateIds: [found.candidates[0]!.id] })).json() as typeof groups;
      const siblingList=await (await f.call(f.b,'personal-digital-twins')).json() as {legacyDefaultId:string};
      const siblingDefault=await f.call(f.b,`personal-digital-twins/${siblingList.legacyDefaultId}/groups/${chosen[0]!.id}`,'PATCH',{expectedRevision:chosen[0]!.revision,defaultReceiver:true});expect(siblingDefault.status).toBe(200);chosen[0]=await siblingDefault.json() as typeof groups[number];
      expect((await f.call(f.b, base + `/groups/${chosen[0]!.id}`, "PATCH", { expectedRevision: chosen[0]!.revision, enabled: true, hostExecutionAuthorized: true })).status).toBe(200);
      expect((await f.call(f.b, base + "/config", "PATCH", { agentId: f.agent2.agentId, enabled: true, expectedRevision: 1 })).status).toBe(200);
    }
    expect((await f.call(f.a, base + "/config", "PATCH", { agentId: f.agent.agentId, enabled: true, expectedRevision: 1 })).status).toBe(200);
    // This controlled stream fixture does not implement history. Supply its completed
    // coverage fact; real history completeness/authority are exercised in catchup tests.
    const advanceHistoryCoverage=()=>{
      const coverage=new Database(join(f!.root,"control","personal-tools.sqlite"));
      try{coverage.query("UPDATE twin_instance_catchup SET state='active',reason=NULL,through_ms=?").run(Date.now());}finally{coverage.close();}
    };
    let ready = false, tasks: unknown[] = [];
    const preAdmission = change === "before" || change === "busy_before";
    for (let n = 0; n < 200 && (!ready || (!preAdmission && !tasks.length)); n++) {
      advanceHistoryCoverage();
      const status = await (await f.call(f.a, base + "/status")).json() as { state: string }; ready ||= status.state === "ready";
      tasks = await (await f.call(f.a, "personal-tasks")).json() as unknown[];
      if (!ready || (!preAdmission && !tasks.length)) await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    if (!preAdmission) { expect(tasks).toHaveLength(1); expect(tasks[0]).toMatchObject({ request: { source: { provider: "digital_twin", conversationId: "room", messageId: "trigger" } } }); }
    if (change === "alias") {
      const db = new Database(join(f.root, "control", "personal-tools.sqlite"), { readonly: true });
      try { expect(db.query<{ reason: string }, []>("SELECT json_extract(source_json, '$.digitalTwin.triggerReason') AS reason FROM personal_requests").get()?.reason).toBe("text_alias"); } finally { db.close(); }
    }
    if (change === "during") { await entered.promise; writeFileSync(installedSkill, "private altered content"); release.resolve(); }
    if (change === "disable_during") {
      await entered.promise;
      expect((await f.call(f.a, base + `/groups/${enabledGroup.id}`, "PATCH", { expectedRevision: enabledGroup.revision, enabled: false })).status).toBe(200);
      release.resolve();
      let status = "";
      for (let n = 0; n < 200 && !["completed", "cancelled", "failed"].includes(status); n++) {
        const current = await (await f.call(f.a, "personal-tasks")).json() as Array<{ status: string }>;
        status = current[0]?.status ?? ""; if (!["completed", "cancelled", "failed"].includes(status)) await Bun.sleep(50);
      }
      expect(["completed", "cancelled", "failed"]).toContain(status);
      expect(existsSync(join(f.root, "sends"))).toBe(false);
      expect((await (await f.call(f.a, base + "/drafts")).json() as Array<{ status: string }>).every(item => !["sending", "accepted", "sent"].includes(item.status))).toBe(true);
      return;
    }
    let drafts: Array<{ id: string; revision: number; digest: string; status: string; text: string; kind: string; taskId: string | null }> = [];
    for (let n = 0; n < 400 && !drafts.length; n++) {
      advanceHistoryCoverage();
      drafts = await (await f.call(f.a, base + "/drafts")).json() as typeof drafts;
      if (!drafts.length) await Bun.sleep(50);
    }
    const draftFailure = drafts.length ? "" : JSON.stringify({ requests, tasks: await (await f.call(f.a, "personal-tasks")).json() });
    expect(drafts, draftFailure).toHaveLength(1);
    if (change !== "crossowner") expect(await (await f.call(f.b, base + "/drafts")).json()).toEqual([]);
    let draft = drafts[0]!;
    if (change === "after") {
      expect(draft.text).toBe("Controlled answer");
      writeFileSync(installedSkill, "private altered content");
      const refused = await f.call(f.a, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" });
      expect(refused.status).toBe(200);
      for (let n = 0; n < 200; n++) {
        drafts = await (await f.call(f.a, base + "/drafts")).json() as typeof drafts;
        const notice = drafts.find(item => item.kind === "resource_notice");
        if (notice) { draft = notice; break; }
        await Bun.sleep(50);
      }
    }
    if (preAdmission || change === "after" || change === "during") {
      expect(draft).toMatchObject({ kind: "resource_notice", taskId: null });
      expect(draft.text).toBe(preAdmission ? "本次请求未执行：本群共享授权已发生变化，请共享所有者重新确认授权后重新 @。" : "本次结果未发送：本群共享授权已发生变化，请共享所有者重新确认授权。");
      expect(draft.text).not.toContain("private altered content"); expect(draft.text).not.toContain("Controlled answer");
      if (preAdmission) expect(await (await f.call(f.a, "personal-tasks")).json()).toEqual([]);
    } else {
      expect(draft.text).toBe("Controlled answer");
      if (change === "none") {
        expect(requests.map(request => request.phase)).toEqual(["agent", "completion_confirmation", "final_delivery"]);
        expect(requests.at(-1)?.taskAnswer).toBe("Controlled answer");
        expect(requests.at(-1)?.taskAnswer).toHaveLength(17);
      }
    }
    if (change === "disable") {
      expect((await f.call(f.a, base + `/groups/${enabledGroup.id}`, "PATCH", { expectedRevision: enabledGroup.revision, enabled: false })).status).toBe(200);
      const refusal = await f.call(f.a, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" });
      expect(refusal.status).toBe(200); expect(await refusal.json()).toMatchObject({ status: "cancelled" });
      expect(existsSync(join(f.root, "sends"))).toBe(false);
      return;
    }
    if (change === "busy" || change === "busy_before") {
      writeFileSync(join(f.root, "hold-search"), "hold");
      const searchInFlight = f.call(f.a, base + "/group-search", "POST", { query: "test" });
      try {
        for (let n = 0; n < 200 && !existsSync(join(f.root, "search-started")); n++) await Bun.sleep(25);
        expect(existsSync(join(f.root, "search-started"))).toBe(true);
        const decision = await f.call(f.a, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" });
        expect(decision.status).toBe(200);
        expect(await decision.json()).toMatchObject({ id: draft.id, status: "pending" });
        expect(existsSync(join(f.root, "sends"))).toBe(false);
      } finally { unlinkSync(join(f.root, "hold-search")); await searchInFlight; }
      for (let n = 0; n < 200; n++) {
        const current = await (await f.call(f.a, base + "/drafts")).json() as typeof drafts;
        if (current[0]?.status === "accepted") { expect(current[0]!.id).toBe(draft.id); break; }
        if (n === 199) throw Error("busy draft was not retried");
        await Bun.sleep(50);
      }
      expect(readFileSync(join(f.root, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
      expect(readFileSync(join(f.root, "sends"), "utf8")).toContain(`--idempotency-key ${draft.id}`);
      return;
    }
    if (change === "rotation") {
      await f.host.stop();
      const control = PersonalControlStore.open(f.root, { isUserEnabled: () => true });
      try {
        const claim = control.claimProvider(f.a.user.userId, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
        control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "person", organizationId: "org", displayName: "test" }, [{ id: "dws", ready: true, reason: null }]);
        control.releaseClaim(claim); createPersonalCredentialDirs(f.root).ensureGenerationDir(f.a.user.userId, "dws", candidate.generation);
      } finally { control.close(); }
      const restarted = await startAdminConsole({ paths: f.paths, port: 0, token: "parent-operator-token", accountWorkers: { ensure: async () => { throw Error("unexpected worker"); }, reconcile: async () => {}, close: async () => {} } });
      try {
        const decision = await fetch(restarted.origin + "/api/auth/v1/" + base + `/drafts/${draft.id}/decision`, { method: "POST", headers: { cookie: `voxloom_session=${f.a.sessionToken}`, "x-voxloom-account-id": f.a.user.userId, origin: restarted.origin, "content-type": "application/json" }, body: JSON.stringify({ revision: draft.revision, digest: draft.digest, decision: "approve" }) });
        expect(decision.status === 200 ? (await decision.json() as { status: string }).status : "denied").not.toBe("accepted");
        expect(existsSync(join(f.root, "sends"))).toBe(false);
      } finally { await restarted.stop(); }
      return;
    }
    if (change === "crossowner") {
      let theirs: typeof drafts = [];
      for (let n = 0; n < 400 && !theirs.length; n++) { theirs = await (await f.call(f.b, base + "/drafts")).json() as typeof drafts; if (!theirs.length) await Bun.sleep(50); }
      expect(theirs).toHaveLength(1); expect(theirs[0]!.taskId).not.toBe(draft.taskId);
      expect((await f.call(f.b, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" })).status).not.toBe(200);
      expect(existsSync(join(f.root, "sends"))).toBe(false);
      expect((await f.call(f.b, base + `/drafts/${theirs[0]!.id}/decision`, "POST", { revision: theirs[0]!.revision, digest: theirs[0]!.digest, decision: "approve" })).status).toBe(200);
      expect((await f.call(f.a, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" })).status).toBe(200);
      expect(readFileSync(join(f.root, "sends"), "utf8").trim().split("\n")).toHaveLength(2);
      return;
    }
    if (mode === "approval") {
      expect(draft.status).toBe("awaiting_approval");
      expect(existsSync(join(f.root, "sends"))).toBe(false);
      // The long-lived listener remains active throughout both short operations.
      expect((await f.call(f.a, base + "/group-search", "POST", { query: "test" })).status).toBe(200);
      const decision = await f.call(f.a, base + `/drafts/${draft.id}/decision`, "POST", { revision: draft.revision, digest: draft.digest, decision: "approve" });
      expect(decision.status).toBe(200);
      expect(await decision.json()).toMatchObject({ status: "accepted" });
    } else {
      for (let n = 0; n < 200 && draft.status !== "accepted"; n++) {
        await Bun.sleep(50);
        Object.assign(draft, (await (await f.call(f.a, base + "/drafts")).json() as typeof drafts)[0]);
      }
      expect(draft.status).toBe("accepted");
    }
    expect(readFileSync(join(f.root, "sends"), "utf8")).toContain("--group room --message-id trigger");
    if (change === "accepted") writeFileSync(installedSkill, "private altered content");
    await f.host.stop();
    const restarted = await startAdminConsole({ paths: f.paths, port: 0, token: "parent-operator-token", accountWorkers: { ensure: async () => { throw Error("unexpected worker"); }, reconcile: async () => {}, close: async () => {} } });
    try {
      await Bun.sleep(1500); // The fixture replays the same events after restart.
      expect(readFileSync(join(f.root, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
      const stored = await fetch(restarted.origin + "/api/auth/v1/" + base + "/drafts", { headers: { cookie: `voxloom_session=${f.a.sessionToken}`, "x-voxloom-account-id": f.a.user.userId, origin: restarted.origin } });
      expect((await stored.json() as typeof drafts).find(item => item.id === draft.id)?.status).toBe("accepted");
      if (change === "accepted") expect((await (await fetch(restarted.origin + "/api/auth/v1/" + base + "/drafts", { headers: { cookie: `voxloom_session=${f.a.sessionToken}`, "x-voxloom-account-id": f.a.user.userId, origin: restarted.origin } })).json() as typeof drafts).filter(item => item.kind === "resource_notice")).toHaveLength(0);
    } finally { await restarted.stop(); }
    const evidence = new Database(join(f.root, "control", "personal-tools.sqlite"), { readonly: true });
    try {
      expect(evidence.query("SELECT count(*) AS n FROM personal_twin_stream_owners").get()).toEqual({ n: 0 });
      const contextRows=evidence.query<{conversation_id:string;message_id:string},[string]>("SELECT c.conversation_id, c.message_id FROM twin_instance_context c JOIN twin_legacy_defaults d ON d.twin_id=c.twin_id WHERE d.owner=? ORDER BY c.message_id").all(f.a.user.userId);
      expect(contextRows.filter(row=>!row.message_id.startsWith("assistant:"))).toEqual([{ conversation_id: "room", message_id: "context" }, { conversation_id: "room", message_id: "trigger" }]);
      const answerRows=contextRows.filter(row=>row.message_id.startsWith("assistant:"));
      expect(answerRows.length).toBeLessThanOrEqual(1);
      if(change==="none") expect(answerRows).toHaveLength(1);
      expect(evidence.query("SELECT count(*) AS n FROM twin_events WHERE conversation_id='other-room'").get()).toEqual({ n: 0 });
    }
    finally { evidence.close(); }
  } finally {
    release.resolve();
    await f?.host.stop();
    if (priorBinary === undefined) delete process.env.VOXLOOM_DWS_BINARY; else process.env.VOXLOOM_DWS_BINARY = priorBinary;
    if (priorHash === undefined) delete process.env.VOXLOOM_DWS_SHA256; else process.env.VOXLOOM_DWS_SHA256 = priorHash;
    if (priorSandbox === undefined) delete process.env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX; else process.env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX = priorSandbox;
    if (priorMulti === undefined) delete process.env.VOXLOOM_NATIVE_CLI_MULTI_USER; else process.env.VOXLOOM_NATIVE_CLI_MULTI_USER = priorMulti;
  }
}, 30_000);

test.skipIf(Boolean(process.env.VOXLOOM_TASK6_CRASH_ROOT))("provider acceptance before root crash becomes unknown while listener cleanup remains held", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-crash-")));
  const priorBinary = process.env.VOXLOOM_DWS_BINARY, priorHash = process.env.VOXLOOM_DWS_SHA256;
  const child = Bun.spawn([process.execPath, "test", "tests/personal-digital-twin-e2e.test.ts", "-t", "automatic delivery with crash"], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env, VOXLOOM_TASK6_CRASH_ROOT: root }, stdout: "ignore", stderr: "ignore",
  });
  let childrenStopped = false;
  const stopFixtureChildren = () => {
    if (childrenStopped) return; childrenStopped = true;
    for (const file of ["stream-pids", "executor-pid"]) if (existsSync(join(root, file))) {
      for (const raw of readFileSync(join(root, file), "utf8").trim().split(/\s+/)) {
        const pid = Number(raw); if (Number.isSafeInteger(pid) && pid > 1) try { process.kill(pid, "SIGTERM"); } catch { /* Already exited. */ }
      }
    }
  };
  try {
    const exit = await Promise.race([child.exited, Bun.sleep(25_000).then(() => { throw Error("crash fixture timed out"); })]);
    expect(exit).not.toBe(0);
    expect(child.signalCode).toBe("SIGKILL");
    expect(existsSync(join(root, "crashed"))).toBe(true);
    expect(readFileSync(join(root, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
    stopFixtureChildren();
    const session = JSON.parse(readFileSync(join(root, "crash-session.json"), "utf8")) as { owner: string; session: string };
    const binary = join(root, "controlled-dws"); process.env.VOXLOOM_DWS_BINARY = binary;
    process.env.VOXLOOM_DWS_SHA256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
    const host = await startAdminConsole({ paths: resolvePaths(root, {}), port: 0, token: "parent-operator-token", accountWorkers: { ensure: async () => { throw Error("unexpected worker"); }, reconcile: async () => {}, close: async () => {} } });
    try {
      const response = await fetch(host.origin + "/api/auth/v1/personal-digital-twin/drafts", { headers: { cookie: `voxloom_session=${session.session}`, "x-voxloom-account-id": session.owner, origin: host.origin } });
      expect(await response.json()).toMatchObject([{ status: "unknown" }]);
      const status = await fetch(host.origin + "/api/auth/v1/personal-digital-twin/status", { headers: { cookie: `voxloom_session=${session.session}`, "x-voxloom-account-id": session.owner, origin: host.origin } });
      expect(await status.json()).toMatchObject({ state: "degraded", reason: "cleanup_pending" });
      await Bun.sleep(1500);
      expect(readFileSync(join(root, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
    } finally { await host.stop(); }
  } finally {
    child.kill("SIGKILL");
    stopFixtureChildren();
    if (priorBinary === undefined) delete process.env.VOXLOOM_DWS_BINARY; else process.env.VOXLOOM_DWS_BINARY = priorBinary;
    if (priorHash === undefined) delete process.env.VOXLOOM_DWS_SHA256; else process.env.VOXLOOM_DWS_SHA256 = priorHash;
    removeAccountTestRoot(root);
  }
}, 40_000);
