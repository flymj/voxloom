import { Database } from 'bun:sqlite';
import { configureSqliteJournalMode } from '../storage/sqlite-mode.ts';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
const field = z.string().min(1).max(512);
const common = {accountId: field, sessionDigest:z.string().regex(/^[a-f0-9]{64}$/), connectionId: field, conversationId: field};
const input = z.discriminatedUnion('action', [
  z.object({...common, action:z.literal('list')}).strict(),
  z.object({...common, action:z.literal('create'),goal:z.string().trim().min(1).max(8192),resources:z.array(z.string().min(1).max(2048)).max(32).optional()}).strict(),
  ...(['pause','resume','stop','wake'] as const).map(action=>z.object({...common,action:z.literal(action),loopId:field,expectedRevision:z.number().int().positive().safe()}).strict()),
  z.object({...common, action:z.literal('activity')}).strict(),
  z.object({...common, action:z.literal('activity_cancel'), callId:z.string().uuid()}).strict(),
  z.object({...common, action:z.literal('consult_revoked'), leadOwnerId:field, leadAgentId:field, allowed:z.array(field).max(16)}).strict(),
  z.object({...common, action:z.literal('records'), refs:z.array(z.object({ownerAccountId:z.string().uuid(),agentId:field}).strict()).max(128)}).strict(),
]);
export type LoopCommand = z.infer<typeof input>;
/** The commands of the loop panel; the others of the union (activity, records) are answered by the same consumer. */
export type LoopOnlyCommand = Exclude<LoopCommand, {action:'activity'|'activity_cancel'|'records'|'consult_revoked'}>;
type Row = {id:string; body:string; expires:number; generation:number; state:string; reply:string|null};
/** Root-to-root transport only; receiving root must revalidate every identity and source. */
export class WorkbenchLoopTransport {
  readonly #db:Database;
  constructor(root:string) {
    const dir=join(root,'control');mkdirSync(dir,{recursive:true,mode:0o700});const path=join(dir,'workbench-loops-ipc.sqlite');
    this.#db=new Database(path,{create:true});try{chmodSync(path,0o600);}catch{/* best effort */}
    configureSqliteJournalMode(this.#db,{path});
    this.#db.exec("CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,body TEXT NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,generation INTEGER NOT NULL,reply TEXT)");
  }
  close(){this.#db.close();}
  enqueue(command:LoopCommand,now:number,expires:number):string {
    const data=input.parse(command);if (!Number.isSafeInteger(now)||!Number.isSafeInteger(expires)||expires<=now||expires-now>60000) throw Error('loop_ipc_invalid');
    const id=randomUUID();this.#db.query("INSERT INTO commands VALUES(?,?,?,'pending',0,NULL)").run(id,JSON.stringify(data),expires);return id;
  }
  claim(now:number):{id:string;generation:number;command:LoopCommand}|null {
    return this.#db.transaction(()=>{
      this.#db.query("DELETE FROM commands WHERE expires<?").run(now-60000);
      const row=this.#db.query<Row,[number]>("SELECT * FROM commands WHERE state='pending' AND expires>? ORDER BY rowid LIMIT 1").get(now);if(!row)return null;
      this.#db.query("UPDATE commands SET state='claimed',generation=generation+1 WHERE id=? AND state='pending'").run(row.id);
      return {id:row.id,generation:row.generation+1,command:input.parse(JSON.parse(row.body))};
    }).immediate();
  }
  cancel(id:string):void {this.#db.query("UPDATE commands SET state='cancelled',generation=generation+1 WHERE id=? AND state IN ('pending','claimed')").run(id);}
  valid(id:string,generation:number,now:number):boolean {return !!this.#db.query("SELECT 1 FROM commands WHERE id=? AND generation=? AND state='claimed' AND expires>?").get(id,generation,now);}
  finish(id:string,generation:number,value:unknown,now:number):boolean {
    const reply=JSON.stringify(value);if(reply===undefined||Buffer.byteLength(reply)>262144)throw Error('loop_ipc_response_invalid');
    return this.#db.query("UPDATE commands SET state='done',reply=? WHERE id=? AND generation=? AND state='claimed' AND expires>?").run(reply,id,generation,now).changes===1;
  }
  reply(id:string,now:number):unknown|null {const row=this.#db.query<Row,[string,number]>("SELECT * FROM commands WHERE id=? AND expires>? AND state='done'").get(id,now);return row?.reply ? JSON.parse(row.reply) : null;}
}

/** Bounded request/reply from the serve root. Logout or timeout invalidates a pending claim. */
export async function requestWorkbenchLoop(transport:WorkbenchLoopTransport, input:LoopCommand, isCurrent:()=>boolean, timeoutMs=10000):Promise<Record<string,unknown>> {
  const now=Date.now(), id=transport.enqueue(input,now,now+timeoutMs);
  try {
    for (;;) {
      if (!isCurrent()) throw Error('unauthorized');
      const value=transport.reply(id,Date.now());
      if (value !== null) {
        const reply=value as {result?:Record<string,unknown>;error?:{status:number;code:string;message:string}};
        if(reply.error) {const {AccountHttpError}=await import('../accounts/http.ts');throw new AccountHttpError(reply.error.status,reply.error.code,reply.error.message);}
        if(reply.result && typeof reply.result==='object') return reply.result;
        throw Error('loop_ipc_invalid_reply');
      }
      if(Date.now()>=now+timeoutMs) throw Error('loop_ipc_timeout');
      await Bun.sleep(25);
    }
  } finally {transport.cancel(id);}
}
