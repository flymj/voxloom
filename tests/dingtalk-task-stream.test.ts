import { describe, expect, test } from "bun:test";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";
import type { TaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
test("proactive single-chat card is addressed by originator and idempotent by streamId", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "local-1", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s9", templateId: "tpl", contentKey: "content", content: "hi", title: "任务", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
  expect(api.createdCards[0]?.userId).toBe("u1");
});
test("oto rejection on text port does not mark card unusable", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter({ otoRejected: true });
  await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s1", templateId: "tpl", contentKey: "content", content: "x", title: "T", feedbackEnabled: false });
  expect(api.createdCards).toHaveLength(1);
});

const verdict: TaskCardVerdict = { verifiedAt: 1, connectionId: "c", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 12, minUpdateIntervalMs: 1000, notes: "synthetic" };

test.each([
  { ...verdict, connectionId: "other" },
  { ...verdict, templateId: "other-template" },
])("task card updates ignore limits and throttling from unmatched evidence %j", async (taskCardVerdict) => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "direct", senderId: "u1", addressing: "originator", replyToMessageId: null }, streamId: "s1", templateId: "tpl", contentKey: "content", content: "status", title: "T", feedbackEnabled: false });
    await adapter.updateStream({ connectionId: "c", streamId: "s1", operationId: "s1:1", contentKey: "content", content: "First complete candidate body", full: true, final: false, error: false });
    await adapter.updateStream({ connectionId: "c", streamId: "s1", operationId: "s1:2", contentKey: "content", content: "Second complete candidate body", full: true, final: false, error: false });
    expect(api.updates.map(update => update.content)).toEqual(["First complete candidate body", "Second complete candidate body"]);
  } finally { await adapter.disconnect("c"); }
});

test("a shared group task delivers and finalizes the original card in IM_GROUP, never to an account UUID", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  try {
    const input = { target: { connectionId: "c", conversationId: "test-group", inboundTransportEventId: "intake", conversationKind: "group" as const,
      senderId: "platform-account-uuid", replyToMessageId: null }, streamId: "group-task", templateId: "run-event-card", contentKey: "content",
      content: "执行中", title: "任务进度", feedbackEnabled: false };
    await adapter.startStream(input);
    await adapter.startStream(input);
    await adapter.updateStream({ connectionId: "c", streamId: "group-task", operationId: "final", contentKey: "content", content: "任务已完成\nResult", full: true, final: true, error: false });
    expect(api.createdCards).toHaveLength(1);
    expect(api.createdCards[0]?.space).toBe("dtv1.card//IM_GROUP.test-group");
    expect(api.updates.at(-1)).toMatchObject({ streamId: "group-task", final: true });
  } finally { await adapter.disconnect("c"); }
});

test("group task card carries the topic mount id from the target into delivery", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "test-group", inboundTransportEventId: "intake", conversationKind: "group", senderId: "u1", replyToMessageId: null, openRepliedMsgId: "topic-1" }, streamId: "group-topic", templateId: "tpl", contentKey: "content", content: "执行中", title: "任务", feedbackEnabled: false });
    await adapter.startStream({ target: { connectionId: "c", conversationId: "test-group", inboundTransportEventId: "intake", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "group-plain", templateId: "tpl", contentKey: "content", content: "执行中", title: "任务", feedbackEnabled: false });
    expect(api.createdCards.find(c => c.streamId === "group-topic")?.openRepliedMsgId).toBe("topic-1");
    expect(api.createdCards.find(c => c.streamId === "group-plain")?.openRepliedMsgId).toBeUndefined();
  } finally { await adapter.disconnect("c"); }
});


test("verified task-card limit splits a long answer on the original group card without losing text", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict: verdict });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "long", templateId: "tpl", contentKey: "content", content: "执行中", title: "T", feedbackEnabled: false });
    const answer = "BEGIN-完整正文🙂不能截尾-END";
    await adapter.updateStream({ connectionId: "c", streamId: "long", operationId: "final", contentKey: "content", content: answer, full: true, final: true, error: false });
    expect(api.createdCards).toHaveLength(1);
    expect(api.updates.map(update => update.content).join("")).toBe(answer);
    expect(api.updates.every(update => update.streamId === "long" && update.content.length <= 12 && update.content.isWellFormed())).toBe(true);
    expect(api.updates.map(({ full, final }) => ({ full, final }))).toEqual([{ full: true, final: false }, { full: false, final: true }]);
  } finally { await adapter.disconnect("c"); }
});

test("a growing group answer crosses the verified limit with append updates and retries only its last chunk", async () => {
  let now = 1000;
  const { adapter, api } = dingtalkTaskCardAdapter({ now: () => now, taskCardVerdict: verdict });
  const update = (content: string, operationId: string, final = false) => adapter.updateStream({ connectionId: "c", streamId: "growing", operationId, contentKey: "content", content, full: true, final, error: false });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "growing", templateId: "tpl", contentKey: "content", content: "", title: "思考中", feedbackEnabled: false });
    await update("abcdefghij", "first");
    now += 1000;
    await update("abcdefghijklmnopqrst", "second");
    api.failNextFinalizePatch = true;
    const answer = "abcdefghijklmnopqrstuvwxyz0123456789";
    await expect(update(answer, "final", true)).rejects.toThrow("terminal metadata failed");
    await update(answer, "final", true);
    expect(api.createdCards).toHaveLength(1);
    expect(api.updates.map(({ content, full, final }) => ({ content, full, final }))).toEqual([
      { content: "abcdefghij", full: false, final: false },
      { content: "klmnopqrst", full: false, final: false },
      { content: "abcdefghijkl", full: true, final: false },
      { content: "mnopqrstuvwx", full: false, final: false },
      { content: "yz0123456789", full: false, final: true },
      { content: "yz0123456789", full: false, final: true },
    ]);
    expect(api.updates[2]!.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(api.updates[2]!.operationId).not.toBe(api.updates[3]!.operationId);
    expect(api.updates[3]!.operationId).not.toBe(api.updates[4]!.operationId);
    expect(api.updates[4]!.operationId).toBe(api.updates[5]!.operationId);
    expect(api.terminalPatches.at(-1)).toMatchObject({ content: answer, flowStatus: "3" });
  } finally { await adapter.disconnect("c"); }
});

test("a restored long snapshot never reuses an earlier append chunk operation ID", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict: verdict });
  const target = { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group" as const, senderId: "u1", replyToMessageId: null };
  const update = { connectionId: "c", streamId: "evicted-long", operationId: "final", contentKey: "content", content: "abcdefghijklmnopqrstuvwxyz0123456789", full: true, final: true, error: false };
  try {
    await adapter.startStream({ target, streamId: "evicted-long", templateId: "tpl", contentKey: "content", content: "abcdefghij", title: "思考中", feedbackEnabled: false });
    api.failNextFinalizePatch = true;
    await expect(adapter.updateStream(update)).rejects.toThrow();
    const prior = new Map(api.updates.map(item => [item.operationId, item]));
    for (let i = 0; i < 129; i++) {
      const streamId = `evict-${i}`;
      await adapter.startStream({ target, streamId, templateId: "tpl", contentKey: "content", content: "", title: "思考中", feedbackEnabled: false });
      await adapter.updateStream({ ...update, streamId, operationId: `other-${i}`, content: "done" });
    }
    const before = api.updates.length;
    await adapter.updateStream(update);
    const retry = api.updates.slice(before);
    expect(retry[0]?.full).toBe(true);
    expect(retry.map(item => item.content).join("")).toBe(update.content);
    expect(retry.every(item => !prior.has(item.operationId) || JSON.stringify(prior.get(item.operationId)) === JSON.stringify(item))).toBe(true);
  } finally { await adapter.disconnect("c"); }
});


test("DingTalk streaming request carries the full long answer on the same group card", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  const answer = "BEGIN 完整正文\n" + "核对资料🙂\n".repeat(1600) + "END 完整结论";
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "long", templateId: "tpl", contentKey: "content", content: "执行中", title: "T", feedbackEnabled: false });
    for (const final of [false, true]) await adapter.updateStream({ connectionId: "c", streamId: "long", operationId: `long-${final}`, contentKey: "content", content: answer, full: true, final, error: false });
    expect(api.createdCards).toHaveLength(1);
    expect(api.createdCards[0]?.space).toBe("dtv1.card//IM_GROUP.cv");
    expect(api.updates.map(update => update.content)).toEqual([answer, answer]);
    expect(api.terminalPatches.at(-1)?.content).toBe(answer);
    expect(api.updates.at(-1)?.final).toBe(true);
  } finally { await adapter.disconnect("c"); }
});


test("task snapshots append live progress and finalize with the complete answer",  async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  const start = { target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group" as const, senderId: "u1", replyToMessageId: null }, streamId: "rolling", templateId: "tpl", contentKey: "content", content: "思考中\n\n进展\n- 第1条", title: "思考中", feedbackEnabled: false };
  const update = (content: string, operationId: string, final = false) => adapter.updateStream({ connectionId: "c", streamId: "rolling", operationId, contentKey: "content", content, full: true, final, error: false });
  try {
    await adapter.startStream(start);
    await update(start.content + "\n- 第2条", "second");
    await update(start.content + "\n- 第2条", "unchanged");
    await update(start.content + "\n- 第2条\n- 第3条\n- 第4条\n- 第5条", "fifth");
    await update("思考中\n\n进展\n- 第2条\n- 第3条\n- 第4条\n- 第5条\n- 第6条", "sixth");
    await update("最终结论", "answer");
    await update("最终结论：适用", "answer-next");
    await update("最终结论：适用", "final", true);
    expect(api.updates.map(({content,full,final}) => ({content,full,final}))).toEqual([
      {content:"\n- 第2条",full:false,final:false},
      {content:"\n- 第3条\n- 第4条\n- 第5条",full:false,final:false},
      {content:"思考中\n\n进展\n- 第2条\n- 第3条\n- 第4条\n- 第5条\n- 第6条",full:true,final:false},
      {content:"最终结论",full:true,final:false},
      {content:"：适用",full:false,final:false},
      {content:"最终结论：适用",full:true,final:true},
    ]);
    expect(api.terminalPatches.at(-1)?.content).toBe("最终结论：适用");
    expect(api.terminalPatches.at(-1)?.flowStatus).toBe("3");
  } finally { await adapter.disconnect("c"); }
});


test("an ambiguous append failure recovers with a full snapshot", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  const start = { target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group" as const, senderId: "u1", replyToMessageId: null }, streamId: "recover", templateId: "tpl", contentKey: "content", content: "第一条", title: "思考中", feedbackEnabled: false };
  const update = (content: string, operationId: string) => adapter.updateStream({ connectionId: "c", streamId: "recover", operationId, contentKey: "content", content, full: true, final: false, error: false });
  try {
    await adapter.startStream(start);
    api.failNextUpdate = true;
    await expect(update("第一条\n第二条", "second")).rejects.toThrow();
    await update("第一条\n第二条\n第三条", "third");
    expect(api.updates.map(({content,full}) => ({content,full}))).toEqual([
      {content:"\n第二条",full:false},
      {content:"第一条\n第二条\n第三条",full:true},
    ]);
  } finally { await adapter.disconnect("c"); }
});

test("throttled snapshot updates append all coalesced entries before final metadata", async () => {
  let now = 1000;
  const { adapter, api } = dingtalkTaskCardAdapter({now: () => now, taskCardVerdict: {...verdict,maxUpdateChars:3000}});
  const update = (content: string, operationId: string, final = false) => adapter.updateStream({ connectionId: "c", streamId: "coalesced", operationId, contentKey: "content", content, full: true, final, error: false });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "coalesced", templateId: "tpl", contentKey: "content", content: "一", title: "思考中", feedbackEnabled: false });
    await update("一二", "second");
    now = 1500; await update("一二三", "third");
    now = 2500; await update("一二三四", "fourth");
    await update("一二三四", "final", true);
    expect(api.updates.map(({content,full,final}) => ({content,full,final}))).toEqual([
      {content:"二",full:false,final:false},
      {content:"三四",full:false,final:false},
      {content:"一二三四",full:true,final:true},
    ]);
  } finally { await adapter.disconnect("c"); }
});


test("a metadata failure retries the identical full terminal snapshot",  async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  const final = { connectionId: "c", streamId: "metadata-retry", operationId: "final", contentKey: "content", content: "结论：适用", full: true, final: true, error: false };
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "metadata-retry", templateId: "tpl", contentKey: "content", content: "结论：适用", title: "思考中", feedbackEnabled: false });
    api.failNextFinalizePatch = true;
    await expect(adapter.updateStream(final)).rejects.toThrow();
    await adapter.updateStream(final);
    expect(api.updates.map(({content,full,final}) => ({content,full,final}))).toEqual([
      {content:final.content,full:true,final:true},
      {content:final.content,full:true,final:true},
    ]);
    expect(api.updates[0]!.operationId).toBe(api.updates[1]!.operationId);
    expect(api.terminalPatches).toHaveLength(2);
    expect(api.terminalPatches.every(patch => patch.content === final.content && patch.flowStatus === "3")).toBe(true);
  } finally { await adapter.disconnect("c"); }
});


test("an evicted append base recovers its complete snapshot instead of losing earlier progress", async () => {
  const {adapter,api} = dingtalkTaskCardAdapter();
  try {
    for (let i = 0; i < 129; i++) await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"l",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:`bounded-${i}`,templateId:"tpl",contentKey:"content",content:"第一条",title:"思考中",feedbackEnabled:false});
    await adapter.updateStream({connectionId:"c",streamId:"bounded-0",operationId:"next",contentKey:"content",content:"第一条\n第二条",full:true,final:false,error:false});
    expect(api.updates.at(-1)).toMatchObject({content:"第一条\n第二条",full:true});
  } finally {await adapter.disconnect("c");}
});

test("failed streams persist the complete readable failure body when transport error hides streaming text", async () => {
  const {adapter,api} = dingtalkTaskCardAdapter();
  try {
    await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"l",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:"failed",templateId:"tpl",contentKey:"content",content:"思考中",title:"思考中",feedbackEnabled:false});
    await adapter.updateStream({connectionId:"c",streamId:"failed",operationId:"failed-final",contentKey:"content",content:"任务失败：需要重新授权",full:true,final:true,error:true});
    expect(api.terminalPatches.at(-1)).toMatchObject({content:"任务失败：需要重新授权",flowStatus:"3",title:"任务未完成"});
  } finally {await adapter.disconnect("c");}
});


test("a waiting question finalizes its card segment with waiting metadata", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "l", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "waiting-question", templateId: "tpl", contentKey: "content", content: "确认创建？", title: "等你回复", feedbackEnabled: false, waitingForInput: true });
    await adapter.updateStream({ connectionId: "c", streamId: "waiting-question", operationId: "question-final", contentKey: "content", content: "确认创建？", full: true, final: true, error: false, waitingForInput: true });
    expect(api.terminalPatches.at(-1)).toMatchObject({ title: "等你回复", flowStatus: "3", content: "确认创建？" });
  } finally { await adapter.disconnect("c"); }
});

test("question metadata changes update unchanged text once and retry until acknowledged", async () => {
  const { adapter, api } = dingtalkTaskCardAdapter();
  const questionInteraction={token:"10000000-0000-4000-8000-000000000001",choices:["确认创建","修改时间"]};
  const update={connectionId:"c",streamId:"question-state",operationId:"waiting",contentKey:"content",content:"确认创建？",full:true,final:false,error:false,waitingForInput:true,questionInteraction};
  try {
    await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"m",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:"question-state",templateId:"tpl",contentKey:"content",content:"确认创建？",title:"思考中",feedbackEnabled:false});
    api.failNextFinalizePatch=true;
    await expect(adapter.updateStream(update)).rejects.toThrow();
    await adapter.updateStream(update);
    expect(api.terminalPatches.at(-1)).toMatchObject({title:"等你回复",flowStatus:"3"});
    expect(JSON.parse(String(api.terminalPatches.at(-1)?.questionChoices))).toHaveLength(2);
    const count=api.terminalPatches.length;
    await adapter.updateStream({...update,operationId:"waiting-more",content:"确认创建？请选择"});
    expect(api.terminalPatches).toHaveLength(count);
    await adapter.updateStream({...update,operationId:"resumed",content:"确认创建？请选择",waitingForInput:false});
    expect(api.terminalPatches.at(-1)).toMatchObject({flowStatus:"2",questionChoices:"[]"});
  }finally{await adapter.disconnect("c");}
});


test("native progress-only rolling updates never replay the streaming answer body", async () => {
  let now = 1000;
  const { adapter, api } = dingtalkTaskCardAdapter({now:()=>now,taskCardVerdict:{...verdict,maxUpdateChars:3000,structuredProgress:true}});
  const first = ["一","二","三","四","五"];
  try {
    await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"l",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:"rows",templateId:"tpl",contentKey:"content",content:"",progress:first,title:"思考中",feedbackEnabled:false});
    await adapter.updateStream({connectionId:"c",streamId:"rows",operationId:"sixth",contentKey:"content",content:"",progress:["二","三","四","五","六"],full:true,final:false,error:false});
    expect(api.updates).toHaveLength(0);
    expect(api.terminalPatches.at(-1)).toMatchObject({progressLine1:"二",progressLine2:"三",progressLine3:"四",progressLine4:"五",progressLine5:"六"});
    expect(api.terminalPatches.at(-1)?.content).toBeUndefined();
    now += 1000;
    await adapter.updateStream({connectionId:"c",streamId:"rows",operationId:"answer",contentKey:"content",content:"最终答复",progress:["二","三","四","五","六"],full:true,final:false,error:false});
    await adapter.updateStream({connectionId:"c",streamId:"rows",operationId:"end",contentKey:"content",content:"最终答复",progress:[],full:true,final:true,error:false});
    expect(api.updates.map(x=>({content:x.content,full:x.full,final:x.final}))).toEqual([{content:"最终答复",full:false,final:false},{content:"最终答复",full:true,final:true}]);
    expect(api.terminalPatches.at(-1)?.content).toBe("最终答复");
  } finally {await adapter.disconnect("c");}
});


test.each(["", "private answer"])("revoked delivery never patches native progress, body %s", async content => {
 let allowed=true;
 const {adapter,api}=dingtalkTaskCardAdapter({streamDeliveryAllowed:()=>allowed,taskCardVerdict:{...verdict,structuredProgress:true}});
 try {
  await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"l",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:"fenced",templateId:"tpl",contentKey:"content",content:"",progress:[],title:"思考中",feedbackEnabled:false});
  allowed=false;
  await expect(adapter.updateStream({connectionId:"c",streamId:"fenced",operationId:"blocked",contentKey:"content",content,progress:["private progress"],full:true,final:false,error:false})).rejects.toThrow();
  expect(api.terminalPatches).toHaveLength(0);expect(api.updates).toHaveLength(0);
 }finally{await adapter.disconnect("c");}
});

test.each([1198, 1255, 2169, 4096, 8192, 16384])("a delayed terminal persists the full %d-character answer and history link", async length => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict: { ...verdict, maxUpdateChars: 32768, structuredProgress: true } });
  const table = "## Evidence\n\n| Check | Result |\n|---|---|\n| body | retained |\n\n";
  const answer = table + "文".repeat(length - table.length);
  const history = "\n\n[查看完整执行过程](https://console.example.test/#tasks/task)";
  const update = (content: string, final: boolean) => adapter.updateStream({ connectionId: "c", streamId: "delayed-terminal", operationId: final ? "terminal" : "body", contentKey: "content", content, full: true, final, error: false, progress: [] });
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "intake", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "delayed-terminal", templateId: "tpl", contentKey: "content", content: "思考中", title: "思考中", feedbackEnabled: false, progress: [] });
    await update(answer, false);
    await update(answer + history, true);
    expect(api.createdCards).toHaveLength(1);
    // Assert the actual HTTP bodies produced by the real OpenAPI implementation,
    // not a simulated renderer that assumes all append requests are accumulated.
    expect(api.updates.at(-1)).toMatchObject({ content: answer + history, full: true, final: true });
    expect(api.terminalPatches.at(-1)).toMatchObject({ content: answer + history, flowStatus: "3" });
    const updateCount = api.updates.length, patchCount = api.terminalPatches.length;
    // A completed operation is a local idempotent no-op, not a network retry.
    await update(answer + history, true);
    expect(api.updates).toHaveLength(updateCount);
    expect(api.terminalPatches).toHaveLength(patchCount);
    expect(api.terminalPatches.at(-1)?.content).toBe(answer + history);
  } finally { await adapter.disconnect("c"); }
});

test.each([16384, 40000])("chunked %d-character terminal propagates metadata rejection and retries the same final request", async length => {
  const { adapter, api } = dingtalkTaskCardAdapter({ taskCardVerdict: { ...verdict, maxUpdateChars: 3000 } });
  const answer = "文".repeat(length);
  const history = "\n\n[查看完整执行过程](https://console.example.test/#tasks/task)";
  const snapshot = answer + history;
  const terminal = { connectionId: "c", streamId: "chunked-final", operationId: "final", contentKey: "content", content: snapshot, full: true, final: true, error: false };
  try {
    await adapter.startStream({ target: { connectionId: "c", conversationId: "cv", inboundTransportEventId: "intake", conversationKind: "group", senderId: "u1", replyToMessageId: null }, streamId: "chunked-final", templateId: "tpl", contentKey: "content", content: "思考中", title: "思考中", feedbackEnabled: false });
    await adapter.updateStream({ ...terminal, operationId: "body", content: answer, final: false });
    api.failNextFinalizePatch = true;
    const before = api.updates.length;
    await expect(adapter.updateStream(terminal)).rejects.toThrow("terminal metadata failed");
    const firstAttempt = api.updates.slice(before), rejectedFinal = firstAttempt.at(-1)!;
    expect(firstAttempt[0]?.full).toBe(true);
    expect(firstAttempt.every(chunk => chunk.content.length <= 3000)).toBe(true);
    expect(firstAttempt.map(chunk => chunk.content).join("")).toBe(snapshot);
    expect(api.terminalPatches.at(-1)?.content).toBe(snapshot);
    const failedCount = api.updates.length;
    await adapter.updateStream(terminal);
    expect(api.updates).toHaveLength(failedCount + 1);
    expect(api.updates.at(-1)).toEqual(rejectedFinal);
    expect(api.terminalPatches.at(-1)).toMatchObject({ content: snapshot, flowStatus: "3" });
  } finally { await adapter.disconnect("c"); }
});

test("terminal update clears previously acknowledged native rows without relying on current capability",async()=>{
 const {adapter,api}=dingtalkTaskCardAdapter({taskCardVerdict:{...verdict,structuredProgress:true}});
 try{
  await adapter.startStream({target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"l",conversationKind:"group",senderId:"u1",replyToMessageId:null},streamId:"cleanup",templateId:"tpl",contentKey:"content",content:"结论",progress:["已核对"],title:"思考中",feedbackEnabled:false});
  await adapter.updateStream({connectionId:"c",streamId:"cleanup",operationId:"done",contentKey:"content",content:"结论",full:true,final:true,error:false});
  expect(api.terminalPatches.some(p=>p.progressLine1===""&&p.content===undefined)).toBe(true);
 }finally{await adapter.disconnect("c");}
});
