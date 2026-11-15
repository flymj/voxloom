import { inProcess } from '@aerie/agent-core';
import { AGENT_LOOP_NAMESPACE, AGENT_LOOP_OPERATIONS, AGENT_LOOP_PROVIDER_ID, LOOP_ERROR_CODES, LOOP_WAIT_DESCRIPTION, LOOP_WAIT_STRUCTURED_PARAMETERS, loopArgsSchemas, loopResultSchema, type LoopOperation, type LoopErrorCode } from '../loops/protocol.ts';
export interface AgentLoopCapabilityRun { runRef: string; personal: unknown | null; loopEnabled: boolean; loopBinding: inProcess.HostCapabilityBinding | null; final: boolean; cancelled: boolean; deadlineAt: number | null }
export function agentLoopBindingForDispatch(input: {enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number}): inProcess.HostCapabilityBinding | null {
 if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
 return { schema_version: 'flyclaw.runtime.host-capability-binding.v1', subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision, grants: [{ provider_id: AGENT_LOOP_PROVIDER_ID, operations: [...AGENT_LOOP_OPERATIONS] }] };
}
const descriptions: Record<LoopOperation, string> = { start:'Start a continuous task explicitly requested by the user.', wait:LOOP_WAIT_DESCRIPTION, complete:'Finish the continuous task.', state:'Read the current task.', list:'List tasks in the current conversation.', pause:'Pause the current task.', resume:'Resume the current task.', stop:'Stop the current task.' };
const str = {type:'string', minLength:1, maxLength:8192};
const empty = {type:'object', properties:{}, additionalProperties:false};
const revision = {type:'object', properties:{expected_revision:{type:'integer',minimum:1}}, required:['expected_revision'], additionalProperties:false};
const parameters: Record<LoopOperation, Record<string, unknown>> = {
 start:{type:'object', properties:{goal:str,resources:{type:'array',maxItems:32,items:{type:'string',maxLength:2048}}},required:['goal'],additionalProperties:false},
 wait:{type:'object',properties:{wake_at:{type:'number'},delay_seconds:{type:'number'},checkpoint:{type:'string',maxLength:32768},summary:{type:'string',maxLength:8192},...LOOP_WAIT_STRUCTURED_PARAMETERS},required:['checkpoint','summary'],additionalProperties:false},
 complete:{type:'object',properties:{summary:{type:'string',maxLength:8192}},required:['summary'],additionalProperties:false},state:empty,list:empty,pause:revision,resume:revision,stop:revision,
};
function refusal(code: LoopErrorCode) { return new inProcess.HostCapabilityError(code, code); }
export function createAgentLoopCapabilityProvider(options: {runForClientRequestId(id:string): AgentLoopCapabilityRun | undefined; terminate?(key:string): Promise<void>; invoke(runRef:string, operation:LoopOperation, args:Record<string,unknown>, context:{toolCallId:string;signal:AbortSignal;deadlineAt:number|null}): Promise<Record<string,unknown>>}): inProcess.HostCapabilityProvider {
 return { provider_id:AGENT_LOOP_PROVIDER_ID,revision:'1',namespace:AGENT_LOOP_NAMESPACE,operations:Object.fromEntries(AGENT_LOOP_OPERATIONS.map(op => [op,{description:descriptions[op],parameters:parameters[op]}])), async invoke(context, operation, args) {
  if (context.signal.aborted) throw refusal('agent_loop_cancelled');
  const current = options.runForClientRequestId(context.client_request_id), origin = options.runForClientRequestId(context.origin_client_request_id || context.client_request_id), record = origin ?? current;
  if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== AGENT_LOOP_PROVIDER_ID || record.personal === null || !record.loopEnabled || record.final || !record.loopBinding || record.loopBinding.subject_id !== context.subject_id || record.loopBinding.subject_revision !== context.subject_revision || !record.loopBinding.grants.some(g => g.provider_id === AGENT_LOOP_PROVIDER_ID && g.operations.includes(operation))) throw refusal('agent_loop_unavailable');
  if (record.cancelled) throw refusal('agent_loop_cancelled');
  if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal('agent_loop_timed_out');
  if (!(AGENT_LOOP_OPERATIONS as readonly string[]).includes(operation)) throw refusal('agent_loop_invalid_input');
  const op = operation as LoopOperation; const parsed = loopArgsSchemas[op].safeParse(args);
  if (!parsed.success) throw refusal('agent_loop_invalid_input');
  if (op === 'wait' || op === 'complete') { if (!options.terminate) throw refusal('agent_loop_terminal_unsupported'); try { await options.terminate(context.origin_client_request_id || context.client_request_id); } catch { throw refusal('agent_loop_unverified_effect'); } if (context.signal.aborted || record.cancelled) throw refusal('agent_loop_cancelled'); }
  try { const result = await options.invoke(record.runRef, op, parsed.data, {toolCallId:context.call_id,signal:context.signal,deadlineAt:record.deadlineAt}); if (context.signal.aborted || record.cancelled) throw refusal('agent_loop_cancelled'); const safe=loopResultSchema.safeParse(result); if (!safe.success) throw refusal('agent_loop_failed'); return safe.data; }
  catch (error) { if (error instanceof inProcess.HostCapabilityError) throw error; const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined; if (typeof code === 'string' && (LOOP_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as LoopErrorCode); throw refusal('agent_loop_failed'); }
 }};
}
