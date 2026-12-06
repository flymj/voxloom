import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TwinCardStore } from '../src/accounts/personal-tools/digital-twin/card-store.ts';
import { cardAwareSender, ensureTwinCard, failTwinCard, refreshTwinCards, readTwinTrace, settleTwinCards, twinCardFailureReason } from '../src/accounts/personal-tools/digital-twin/card-runtime.ts';
import type { TwinCardCreateReceipt, TwinCardDwsPort, TwinCardUpdateReceipt } from '../src/accounts/personal-tools/digital-twin/card-port.ts';
import type { LoggedEvent } from '../src/accounts/personal-tools/run-events/model.ts';
import type { TwinSendReceipt } from '../src/accounts/personal-tools/digital-twin/dws-port.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const identity = { ownerAccountId: owner, organizationId: 'org', subjectId: 'person', generation: 1 };
const accepted = { taskId: 'task-1', twinId: 'twin-1', conversationId: 'room', messageId: 'message-1' };
const event = (readSeq: number, value: LoggedEvent['event']): LoggedEvent => ({ readSeq, source: { taskId: 'task-1', runRound: 0, sourceSeq: readSeq }, event: value, at: 0 });

class Port implements TwinCardDwsPort {
  creates: Array<{ content: string; flowStatus: number }> = [];
  updates: Array<{ content: string; flowStatus: number; bizId: string }> = [];
  private seq = 0;
  constructor(private readonly create?: () => TwinCardCreateReceipt, private readonly update: () => TwinCardUpdateReceipt = () => ({ status: 'updated' })) {}
  async createCard() { const receipt = this.create ? this.create() : { status: 'created' as const, bizId: `biz-${++this.seq}` }; if (receipt.status === 'created') this.creates.push({ content: '', flowStatus: 0 }); return receipt; }
  async updateCard(_identity: unknown, input: { bizId: string; content: string; flowStatus: number }) { this.updates.push({ bizId: input.bizId, content: input.content, flowStatus: input.flowStatus }); return this.update(); }
}

function freshStore(): { root: string; cards: TwinCardStore } {
  const root = mkdtempSync(join(tmpdir(), 'twin-card-runtime-'));
  mkdirSync(join(root, 'control'), { mode: 0o700 });
  return { root, cards: TwinCardStore.open(root) };
}

test('a card is created once per admitted task and never recreated', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    expect(port.creates).toHaveLength(1);
    expect(cards.forTask('task-1')).toMatchObject({ state: 'active', bizId: 'biz-1', lastEventSeq: 0, updatedAt: 1_000 });
    now = 5_000;
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    expect(port.creates).toHaveLength(1);
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('definitive and ambiguous creation failures are terminal for the card', async () => {
  const { root, cards } = freshStore();
  try {
    const failed = new Port(() => ({ status: 'failed', reason: 'denied' }));
    await ensureTwinCard({ cards, port: failed, identity, now: () => 1 }, { ...accepted, taskId: 'failed' });
    expect(cards.forTask('failed')).toMatchObject({ state: 'fallback', reason: 'denied' });
    await ensureTwinCard({ cards, port: failed, identity, now: () => 2 }, { ...accepted, taskId: 'failed' });
    expect(failed.creates).toHaveLength(0);
    const unknown = new Port(() => ({ status: 'unknown', reason: 'timeout' }));
    await ensureTwinCard({ cards, port: unknown, identity, now: () => 3 }, { ...accepted, taskId: 'unknown' });
    expect(cards.forTask('unknown')).toMatchObject({ state: 'unknown', reason: 'timeout' });
    await ensureTwinCard({ cards, port: unknown, identity, now: () => 4 }, { ...accepted, taskId: 'unknown' });
    expect(unknown.creates).toHaveLength(0);
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('progress is throttled by time and by unchanged coarse content; advances only on stage changes', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  let events: LoggedEvent[] = [event(1, { kind: 'stage', code: 'tool_batch' })];
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 4_000;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), now: () => now });
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]).toMatchObject({ flowStatus: 2, content: '已收到，正在处理…\n正在查阅相关消息与资料…' });
    expect(cards.forTask('task-1')).toMatchObject({ lastEventSeq: 1, updatedAt: 4_000 });
    now = 4_500;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), now: () => now });
    expect(port.updates).toHaveLength(1);
    // Additional tool steps in the same coarse phase must NOT send redundant card updates.
    events = [...events, event(2, { kind: 'body.commit', outputId: 'o', text: '正在读取提交记录', purpose: 'progress' })];
    now = 10_000;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), now: () => now });
    expect(port.updates).toHaveLength(1);
    // Entering reply_started advances cleanly to line 3 (append-only).
    events = [...events, event(3, { kind: 'stage', code: 'reply_started' })];
    now = 15_000;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), now: () => now });
    expect(port.updates).toHaveLength(2);
    expect(port.updates[1]!.content).toBe('已收到，正在处理…\n正在查阅相关消息与资料…\n正在整理回复…');
    // Entering awaiting_approval updates line 3 once cleanly, and skips once pending/sending.
    now = 20_000;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), draftStatusForTask: () => 'awaiting_approval', now: () => now });
    expect(port.updates).toHaveLength(3);
    expect(port.updates[2]!.content).toBe('已收到，正在处理…\n正在查阅相关消息与资料…\n回复草稿已生成，等待主人确认后发送。');
    now = 25_000;
    await refreshTwinCards({ cards, port, identity, owner, taskEventsPage: () => ({ events }), draftStatusForTask: () => 'pending', now: () => now });
    expect(port.updates).toHaveLength(3);
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('host trace supplies the card with compact coarse progress', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  const steps = [
    { seq: 1, kind: 'task.admitted', title: '任务已接收' },
    { seq: 2, kind: 'model.tool.request.completed', title: '工具请求', detail: { projected_tool_name: 'web_search', arguments: { query: 'CUDA EGM' } } },
  ] as never;
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 4_000;
    await refreshTwinCards({ cards, port, identity, owner, taskTracePage: () => ({ steps }), taskEventsPage: () => ({ events: [] }), now: () => now });
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]!.content).toBe('已收到，正在处理…\n正在查阅相关消息与资料…');
    expect(port.updates[0]!.flowStatus).toBe(2);
    expect(cards.forTask('task-1')).toMatchObject({ lastEventSeq: 2 });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a failed task collapses the card to the safe failure line', async () => {
  const { root, cards } = freshStore(); const port = new Port();
  try {
    await ensureTwinCard({ cards, port, identity, now: () => 1 }, accepted);
    await failTwinCard({ cards, port, identity, now: () => 2 }, 'task-1', 'executor_disconnected');
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]).toMatchObject({ flowStatus: 5, content: '本次任务未完成，详情可在 Console 查看。' });
    expect(cards.forTask('task-1')).toMatchObject({ state: 'failed', reason: 'executor_disconnected' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('cancelling and revoked tasks always collapse their card', () => {
  expect(twinCardFailureReason({ status: 'failed', reason: 'boom' })).toBe('boom');
  expect(twinCardFailureReason({ status: 'cancelled', reason: 'authority_changed' })).toBe('authority_changed');
  expect(twinCardFailureReason({ status: 'cancelling', reason: null })).toBe('cancelled');
  expect(twinCardFailureReason({ status: 'cancelling', reason: 'authority_changed' })).toBe('authority_changed');
  expect(twinCardFailureReason({ status: 'running', reason: null }, true)).toBe('cancelled');
  expect(twinCardFailureReason({ status: 'running', reason: null }, false)).toBeNull();
  expect(twinCardFailureReason({ status: 'completed', reason: null }, false)).toBeNull();
  expect(twinCardFailureReason({ status: 'closing', terminalStatus: 'failed', reason: 'executor_failed' })).toBe('executor_failed');
  expect(twinCardFailureReason({ status: 'closing', terminalStatus: 'cancelled', reason: null })).toBe('cancelled');
  expect(twinCardFailureReason({ status: 'closing', terminalStatus: 'completed', reason: 'runtime_closing' })).toBeNull();
  expect(twinCardFailureReason({ status: 'closing', reason: 'runtime_closing' })).toBeNull();
});

test('a stale active card with a terminal failure fact is settled exactly once', async () => {
  const { root, cards } = freshStore(); const port = new Port();
  try {
    for (const taskId of ['task-a', 'task-b', 'task-c']) await ensureTwinCard({ cards, port, identity, now: () => 1 }, { ...accepted, taskId, messageId: `m-${taskId}` });
    cards.begin({ taskId: 'task-d', owner, twinId: 'twin-1', identity, conversationId: 'room', triggerMessageId: 'm-d' }, 1);
    const facts: Record<string, Array<{ status: string; reason: string | null }>> = {
      'task-a': [{ status: 'cancelled', reason: 'authority_changed' }],
      'task-b': [{ status: 'cancelled', reason: 'authority_changed' }],
      'task-c': [{ status: 'completed', reason: null }],
      'task-d': [{ status: 'failed', reason: 'boom' }],
    };
    const settled: string[] = [];
    await settleTwinCards({ cards, owner, activeTaskIds: new Set(['task-b']), facts: taskId => facts[taskId] ?? [], fail: async (taskId, reason) => { settled.push(`${taskId}:${reason}`); return true; } });
    expect(settled).toEqual(['task-a:authority_changed']);
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a final answer fills the same card without a duplicate text reply', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let sent = 0; const copies: string[] = [];
  const text = { send: async (_identity: unknown, input: { text: string }): Promise<TwinSendReceipt> => { sent++; copies.push(input.text); return { status: 'sent' }; } };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => 1 }, accepted);
    const sender = cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }), now: () => 2 });
    const receipt = await sender.send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '最终答案', idempotencyKey: 'delivery-1' }, new AbortController().signal);
    expect(receipt.status).toBe('sent');
    expect((receipt as { via?: string }).via).toBe('card');
    expect(sent).toBe(0);
    expect(copies).toEqual([]);
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]).toMatchObject({ bizId: 'biz-1', flowStatus: 3, content: '最终答案' });
    expect(cards.forTask('task-1')).toMatchObject({ state: 'final' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a successful card never invokes an unavailable text sender', async () => {
  const { root, cards } = freshStore(); const port = new Port();
  const text = { send: async (): Promise<TwinSendReceipt> => { throw Error('busy'); } };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => 1 }, accepted);
    const receipt = await cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }) }).send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '最终答案', idempotencyKey: 'd1' }, new AbortController().signal);
    expect(receipt.status).toBe('sent');
    expect(port.updates).toHaveLength(1);
    expect(cards.forTask('task-1')).toMatchObject({ state: 'final' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a transient claim failure is retried before any text fallback', async () => {
  const { root, cards } = freshStore(); let attempts = 0, sent = 0;
  const port = new Port(undefined, () => { attempts++; return attempts === 1 ? { status: 'failed', reason: 'twin_card_unavailable' } : { status: 'updated' }; });
  const text = { send: async (): Promise<TwinSendReceipt> => { sent++; return { status: 'sent' }; } };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => 1 }, accepted);
    const receipt = await cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }), retry: { attempts: 3, delayMs: 0, sleep: async () => {} } }).send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '最终答案', idempotencyKey: 'd1' }, new AbortController().signal);
    expect(receipt.status).toBe('sent');
    expect(attempts).toBe(2);
    expect(sent).toBe(0);
    expect(cards.forTask('task-1')).toMatchObject({ state: 'final' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a failed or thrown card update falls back to exactly one text reply', async () => {
  const { root, cards } = freshStore();
  const inputs: string[] = [];
  const text = { send: async (_identity: unknown, input: { text: string }): Promise<TwinSendReceipt> => { inputs.push(input.text); return { status: 'sent' }; } };
  try {
    const rejected = new Port(undefined, () => ({ status: 'failed', reason: 'card_update_failed' }));
    await ensureTwinCard({ cards, port: rejected, identity, now: () => 1 }, accepted);
    const first = await cardAwareSender({ cards, port: rejected, text, draftFor: () => ({ taskId: 'task-1' }) }).send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '答案一', idempotencyKey: 'd1' }, new AbortController().signal);
    expect(first.status).toBe('sent');
    expect(inputs).toEqual(['答案一']);
    expect(cards.forTask('task-1')).toMatchObject({ state: 'fallback', reason: 'card_update_failed' });
    expect(rejected.updates.map(update => update.content)).toEqual(['答案一', '本次回复已通过文字消息发送。']);
    await ensureTwinCard({ cards, port: rejected, identity, now: () => 5 }, accepted);
    expect(rejected.creates).toHaveLength(1);
    const thrown = new Port(() => ({ status: 'created', bizId: 'biz-2' }), () => { throw Error('network'); });
    await ensureTwinCard({ cards, port: thrown, identity, now: () => 6 }, { ...accepted, taskId: 'task-2' });
    await cardAwareSender({ cards, port: thrown, text, draftFor: () => ({ taskId: 'task-2' }) }).send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '答案二', idempotencyKey: 'd2' }, new AbortController().signal);
    expect(inputs).toEqual(['答案一', '答案二']);
    expect(cards.forTask('task-2')).toMatchObject({ state: 'fallback', reason: 'card_update_unconfirmed' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a trace longer than one page is read through its cursor up to the cap', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  const all = Array.from({ length: 2_500 }, (_, i) => ({ seq: i + 1, kind: 'model.tool.request.completed', title: 't', detail: { projected_tool_name: i === 2_499 ? 'read_file' : 'web_search', arguments: i === 2_499 ? { path: '/x/last.md' } : { query: `q${i}` } } }));
  const calls: Array<[number, number]> = [];
  const page = (_u: string, _t: string, after: number, limit: number) => {
    calls.push([after, limit]);
    const steps = all.filter(s => s.seq > after).slice(0, limit);
    const nextAfter = steps.at(-1)?.seq ?? after;
    return { steps: steps as never, nextAfter, hasMore: nextAfter < all.length };
  };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 4_000;
    await refreshTwinCards({ cards, port, identity, owner, taskTracePage: page, now: () => now });
    expect(calls).toEqual([[0, 1_000], [1_000, 1_000], [2_000, 1_000]]);
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]!.content).toBe('已收到，正在处理…\n正在查阅相关消息与资料…');
    expect(cards.forTask('task-1')).toMatchObject({ lastEventSeq: 2_500 });
    const endless = (_u: string, _t: string, after: number, limit: number) => ({ steps: Array.from({ length: limit }, (_, i) => ({ seq: after + i + 1, kind: 'run.started', title: 't' })) as never, nextAfter: after + limit, hasMore: true });
    expect(readTwinTrace(endless, owner, 'task-1')).toHaveLength(5_000);
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

const finalSteps = [
  { seq: 1, at: 1, kind: 'task.admitted', title: 'x' },
  { seq: 2, at: 2, kind: 'model.tool.request.completed', title: 't', detail: { projected_tool_name: 'web_search', arguments: { query: 'a' } } },
  { seq: 3, at: 3, kind: 'model.tool.request.completed', title: 't', detail: { projected_tool_name: 'web_search', arguments: { query: 'b' } } },
] as never;

test('final delivery appends the card-only recap, computed from the card creation time', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000; const copies: string[] = [];
  const text = { send: async (_i: unknown, input: { text: string }): Promise<TwinSendReceipt> => { copies.push(input.text); return { status: 'sent' }; } };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 66_000;
    const sender = cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }), now: () => now, taskTracePage: () => ({ steps: finalSteps }) });
    await sender.send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '最终答案', idempotencyKey: 'd1' }, new AbortController().signal);
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]).toMatchObject({ flowStatus: 3, content: '最终答案\n\n（搜索 2 次，用时 1 分 5 秒）' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a short run or an empty trace gets no recap; the event log is the fallback source', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  const text = { send: async (): Promise<TwinSendReceipt> => ({ status: 'sent' }) };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 3_000;
    await cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }), now: () => now, taskTracePage: () => ({ steps: finalSteps }) })
      .send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '短答案', idempotencyKey: 'd1' }, new AbortController().signal);
    expect(port.updates[0]!.content).toBe('短答案');
    await ensureTwinCard({ cards, port, identity, now: () => 1_000 }, { ...accepted, taskId: 'task-2' });
    const events = [event(1, { kind: 'stage', code: 'tool_batch' }), event(2, { kind: 'stage', code: 'tool_batch_done' })];
    await cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-2' }), now: () => 31_000, taskTracePage: () => ({ steps: [] }), taskEventsPage: () => ({ events }) })
      .send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '答案二', idempotencyKey: 'd2' }, new AbortController().signal);
    expect(port.updates[1]!.content).toBe('答案二\n\n（使用 1 次工具，用时 30 秒）');
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a trace read that throws never blocks or alters the final answer', async () => {
  const { root, cards } = freshStore(); const port = new Port(); let now = 1_000;
  const text = { send: async (): Promise<TwinSendReceipt> => ({ status: 'sent' }) };
  try {
    await ensureTwinCard({ cards, port, identity, now: () => now }, accepted);
    now = 90_000;
    const receipt = await cardAwareSender({ cards, port, text, draftFor: () => ({ taskId: 'task-1' }), now: () => now, taskTracePage: () => { throw Error('trace unreadable'); } })
      .send(identity, { conversationId: 'room', replyToMessageId: 'trigger', expectedSenderId: 'self', text: '最终答案', idempotencyKey: 'd1' }, new AbortController().signal);
    expect((receipt as { via?: string }).via).toBe('card');
    expect(port.updates[0]).toMatchObject({ flowStatus: 3, content: '最终答案' });
    expect(cards.forTask('task-1')).toMatchObject({ state: 'final' });
  } finally { cards.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a second DingTalk profile cannot refresh, settle, or cancel the first profile's card", async () => {
  const {root, cards}=freshStore(), port=new Port(), other={...identity,subjectId:"different-subject",generation:2};
  try {
    await ensureTwinCard({cards,port,identity,now:()=>1000},accepted);
    let read=false;
    await refreshTwinCards({cards,port,identity:other,owner,now:()=>5000,taskTracePage:()=>{read=true;return {steps:[]};}});
    expect(read).toBe(false);
    await settleTwinCards({cards,owner,identity:other,activeTaskIds:new Set(),facts:()=>{throw Error("wrong identity ledger");},fail:async()=>{throw Error("wrong card");}});
    expect(await failTwinCard({cards,port,identity:other},accepted.taskId,"cancelled")).toBe(false);
    expect(port.updates).toHaveLength(0);
    expect(cards.forTask(accepted.taskId)?.state).toBe("active");
  }finally{cards.close();rmSync(root,{recursive:true,force:true});}
});
