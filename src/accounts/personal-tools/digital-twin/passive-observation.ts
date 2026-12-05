// A pure observer has no route to a task. DWS authorizes reading the chosen
// conversation; no personal working directory or shared tool is needed.
import type {Database} from "bun:sqlite";
export function mayReadTwinContext(group: {hostExecutionAuthorized: boolean; defaultReceiver: boolean; triggerAliases: readonly string[]; monitorEnabled: boolean}): boolean {
  return group.hostExecutionAuthorized || (!group.defaultReceiver && !group.monitorEnabled && group.triggerAliases.length === 0);
}
/** Same predicate for persisted bindings, with g=twin_groups and i=twin_instances.
 * Pre-monitor schemas do not have monitor_enabled. This expression is used ONLY
 * by history/context readers; never use it to admit, evaluate, approve, or send. */
export function twinContextReadSql(db: Database): string {
  const monitor = db.query<{name:string},[]>("PRAGMA table_info(twin_groups)").all().some(c=>c.name==="monitor_enabled") ? "g.monitor_enabled=0" : "1=1";
  return `(g.host_execution_authorized=1 OR (g.default_receiver=0 AND ${monitor} AND json_array_length(COALESCE(g.alias_override_json,i.default_aliases_json))=0))`;
}
