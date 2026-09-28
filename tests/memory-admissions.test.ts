import { expect, test } from "bun:test";
import { dirname } from "node:path";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function setup() {
  const f = makeDispatchFixture();
  const a = f.bind("g1", "A", "Agent A");
  const b = f.bind("g2", "B", "Agent B");
  const installation = f.registry.getInstallation(a.installationId)!;
  const submissions = new Map<string, any>();
  let sessions = 0, submitCount = 0;
  let question: Record<string, any> | null = null;
  let replyCount = 0;
  let crash: "before" | "after" | null = null;
  const handle = {
    async dispatch(method: string, p: Record<string, any>) {
      let result: unknown;
      const key = `${p.session_id}/${p.client_request_id}`;
      switch (method) {
        case "runtime.config.get": result = { config:{} }; break;
        case "runtime.coding.questions": result = { questions: question === null ? [] : [question] }; break;
        case "runtime.coding.reply_question":
          replyCount++; question = { ...question, status:"answered", reply_id:p.reply_id, answer:p.answers };
          if (crash === "after") { crash=null; throw new Error("crash after reply"); }
          result={question}; break;
        case "runtime.coding.register_repository": result = { repository: { repository_id: "repo" } }; break;
        case "runtime.coding.create_session": result = { session: { session_id: `session-${++sessions}`, capability_defaults: ["read"] } }; break;
        case "runtime.coding.lookup_submission":
          if (!submissions.has(key)) return { status: 404, payload: { error: { code: "not_found" } } };
          result = submissions.get(key); break;
        case "runtime.coding.submit_run":
          if (crash === "before") { crash = null; throw new Error("crash before acceptance"); }
          submitCount++;
          result = { receipt: { run_id: `run-${submitCount}` }, run: { run_id: `run-${submitCount}`, session_id: p.session_id } };
          submissions.set(key, result);
          if (crash === "after") { crash = null; throw new Error("crash after acceptance"); }
          break;
        case "runtime.coding.get_run": result = { run:{run_id:p.run_id,session_id:"session-1",task_id:"task",host_skill_binding:{subject_id:a.agentId,subject_revision:1}}, task: { task_id: "task", status: question?.status === "open" ? "waiting_user" : "completed", message: "done", error: "" } }; break;
        case "runtime.coding.delivery_state": result = { delivery_state: { status: "completed", message: "done", questions: [] } }; break;
        default: throw new Error(`unexpected ${method}`);
      }
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
  };
  const host = () => Reflect.construct(RuntimeHost, [handle, { paths: resolvePaths(dirname(f.registry.chatDatabase().filename)), sessionStore: f.registry }, undefined]) as RuntimeHost;
  const input: GenericRunInput = { correlationId: "inbox-1", sessionScopeId: `${a.installationId}:foreground:alice`, workspaceId: installation.workspaceId,
    agentId: a.agentId, instructionRevision: 1, instructions: ["A"], modelId: "fixture:model", message: "hi", requestedCapabilities: ["read"] };
  return { ...f, a, b, installation, host, input, count: () => submitCount, replies: () => replyCount, pending: () => { question={session_id:"session-1",question_id:"q",task_id:"task",run_id:"question-run",status:"open"}; }, crash: (v: typeof crash) => { crash = v; } };
}

test("accepted but unrecorded admission survives rebind and host restart without second submit", async () => {
  const f = setup(); f.crash("after");
  await expect(f.host().run(f.input)).rejects.toThrow("crash after");
  expect(f.registry.getInboxRunAdmission("inbox-1")?.acceptedRunId).toBeNull();
  f.registry.rebindInstallation(f.a.installationId, f.b.agentId, f.installation.revision);
  const host = f.host();
  const frozen = await host.prepareForegroundReplay("inbox-1");
  expect(frozen).toMatchObject({ agentId: f.a.agentId, bindingEpoch: 1, acceptedRunId: "run-1" });
  const result = await host.run({ ...f.input, agentId: f.b.agentId });
  expect(result.runtimeSessionId).toBe("session-1");
  expect(result.runtimeRunId).toBe("run-1");
  expect(f.count()).toBe(1);
  await host.run(f.input);
  expect(f.count()).toBe(1);
});

test("frozen but never accepted rebind selects new Agent/session and submits exactly once", async () => {
  const f = setup(); f.crash("before");
  await expect(f.host().run(f.input)).rejects.toThrow("crash before");
  f.registry.rebindInstallation(f.a.installationId, f.b.agentId, f.installation.revision);
  const host = f.host();
  expect(await host.prepareForegroundReplay("inbox-1")).toBeNull();
  await host.run({ ...f.input, agentId: f.b.agentId });
  expect(f.registry.getInboxRunAdmission("inbox-1")).toMatchObject({ agentId: f.b.agentId, bindingEpoch: 2, runtimeSessionId: "session-2", acceptedRunId: "run-1" });
  expect(f.count()).toBe(1);
});

test("same-epoch replay keeps frozen Agent revision and origin authorization never follows A→B→A", async () => {
  const f = setup(); f.crash("before");
  await expect(f.host().run(f.input)).rejects.toThrow();
  const agent = f.registry.getAgent(f.a.agentId)!;
  f.registry.updateAgent(agent.agentId, agent.revision, { instructions: "changed" });
  expect(await f.host().prepareForegroundReplay("inbox-1")).toMatchObject({ agentRevision: 1 });
  await f.host().run(f.input);
  expect(f.registry.isAdmissionAuthorityCurrent("voxloom:inbox-1")).toBe(true);
  const b = f.registry.rebindInstallation(f.a.installationId, f.b.agentId, f.installation.revision);
  f.registry.rebindInstallation(f.a.installationId, f.a.agentId, b.revision);
  expect(f.registry.isAdmissionAuthorityCurrent("voxloom:inbox-1")).toBe(false);
});

import { RobotPushBroker } from "../src/notify/robot-push-broker.ts";
import { RoutineBroker } from "../src/automation/routine-broker.ts";
import { AgentSkillManagerService } from "../src/skills/agent-skill-manager.ts";

test("A→B→A fences real brokers and host Skills, including origin continuation and replaced session", async () => {
  const f = setup(); await f.host().run(f.input);
  const grant = { clientRequestId: "voxloom:inbox-1", agentId: f.a.agentId, agentRevision: 1,
    installationId: f.a.installationId, senderId: "alice", senderDisplayName: "Alice", requestText: "list" };
  f.registry.notifyRobots().recordGrant({ ...grant, source: "conversation", sourceId: "inbox-1", ownerSurface: false });
  f.registry.recordRoutineGrant(grant);
  const context = { subject_id: f.a.agentId, run_id: "successor", client_request_id: "new-successor-request", origin_client_request_id: grant.clientRequestId, call_id: "call" };
  const robot = new RobotPushBroker({ registry: f.registry });
  const routine = new RoutineBroker({ registry: f.registry });
  expect(() => robot.list(context)).not.toThrow();
  expect(() => routine.invoke(context,"list",{})).not.toThrow();
  const b = f.registry.rebindInstallation(f.a.installationId,f.b.agentId,f.installation.revision);
  f.registry.rebindInstallation(f.a.installationId,f.a.agentId,b.revision);
  await f.host().run({ ...f.input, correlationId: "new-inbox" });
  expect(() => robot.list(context)).toThrow("binding");
  expect(() => routine.invoke(context,"list",{})).toThrow("binding");
  const skills = new AgentSkillManagerService({ registry:f.registry, paths:resolvePaths(dirname(f.registry.chatDatabase().filename)), sourceResolver: { async resolve() { throw new Error("unused"); } } as never });
  await expect(skills.invoke({ ...context, subject_revision:1, session_id:"session-1", signal:new AbortController().signal } as never,"info",{})).rejects.toThrow("stale");
});

import { Dispatcher } from "../src/dispatch/dispatcher.ts";

test("dispatcher recovers original Agent output after acceptance crash and rebind", async () => {
  const f = setup(); const inboxId = f.acceptMention("g1","crash-event","hello");
  f.crash("after");
  const first = new Dispatcher({ ...f.dependencies, runtime:f.host() });
  await first.tick(1000);
  const admission = f.registry.getInboxRunAdmission(inboxId)!;
  expect(admission).toMatchObject({agentId:f.a.agentId,acceptedRunId:null});
  f.registry.rebindInstallation(f.a.installationId,f.b.agentId,f.installation.revision);
  const second = new Dispatcher({ ...f.dependencies, runtime:f.host() });
  await second.tick(100000);
  expect(f.count()).toBe(1);
  expect(f.registry.getInboxRunAdmission(inboxId)!.acceptedRunId).toBe("run-1");
  expect(f.workspaceManager.open(f.installation).listConversationMessages().filter(m=>m.direction === "assistant").map(m=>m.actorId)).toEqual([f.a.agentId]);
});

test("accepted question reply without submission receipt survives crash and rebind", async () => {
  const f = setup(); f.pending(); f.crash("after");
  await expect(f.host().run({...f.input,allowQuestionReply:true})).rejects.toThrow("crash after reply");
  f.registry.rebindInstallation(f.a.installationId,f.b.agentId,f.installation.revision);
  expect(await f.host().prepareForegroundReplay(f.input.correlationId)).toMatchObject({agentId:f.a.agentId,acceptedRunId:"question-run"});
  expect((await f.host().run({...f.input,agentId:f.b.agentId,allowQuestionReply:true})).runtimeRunId).toBe("question-run");
  expect(f.replies()).toBe(1); expect(f.count()).toBe(0);
});

test("pre-admission legacy running receipt recovers its old session and Agent without resubmit", async () => {
  const f = setup();
  f.registry.recordRun({inboxId:f.input.correlationId,installationId:f.installation.installationId,runtimeSessionId:"session-1",runtimeRunId:"legacy-run",status:"running",resultText:"",errorText:""});
  f.registry.rebindInstallation(f.a.installationId,f.b.agentId,f.installation.revision);
  expect(await f.host().prepareForegroundReplay(f.input.correlationId)).toMatchObject({agentId:f.a.agentId,acceptedRunId:"legacy-run"});
  expect((await f.host().run({...f.input,agentId:f.b.agentId})).runtimeRunId).toBe("legacy-run");
  expect(f.count()).toBe(0);
});

test("legacy grants without admissions remain revoked after unbind then bind same Agent", () => {
  const f=setup(); const grantedAt=Date.now()-1;
  const unbound=f.registry.unbindInstallation(f.a.installationId,f.installation.revision);
  f.registry.bindGroup("c1","g1",f.a.agentId,unbound.revision);
  expect(f.registry.isLegacyGrantCurrent(f.a.installationId,f.a.agentId,grantedAt)).toBe(false);
});

test("host-only Chat and unavailable receipts never enter legacy coding recovery", async () => {
  const f=setup();
  for (const [inboxId,runtimeSessionId,runtimeRunId] of [["failed","unavailable","unavailable:failed"],["chat","chat-session:x","chat-run:x"]]) {
    f.registry.recordRun({inboxId:inboxId!,installationId:f.installation.installationId,runtimeSessionId:runtimeSessionId!,runtimeRunId:runtimeRunId!,status:"failed",resultText:"",errorText:""});
    expect(await f.host().prepareForegroundReplay(inboxId!)).toBeNull();
  }
});

test("legacy Skill session loses authority as soon as its installation is unbound", () => {
  const f=setup();
  f.registry.recordRuntimeSession({sessionScopeId:f.input.sessionScopeId,runtimeSessionId:"legacy",createdInstructionRevision:1,repositoryId:"repo",
    requestedCapabilitiesDigest:"read",repositoryRootDigest:"root",generation:1,createdAt:1,updatedAt:1,boundEpoch:1,invalidatedAt:null});
  expect(f.registry.isHostSkillSessionCurrent("legacy")).toBe(true);
  f.registry.unbindInstallation(f.a.installationId,f.installation.revision);
  expect(f.registry.isHostSkillSessionCurrent("legacy")).toBe(false);
});
