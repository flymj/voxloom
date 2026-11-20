import type { RunPluginSnapshot } from "./plugin-snapshots.ts";
/** Credential-free host knowledge, never an execution grant or caller-selected account. */
import { z } from "zod";
import { CONNECTED_ACCOUNT_SKILLS } from "../../skills/connected-account-skills.ts";
import { listPersonalActions } from "./actions.ts";
import type { PersonalAccountView } from "./model.ts";

export const connectedAccountAwarenessSchema = z.object({
  rehearsal: z.boolean(),
  services: z.array(z.object({
    provider: z.enum(["a1", "dws", "github"]),
    connection: z.enum(["not_connected", "connected", "expired", "revoking", "unsupported"]),
    capabilities: z.array(z.object({ id: z.enum(["a1", "acode", "dws", "github"]), ready: z.boolean() }).strict()).max(4),
    runtime_ready: z.boolean().nullable(),
    native_cli: z.enum(["a1", "dws", "gh"]).nullable(),
    personal_actions: z.array(z.string().max(80)).max(64),
    skill: z.object({ name: z.string().max(100), reference: z.string().max(100) }).strict(),
  }).strict()).max(3),
}).strict();
export type ConnectedAccountAwareness = z.output<typeof connectedAccountAwarenessSchema>;

export function connectedAccountAwareness(input: {
  accounts: readonly PersonalAccountView[];
  snapshot?: RunPluginSnapshot | null;
  nativeBridge: boolean;
  /** The effective policy already captured for this run, including legacy-wrapper stripping. */
  allowedActionIds: readonly string[];
  rehearsal?: boolean;
}): ConnectedAccountAwareness {
  const actions = listPersonalActions();
  return {
    rehearsal: input.rehearsal === true,
    services: CONNECTED_ACCOUNT_SKILLS.filter(d=>input.snapshot?.entries.some(e=>e.ref.pluginId===d.provider)).map(descriptor => {
      const entry=input.snapshot!.entries.find(e=>e.ref.pluginId===descriptor.provider)!;
      const current = input.accounts.find(row => row.provider === descriptor.provider);
      const account=current?.generation===entry.accountGeneration?current:undefined;
      const connection = account?.state ?? "not_connected";
      const capabilities = descriptor.capabilityIds.map(id => ({ id,
        ready: connection === "connected" && account?.capabilities.some(row => row.id === id && row.ready) === true,
      }));
      const runtimeReady = account?.runtime?.ready ?? null;
      const ready = input.rehearsal !== true && connection === "connected" && runtimeReady !== false;
      return {
        provider: descriptor.provider, connection, capabilities, runtime_ready: runtimeReady,
        native_cli: ready && input.nativeBridge && runtimeReady === true && capabilities.some(row => row.ready) ? descriptor.cli : null,
        personal_actions: ready ? actions.filter(action => action.provider === descriptor.provider
          && input.allowedActionIds.includes(action.actionId)
          && capabilities.some(row => row.id === action.requiredCapability && row.ready)).map(action => action.actionId) : [],
        skill: { name: `${descriptor.provider}:usage`, reference: "SKILL.md" },
      };
    }),
  };
}

/** `delegation` (a group-shared account run) replaces the shared-Agent note with who the run is for. */
export function connectedAccountContext(
  snapshot: ConnectedAccountAwareness,
  delegation?: string,
  options?: { hostEnv?: boolean },
): string {
  if (options?.hostEnv === true) {
    return [
      "本轮账号与服务（host-env）",
      JSON.stringify(snapshot),
      delegation === undefined
        ? "当前处于本机宿主环境直接共享模式（--host-env）：shell（run_command）直接继承用户的 PATH、HOME、代理与本机认证状态，无需通过 connect_account 或 VoxLoom Console 绑定个人账号即可直接使用本机已安装的 CLI（如 dws、a1、gh、glab、gerrit）。"
        : `以上是宿主按本次任务的运行账号生成的状态快照；${delegation}`,
      "空 services 或 native_cli=null 仅代表未使用 VoxLoom 托管插件代理，不代表本机 CLI 不可用。涉及已安装工具的语法参考时，可通过 skill.load 加载本轮准备好的 `<id>:usage`（如 dws:usage、github:usage、a1:usage）中的 SKILL.md，然后直接在 shell 中执行真实命令；若工具提示未登录，再告知用户执行对应 CLI 的原生登录命令。",
    ].join("\n");
  }
  return [
    "本轮账号与服务",
    JSON.stringify(snapshot),
    delegation === undefined
      ? "以上是宿主按本次任务发起人生成的状态快照；使用共享 Agent 也不会切换到其所有者的账号。快照不是操作授权。涉及相应服务时加载 skill.name 及其 reference 用法说明；已安装且本轮准备完成的说明无需连接账号也可以读取。"
      : `以上是宿主按本次任务的运行账号生成的状态快照；${delegation}快照不是操作授权。涉及相应服务时加载 skill.name 及其 reference 用法说明；已安装且本轮准备完成的说明无需连接账号也可以读取。`,
    "native_cli 非空才表示本轮已接入该原生 CLI；personal_actions 只列本轮策略内且当前就绪的固定 personal_tools 动作，不能扩展为整个平台的权限。null 或空列表表示本轮没有对应可用入口；不能换用脚本、其他账号或未授权通道绕过。",
    "空 services/plugins 仅表示本轮未提供入口，不证明账号未连接。personal_provider_unavailable 表示旧动作没有执行实现，应使用本轮已授权的插件命令；personal_shared_scope_required 表示本群共享权限或入口不足；personal_authority_changed 表示运行授权已变化；personal_call_redacted 只表示细节被隐藏，不能推断登录过期或要求重新连接。",
    "账号可能过期、断开或撤销；agent_self.describe 可刷新状态，personal_tools.readiness 可检查固定动作，最终以每次工具执行的实时校验和回执为准。rehearsal=true 时只是演练，不代表真实服务操作。",
  ].join("\n");
}
