import type { FeatureFormDefinition } from "../../ui/feature-form.ts";
import { connectionBody, connectionFields, parseConnectionMutation, validateConnection, type Connection, type Provider } from "./model.ts";

type PersistConnection = (path: string, body: Record<string, unknown>, method: "POST" | "PATCH", parse: (value: unknown) => Connection) => Promise<unknown>;

/** The resource page uses the same form contract for creating and editing connections. */
export function connectionEditorDefinition({ provider, item, name = "", hasWorkbench }: {
  provider: Provider; item?: Connection | undefined; name?: string; hasWorkbench: () => boolean;
}, persist: PersistConnection): FeatureFormDefinition {
  return {
    id: "connection", title: item ? "连接设置" : "接入连接", fields: connectionFields(provider, !!item),
    initial: item ? { ...item, defaultAgentId: item.defaultAgentId ?? "", streamingCardTemplateId: item.streamingCardTemplateId ?? "", codingCardTemplateId: item.codingCardTemplateId ?? "", reactionEmoji: item.reactionEmoji ?? "" } as unknown as Record<string, string | boolean> : { displayName: name }, saveLabel: "保存连接",
    validate: v => !item && provider === "workbench" && hasWorkbench() ? "工作台为单例，已有连接请使用设置。" : validateConnection(provider, v),
    submit: v => persist(item ? "/channels/" + encodeURIComponent(item.connectionId) : "/channels", connectionBody(provider, v, item), item ? "PATCH" : "POST", value => parseConnectionMutation(value, { provider, ...(item ? { connectionId: item.connectionId, revision: item.revision } : {}), fields: { displayName: String(v.displayName).trim() } })),
  };
}
