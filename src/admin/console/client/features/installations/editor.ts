import { featureOn } from "../../core/features.ts";
import type { FeatureFormDefinition, FormField, FormValues } from "../../ui/feature-form.ts";
import { bindingBody, parseInstallationMutation, pinVersions, type Agent, type Conversation, type Installation } from "./model.ts";

type PersistInstallation = (path: string, body: Record<string, unknown>, parse: (value: unknown) => Installation, values: FormValues) => Promise<unknown>;
interface InstallationEditorOptions {
  agents: Agent[] | (() => Agent[]); item?: Installation | undefined; preselect?: Conversation | undefined;
  conversations: () => Conversation[]; installations: () => Installation[];
}

/** Bind and rebind share a form that validates against the resource page’s live lists. */
export function installationEditorDefinition({ agents, item, preselect, conversations, installations }: InstallationEditorOptions, persist: PersistInstallation) {
  const readAgents = typeof agents === "function" ? agents : () => agents;
  const candidates = readAgents().filter(a => a.enabled && a.kind === "local");
  const pinChoices = (agentId: string): Array<[string, string]> => pinVersions(candidates.find(a => a.agentId === agentId), item).map(revision => [String(revision), `${revision}${revision === candidates.find(a => a.agentId === agentId)?.revision ? "（当前修订）" : "（原固定修订）"}`]);
  const pins = pinChoices(item?.agentId ?? "");
  const connectionIds = [...new Set(conversations().map(c => c.connectionId))];
  const unboundIn = (connectionId: string) => conversations().filter(c => c.connectionId === connectionId && !installations().some(i => i.connectionId === c.connectionId && i.conversationId === c.conversationId));
  const fields: FormField[] = [
    ...(!item ? [{ key: "connectionId", label: "连接", kind: "select" as const, required: true, options: [["", "请选择连接"], ...connectionIds.map(id => [id, id])] as Array<[string, string]> }, { key: "conversationId", label: "会话", kind: "select" as const, required: true, options: (preselect ? [["", "请选择会话"], ...unboundIn(preselect.connectionId).map(c => [c.conversationId, c.displayName] as [string, string])] : [["", "请先选择连接"]]) as Array<[string, string]> }] : []),
    { key: "agentId", label: "Agent", required: true, kind: "select", options: [["", "请选择 Agent"], ...candidates.map(a => [a.agentId, a.displayName] as [string, string])] },
    { key: "agentRevisionPolicy", label: "Agent 修订策略", fold: "advanced", kind: "select", options: [["follow_latest", "跟随最新"], ["pinned", "固定修订"]] },
    { key: "pinnedAgentRevision", label: "固定版本", fold: "advanced", kind: "select", options: pins, hint: "仅固定修订时生效；保留原版本，升级须显式选择当前修订。" },
    // R13: the dream time belongs to the `group-memory` feature; without it the field is not offered (the stored value stays).
    ...(featureOn("group-memory") ? [{ key: "dreamTimeOverride", label: "梦境时刻覆盖", fold: "advanced" as const, hint: "留空继承；none 关闭；HH:mm 覆盖。回复模式和网页访问另行设置。" }] : []),
  ];
  const initial = { connectionId: preselect?.connectionId ?? "", conversationId: preselect?.conversationId ?? "", agentId: item?.agentId ?? "", agentRevisionPolicy: item?.agentRevisionPolicy ?? "follow_latest", pinnedAgentRevision: pins[0]?.[0] ?? "", dreamTimeOverride: item?.dreamTimeOverride ?? "" };
  const definition: FeatureFormDefinition = {
    id: "installation", title: item ? "更换绑定" : "绑定新会话", fields, initial, saveLabel: "保存绑定",
    // R9: revision policy and the dream time are low-frequency operator settings; the agent stays at the top.
    folds: { advanced: { title: "高级", summary: v => [v.agentRevisionPolicy === "pinned" ? "固定修订" : "跟随最新", ...(featureOn("group-memory") && String(v.dreamTimeOverride ?? "").trim() ? ["梦境 " + String(v.dreamTimeOverride).trim()] : [])].join(" · ") } },
    validate: v => {
      if (!item && (!conversations().some(c => c.connectionId === v.connectionId && c.conversationId === v.conversationId) || installations().some(i => i.connectionId === v.connectionId && i.conversationId === v.conversationId))) return "请选择尚未绑定的已发现会话；已有绑定请更换绑定。";
      try { bindingBody(v, readAgents(), item); return null; } catch (error) { return (error as Error).message; }
    },
    submit: v => {
      const body = bindingBody(v, readAgents(), item), { expectedRevision: _revision, ...fields } = body;
      return persist(item ? "/installations/" + encodeURIComponent(item.installationId) + "/rebind" : "/installations/bind", body, value => parseInstallationMutation(value, { ...(item ? { installationId: item.installationId, revision: item.revision } : {}), connectionId: item?.connectionId ?? String(v.connectionId), conversationId: item?.conversationId ?? String(v.conversationId), fields }), v);
    },
  };
  return { ...definition, pinChoices, unboundIn };
}
