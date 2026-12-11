import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChannelTaskLedger } from "../accounts/personal-tools/channel-ledger.ts";
import type { RunEventLog } from "../accounts/personal-tools/run-events/log-store.ts";
import { cardPage } from "../accounts/personal-tools/run-events/card-segment.ts";
import type { ScheduleConversationPorts } from "../accounts/personal-tools/schedule-conversation.ts";
import type { Registry } from "../storage/registry.ts";
import type { AcceptQuestionAction, QuestionCardActionEvent } from "../channels/contracts.ts";

export interface PendingQuestionCardAction extends QuestionCardActionEvent {
  actionId: string;
  userId: string;
  requestId: string;
  intakeId: string;
  answer: string;
}
const rejected = { accepted: false, duplicate: false } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Durable authenticated choice handoff between serve and Console. Pending rows survive service downtime. */
export class QuestionCardActionQueue {
  readonly #db: Database;
  constructor(root: string) {
    const dir=join(root,"control"); mkdirSync(dir,{recursive:true,mode:0o700});
    const path=join(dir,"question-card-actions.sqlite");
    this.#db=new Database(path,{create:true}); try { chmodSync(path,0o600); } catch { /* best effort */ }
    configureSqliteJournalMode(this.#db, { path });
    this.#db.exec("CREATE TABLE IF NOT EXISTS question_card_actions(action_id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL, event_key TEXT UNIQUE NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending'); CREATE TABLE IF NOT EXISTS question_card_action_events(event_key TEXT PRIMARY KEY, action_id TEXT NOT NULL)");
  }
  close(): void { this.#db.close(); }
  /** Deduplication also checks every security binding; a token alone is never authority. */
  duplicate(event: QuestionCardActionEvent): { accepted: boolean; duplicate: boolean } | null {
    const eventKey=`${event.connectionId}\0${event.providerEventId}`;
    const byEvent=this.#db.query<{body:string},[string]>("SELECT a.body FROM question_card_actions a JOIN question_card_action_events e ON e.action_id=a.action_id WHERE e.event_key=?").get(eventKey);
    const row=byEvent ?? this.#db.query<{body:string},[string]>("SELECT body FROM question_card_actions WHERE token=?").get(event.token);
    if(!row)return null;
    const prior=JSON.parse(row.body) as PendingQuestionCardAction;
    if(prior.token!==event.token || prior.connectionId!==event.connectionId || prior.streamId!==event.streamId || prior.actorId!==event.actorId || prior.choiceIndex!==event.choiceIndex)return rejected;
    this.#db.query("INSERT OR IGNORE INTO question_card_action_events(event_key,action_id) VALUES(?,?)").run(eventKey,prior.actionId);
    return {accepted:true,duplicate:true};
  }

  enqueue(input: Omit<PendingQuestionCardAction,"actionId">): {accepted:boolean;duplicate:boolean} {
    return this.#db.transaction(()=>{
      const duplicate=this.duplicate(input); if(duplicate)return duplicate;
      const row={...input,actionId:randomUUID()};
      this.#db.query("INSERT INTO question_card_actions(action_id,token,event_key,body) VALUES(?,?,?,?)").run(row.actionId,row.token,`${row.connectionId}\0${row.providerEventId}`,JSON.stringify(row));
      this.#db.query("INSERT INTO question_card_action_events(event_key,action_id) VALUES(?,?)").run(`${row.connectionId}\0${row.providerEventId}`,row.actionId);
      return {accepted:true,duplicate:false};
    }).immediate();
  }
  listPending(limit=100): PendingQuestionCardAction[] {
    return this.#db.query<{body:string},[number]>("SELECT body FROM question_card_actions WHERE state='pending' ORDER BY rowid LIMIT ?").all(Math.max(1,Math.min(1000,limit))).map(row=>JSON.parse(row.body) as PendingQuestionCardAction);
  }
  settle(actionId:string,outcome:"consumed"|"rejected"): void { this.#db.query("UPDATE question_card_actions SET state=? WHERE action_id=? AND state='pending'").run(outcome,actionId); }
}

export interface QuestionCardActionValidationPorts {
  ledger: Pick<ChannelTaskLedger,"streamRecord"|"getIntake">;
  log: Pick<RunEventLog,"readPage">;
  registry: Pick<Registry,"getConnection"|"getInstallation">;
  scopedRegistry?: Pick<ScheduleConversationPorts,"connection"|"installation">;
}
function frozenBinding(event: QuestionCardActionEvent, ports: QuestionCardActionValidationPorts) {
  if(!UUID.test(event.token)||!Number.isSafeInteger(event.choiceIndex)||event.choiceIndex<0)return null;
  const stream=ports.ledger.streamRecord(event.streamId);
  if(!stream||stream.connectionId!==event.connectionId||stream.createState!=="created")return null;
  const intake=ports.ledger.getIntake(stream.intakeId);
  if(!intake||intake.provider!=="dingtalk"||intake.connectionId!==event.connectionId||intake.conversationId!==stream.conversationId||intake.sender.subjectKind!=="staff"||intake.sender.subjectId!==event.actorId||!intake.sender.corpId||!intake.userId||!intake.requestId||!intake.ingressRobotCode)return null;
  if(!event.receiver || (event.receiver.clientId!==intake.sender.clientId||event.receiver.robotCode!==intake.ingressRobotCode))return null;
  const connection=ports.scopedRegistry ? ports.scopedRegistry.connection(intake.hostAccountId,event.connectionId) : ports.registry.getConnection(event.connectionId);
  const installation=ports.scopedRegistry ? ports.scopedRegistry.installation(intake.hostAccountId,intake.installationId) : ports.registry.getInstallation(intake.installationId);
  if(!connection||connection.provider!=="dingtalk"||!connection.enabled||connection.clientId!==intake.sender.clientId||connection.robotCode!==intake.ingressRobotCode||!installation||!installation.enabled||installation.state!=="active"||installation.connectionId!==event.connectionId||installation.conversationId!==intake.conversationId||installation.agentId!==intake.agentId)return null;
  return intake;
}
/** Recheck at consumption time as well as acceptance; no queue record overrides current identity or question state. */
export function validateQuestionCardAction(input: QuestionCardActionValidationPorts & {event:QuestionCardActionEvent}): Omit<PendingQuestionCardAction,"actionId"> | null {
  const {event}=input, intake=frozenBinding(event,input);
  if(!intake)return null;
  const events=[]; let cursor=0;
  for(;;){const page=input.log.readPage(intake.requestId!,cursor,1000);if(page.expired)return null;events.push(...page.events);if(page.next===null)break;if(page.next<=cursor)return null;cursor=page.next;}
  if(events.some(entry=>entry.event.kind==="terminal"))return null;
  const latest=events.findLast(entry=>entry.event.kind==="question");
  // Group tasks keep updating one card across reply rounds; direct tasks end each card at its question.
  const stream = input.ledger.streamRecord(event.streamId);
  const segmentEvents = stream?.conversationKind === "group" ? events : cardPage({events,next:null,expired:false},intake.intakeId,event.streamId).events;
  const segment=segmentEvents.findLast(entry=>entry.event.kind==="question");
  if(!latest||!segment||latest.readSeq!==segment.readSeq||latest.event.kind!=="question")return null;
  if(events.some(entry=>entry.readSeq>latest.readSeq&&entry.event.kind==="status"&&entry.event.code==="running"))return null;
  const interaction=(latest.event as {interaction?:{token:string;choices:readonly string[]}}).interaction;
  if(!interaction||interaction.token!==event.token)return null;
  const answer=interaction.choices[event.choiceIndex];
  if(typeof answer!=="string"||!answer.trim()||answer.length>4000)return null;
  return {...event,userId:intake.userId!,requestId:intake.requestId!,intakeId:intake.intakeId,answer};
}
export function createQuestionCardActionAcceptor(ports: QuestionCardActionValidationPorts & {queue:QuestionCardActionQueue}): AcceptQuestionAction {
  return async event => {
    if(!frozenBinding(event,ports))return rejected;
    const duplicate=ports.queue.duplicate(event);if(duplicate)return duplicate;
    const validated=validateQuestionCardAction({...ports,event});
    return validated ? ports.queue.enqueue(validated) : rejected;
  };
}
