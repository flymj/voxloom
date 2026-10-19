// Step 5 against the real in-process Runtime (one bun invocation per file): two members of one group run in parallel
// inside one `max_parallel_runs: 4` session, and a question from one member does not block the other.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Event = { kind: string; payload: Record<string, unknown> };
const text = (delta: string): Event[] => [
  { kind: "model.request.started", payload: { request_id: "answer" } },
  { kind: "model.content.delta", payload: { delta } },
  { kind: "model.stop", payload: { reason: "stop" } },
];
const askQuestion = (prompt: string): Event[] => {
  const argumentsText = JSON.stringify({ prompt });
  return [
    { kind: "model.request.started", payload: { request_id: "ask" } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: "ask-call", name: "ask_user_question" } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "ask-call", delta: argumentsText } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: "ask-call", name: "ask_user_question", arguments: argumentsText } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};

/** Picks the scripted turn by a marker in the request, optionally parking the request on a latch. */
function markerGateway(script: Array<{ marker: string; events: Event[]; park?: () => Promise<void> }>) {
  const state = { inFlight: 0, maxInFlight: 0, served: [] as string[] };
  const gateway = {
    async *astream(request: unknown) {
      const body = JSON.stringify(request);
      // Later markers win: a resumed Run still carries its first message.
      const entry = [...script].reverse().find(item => body.includes(item.marker));
      if (entry === undefined) throw new Error("unscripted model request");
      state.served.push(entry.marker);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        await entry.park?.();
        for (const event of entry.events) yield { kind: event.kind, payload: { ...event.payload } };
      } finally { state.inFlight -= 1; }
    },
  };
  return { gateway, state };
}

async function startHost(gateway: unknown) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-group-runtime-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway as never });
  return { host, registry, paths, close: async () => { await host.close(); registry.close(); } };
}

const SCOPE = "inst-gr:foreground";
const base = (correlationId: string, asker: string, message: string, extra: Partial<GenericRunInput> = {}): GenericRunInput => ({
  correlationId, sessionScopeId: SCOPE, workspaceId: "gr-ws", instructionRevision: 1, requestedCapabilities: ["read"],
  instructions: ["回答。"], modelId: "fixture:model", message, allowQuestionReply: true, askerSubjectId: asker, sessionConcurrency: 4, ...extra,
});


test("the Run asker wins over a conflicting binding", async () => {
 const { gateway } = markerGateway([{marker:"Q-ALICE",events:askQuestion("choose")},{marker:"格式 A",events:text("continued")}]);
 const h=await startHost(gateway);
 try {
   const waiting=await h.host.run(base("conflict-a","alice","Q-ALICE"));
   const rows=h.registry.listPendingQuestionBindings(waiting.runtimeSessionId);
   const old=h.registry.listPendingQuestionBindings.bind(h.registry);
   h.registry.listPendingQuestionBindings=()=>rows.map(row=>({...row,askerSubjectId:"bob"}));
   const matched=await h.host.hasPendingQuestion(SCOPE,"conflict-b",undefined,"bob");
   expect(matched).toBe(false);
   expect(h.host.takeQuestionMatch("conflict-b")?.reason).toBe("binding_conflict");
 } finally {await h.close();}
},60000);
test("a legacy Run without asker in the shared scope cannot match even with a binding", async () => {
 const {gateway}=markerGateway([{marker:"Q-NOASK",events:askQuestion("choose")},{marker:"格式 A",events:text("continued")}]);
 const h=await startHost(gateway);
 try {
  const {askerSubjectId:_,...input}=base("unbound-a","alice","Q-NOASK");
  const waiting=await h.host.run(input);
  // Simulate an older Runtime that persisted no asker while the host persisted its own binding.
  const sqlite = new (await import("bun:sqlite")).Database(join(h.paths.runtimeDataDir,"coding","coding.sqlite3"));
  const rows=sqlite.query("SELECT payload FROM journal_projections WHERE payload LIKE '%question_id%'").all() as Array<{payload:string}>;
  const found: any[]=[];
  const walk=(v:any)=>{if(!v||typeof v!=="object")return;if(typeof v.question_id==="string")found.push(v);for(const item of Object.values(v))walk(item);};
  rows.forEach(row=>walk(JSON.parse(row.payload)));
  const question=found.find(q=>q.status==="open");
  if(!question)throw new Error("question unavailable "+JSON.stringify(found));
  h.registry.recordPendingQuestionBinding({runtimeRunId:waiting.runtimeRunId,questionId:question.question_id,installationId:"inst-gr",runtimeSessionId:waiting.runtimeSessionId,inboxId:"unbound-a",askerSubjectId:"alice"});
  const matched=await h.host.hasPendingQuestion(SCOPE,"unbound-b",undefined,"alice");
  expect(matched).toBe(false);
  expect(h.host.takeQuestionMatch("unbound-b")?.reason).toBe("no_asker_rejected");
  sqlite.close();
 }finally{await h.close();}
},60000);
