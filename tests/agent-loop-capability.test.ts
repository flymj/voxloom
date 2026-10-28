import { expect, test } from 'bun:test';
import { createAgentLoopCapabilityProvider, agentLoopBindingForDispatch } from '../src/executor/agent-loop-capability.ts';
import { AGENT_LOOP_PROVIDER_ID } from '../src/loops/protocol.ts';
const binding = agentLoopBindingForDispatch({ enabled: true, personal: {}, clientRequestId: 'request', instructionRevision: 1 })!;
const run = { runRef: 'run', personal: {}, loopEnabled: true, loopBinding: binding, final: false, cancelled: false, deadlineAt: null };
const context = { provider_id: AGENT_LOOP_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 1, session_id: 's', run_id: 'r', client_request_id: 'request', origin_client_request_id: 'request', call_id: 'c', signal: new AbortController().signal };
test('valid calls use the trusted run and reject model-supplied identity', async () => {
 const calls: unknown[] = [];
 const p = createAgentLoopCapabilityProvider({ runForClientRequestId: () => run, async invoke(...args) { calls.push(args); return { ok: true }; } });
 expect(await p.invoke(context, 'start', { goal: 'follow issue' })).toEqual({ ok: true });
 await expect(p.invoke(context, 'start', { goal: 'x', account: 'other' })).rejects.toMatchObject({ code: 'agent_loop_invalid_input' });
 expect(calls).toHaveLength(1);
});
test('terminal operations fence and drain before invoking the host port', async () => {
 const events: string[] = []; let release!: () => void;
 const p = createAgentLoopCapabilityProvider({ runForClientRequestId: () => run, terminate: async key => { events.push(`fence:${key}`); await new Promise<void>(resolve => { release = resolve; }); }, async invoke() { events.push('invoke'); return {ok:true}; } });
 const pending = p.invoke(context, 'wait', { delay_seconds: 15, checkpoint: 'x', summary: 'x' });
 await Promise.resolve(); expect(events).toEqual(['fence:request']); release(); await pending;
 expect(events).toEqual(['fence:request', 'invoke']);
});
test('revoked and cancelled bindings reject before the port', async () => {
 let called = 0;
 const p = createAgentLoopCapabilityProvider({ runForClientRequestId: () => run, async invoke() { called++; return {}; } });
 run.loopEnabled = false;
 await expect(p.invoke(context, 'state', {})).rejects.toMatchObject({ code: 'agent_loop_unavailable' });
 run.loopEnabled = true; run.cancelled = true;
 await expect(p.invoke(context, 'state', {})).rejects.toMatchObject({ code: 'agent_loop_cancelled' });
 run.cancelled = false;
 expect(called).toBe(0);
});
test('a refused terminal fence or cancellation cannot stage an intent', async () => {
 let invoked = 0;
 const denied = createAgentLoopCapabilityProvider({runForClientRequestId:() => run, terminate:async () => {throw new Error('active process');}, async invoke(){invoked++; return {};} });
 await expect(denied.invoke(context,'complete',{summary:'done'})).rejects.toMatchObject({code:'agent_loop_unverified_effect'});
 const controller = new AbortController();
 const cancelled = createAgentLoopCapabilityProvider({runForClientRequestId:() => run, terminate:async () => {controller.abort();}, async invoke(){invoked++; return {};} });
 await expect(cancelled.invoke({...context,signal:controller.signal},'complete',{summary:'done'})).rejects.toMatchObject({code:'agent_loop_cancelled'});
 expect(invoked).toBe(0);
});
