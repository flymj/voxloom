import { expect, test } from "bun:test";
import { RuntimeFollowupBridge, projectFollowupRoute, conversationFollowupSchema, followupReceiptSchema, readonlyAgentMessages } from "../src/runtime/conversation-followups.ts";

const input = { id: "message-1", text: "另外看一下 B" };
test("wire preserves image-only sources but rejects empty input", () => {
  const media = { id: "image", text: "", images: [{ mime: "image/png", filename: "image.png", dataBase64: "YWJj" }] };
  expect(conversationFollowupSchema.parse(media)).toEqual(media);
  expect(conversationFollowupSchema.safeParse({ id: "empty", text: "" }).success).toBe(false);
});
test("read-only context quotes tool frames without creating tool calls or mutating retained messages", () => {
  const history = [{ role: "system", content: "Agent instructions" }, { role: "assistant", content: "Checking", tool_calls: [{ id: "pending", function: { name: "write_file" } }] }, { role: "tool", content: "observed result", tool_call_id: "prior" }];
  const copy = structuredClone(history);
  const messages = readonlyAgentMessages(history);
  expect(history).toEqual(copy);
  expect(messages.every(message => message.role !== "tool" && !Object.hasOwn(message, "tool_calls"))).toBe(true);
  expect(JSON.stringify(messages)).toContain("observed result");
  expect(messages[0]).toMatchObject({ role: "system", content: "Agent instructions" });
});
function fixture(options: { supported?: boolean; error?: string; content?: string; status?: string } = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const completions: unknown[] = [];
  const bridge = new RuntimeFollowupBridge({
    supported: () => options.supported !== false,
    dispatch: async (method, params) => {
      calls.push({ method, params });
      if (method === "runtime.coding.get_run") return { run: { run_id: "run-1" }, task: { status: options.status ?? "waiting_user" } };
      if (options.error) throw Object.assign(new Error("PRIVATE UPSTREAM"), { code: options.error });
      return { accepted: true, followup_id: input.id, delivery: "next_model_boundary", queued_inputs: 1 };
    },
    complete: async request => { completions.push(request); return options.content ?? JSON.stringify({ followup_id: input.id, kind: "todo", todo_text: input.text }); },
  });
  return { bridge, calls, completions };
}
test("active follow-up keeps exact source identity and bytes in Runtime ingress", async () => {
  const f = fixture();
  expect(await f.bridge.steer("run-1", input)).toEqual({ status: "accepted", followupId: input.id });
  expect(f.calls).toEqual([{ method: "runtime.coding.steer_run", params: { run_id: "run-1", message: input.text, followup: input } }]);
});
test("recovery requests receipt lookup only and unknown outcome stays uncertain", async () => {
  const f = fixture({error:"followup_receipt_unknown"});
  await expect(f.bridge.steer("run-1",input,true)).rejects.toMatchObject({code:"followup_receipt_unknown"});
  expect(f.calls[0]?.params).toMatchObject({recover_only:true,followup:input});
});
test("only an explicit Runtime unconsumed receipt authorizes release after cancellation", async () => {
 const bridge=new RuntimeFollowupBridge({supported:()=>true,dispatch:async()=>({accepted:true,followup_id:input.id,delivery:"unconsumed"}),complete:async()=>{throw new Error("unexpected model call");}});
 expect(await bridge.steer("run-1",input,true)).toEqual({status:"unconsumed",followupId:input.id});
 const malformed=new RuntimeFollowupBridge({supported:()=>true,dispatch:async()=>({accepted:true,followup_id:input.id,delivery:"unconsumed",routing:{followup_id:input.id,kind:"steer",steer_text:"applied"}}),complete:async()=>""});
 await expect(malformed.steer("run-1",input,true)).rejects.toThrow("followup_receipt_invalid");
});
test("malformed routed receipt cannot misidentify source or claim a deferred input was read", () => {
  expect(followupReceiptSchema.safeParse({status:"deferred",followupId:"a",route:{followup_id:"a",kind:"todo",todo_text:"B"}}).success).toBe(false);
  expect(followupReceiptSchema.safeParse({status:"accepted",followupId:"a",route:{followup_id:"b",kind:"steer",steer_text:"A"}}).success).toBe(false);
  expect(projectFollowupRoute({type:"run.input.routed",data:{followup_id:"a",kind:"steer"}})).toBeNull();
});
test.each(["followup_final_boundary", "run_not_active"])("closed target %s is deferred without pretending it read the message", async error => {
  const f = fixture({ error });
  expect(await f.bridge.steer("run-1", input)).toEqual({ status: "deferred", followupId: input.id });
});
test("legacy Runtime is explicit and never gets an unsupported steer", async () => {
  const f = fixture({ supported: false });
  expect(await f.bridge.steer("run-1", input)).toEqual({ status: "unsupported", followupId: input.id });
  expect(f.calls).toEqual([]);
});
test("parked processing uses frozen Agent context with images and returns a bound decision", async () => {
  const f = fixture();
  const followup = { ...input, images: [{ mime: "image/png", filename: "shot.png", dataBase64: "YWJj" }] };
  expect(await f.bridge.classifyPaused("run-1", followup, { modelId: "same-agent-model", instructions: ["Frozen Agent instruction"], objective: "Read A", question: "哪个项目？" })).toEqual({ followup_id: input.id, kind: "todo", todo_text: input.text });
  expect(f.completions).toHaveLength(1);
  expect(f.completions[0]).toMatchObject({ modelId: "same-agent-model", attachments: followup.images, requireComplete: true });
  expect(JSON.stringify(f.completions[0])).toContain("Frozen Agent instruction");
  expect(JSON.stringify(f.completions[0])).toContain("哪个项目？");
  expect(f.calls.every(call => call.method === "runtime.coding.get_run")).toBe(true);
});
test("waiting classification rejects malformed decisions rather than losing original input", async () => {
  const f = fixture({ content: '{"kind":"delete_original"}' });
  await expect(f.bridge.classifyPaused("run-1", input, { modelId: "agent", instructions: [], objective: "A" })).rejects.toThrow();
});
test("read-only classification rejects a stale source ID rather than relabelling its decision", async () => {
  const f = fixture({ content: JSON.stringify({followup_id:"another-source",kind:"todo",todo_text:"foreign task"}) });
  await expect(f.bridge.classifyPaused("run-1",input,{modelId:"agent",instructions:[],objective:"A"})).rejects.toThrow("followup_source_mismatch");
});
test("paused classification is refused when the execution resumed in the meantime", async () => {
  const f = fixture({ status: "running" });
  await expect(f.bridge.classifyPaused("run-1", input, { modelId: "agent", instructions: [], objective: "A" })).rejects.toThrow("followup_target_changed");
  expect(f.completions).toEqual([]);
});
test("only typed routing events project; extra event fields cannot change ownership", () => {
  expect(projectFollowupRoute({ type: "run.input.routed", data: { followup_id: input.id, kind: "mixed", steer_text: "fix A", todo_text: "do B", owner: "forged" } })).toEqual({ followup_id: input.id, kind: "mixed", steer_text: "fix A", todo_text: "do B" });
  expect(projectFollowupRoute({ type: "model.content.delta", data: { followup_id: input.id, kind: "todo" } })).toBeNull();
  expect(projectFollowupRoute({ type: "run.input.routed", data: { followup_id: input.id, kind: "unsafe" } })).toBeNull();
});
