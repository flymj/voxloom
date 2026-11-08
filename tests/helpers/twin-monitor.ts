import { Database } from "bun:sqlite";
import { SCHEMA_V35 } from "../../src/accounts/personal-tools/control-store.ts";
import { migrateTwins35To36, migrateTwins36To37, migrateTwins37To38 } from "../../src/accounts/personal-tools/digital-twin/multi-migration.ts";
import { TwinInstances } from "../../src/accounts/personal-tools/digital-twin/instances.ts";
import type { TwinMessage } from "../../src/accounts/personal-tools/digital-twin/admission.ts";

const owner = "11111111-1111-4111-8111-111111111111";

export function monitorFixture(ownerAccountId = owner) {
  const db = new Database(":memory:");
  db.exec(SCHEMA_V35);
  db.transaction(() => { migrateTwins35To36(db); migrateTwins36To37(db); migrateTwins37To38(db); }).immediate();
  const instances = new TwinInstances(db, () => true);
  const identity = { ownerAccountId, organizationId: "org", subjectId: "subject", generation: 1 };
  const instance = instances.create(ownerAccountId, { name: "Monitor", agentId: "agent", identity, defaultAliases: ["helper"] });
  const [candidate] = instances.saveCandidates(ownerAccountId, instance.id, [{ conversationId: "room", name: "Release" }], 1_000);
  const [selected] = instances.selectGroups(ownerAccountId, instance.id, [candidate!.id], 1_001);
  const group = instances.updateGroupRouting(ownerAccountId, instance.id, selected!.id, 1, {
    instructions: "关注事故和发布", monitorEnabled: true, monitorAction: "prompt",
  });
  db.query("UPDATE twin_instances SET enabled=1 WHERE id=?").run(instance.id);
  db.query("UPDATE twin_groups SET enabled=1,host_execution_authorized=1 WHERE id=?").run(group.id);
  const event: TwinMessage = { type: "message", conversationId: "room", messageId: "message-1", senderId: "member", senderName: "Member", text: "发布 v1 出事故了" };
  db.query("INSERT INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)")
    .run(instance.id, JSON.stringify(identity), "room", event.messageId, JSON.stringify(event), "");
  return {
    db, instances, instance, group, identity, event,
    close() { db.close(); },
  };
}

export const actEvaluator = { evaluate: async () => ({ decision: "act" as const, reason: "release incident" }) };
export const ignoreEvaluator = { evaluate: async () => ({ decision: "ignore" as const, reason: "ordinary discussion" }) };
