import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { MemoryLifecycleError, type MemoryActor } from "./memory-lifecycle.ts";
import { classifyRemember, decideActivation, type InstallationKind, type MemoryRole } from "./memory-policy.ts";

/**
 * Group memory commands (plan 2.10.2 M2-e, M3) and member settings (M2-c).
 * Only human senders reach this handler (dispatcher checks
 * humanTriggeredEvent). The sender's role comes from
 * installation_memory_stewards (M3); the one human of a direct chat is its
 * steward. A group without stewards leaves steward operations to the
 * operator (CLI or console).
 */

export interface MemoryCommandResult {
  handled: boolean;
  message: string;
  /** C5: entries quoted by the reply. */
  memoryRefs: string[];
}

const NOT_HANDLED: MemoryCommandResult = { handled: false, message: "", memoryRefs: [] };

const LANGUAGE: Record<string, "zh" | "en"> = { "中文": "zh", "英文": "en", "汉语": "zh", "英语": "en" };

const FORBIDDEN_REPLY = "这条记忆由管理人或操作者确认，普通成员不能撤下或恢复。可以请管理人或操作者处理。";
const PERSONAL_REPLY = "个人偏好不会在群里保存。可以用「设置我的回复语言 英文」这类指令设置回复语言。";

export function handleMemoryCommand(store: WorkspaceStore, input: {
  text: string;
  senderId: string;
  now: number;
  /** M3: the sender's memory role; defaults to an ordinary member. */
  role?: Exclude<MemoryRole, "operator">;
  installationKind?: InstallationKind;
  /** The inbox of this command; its retained message is the source of `记住：`. */
  inboxId?: string;
  /** M3: current stewards, to tell steward-confirmed entries from member-confirmed ones. */
  stewards?: ReadonlySet<string>;
}): MemoryCommandResult {
  const command = input.text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
  const memory = store.memory();
  const role = input.role ?? "member";
  const installationKind = input.installationKind ?? "group";
  const member: MemoryActor = { actorId: input.senderId, role, via: "group", ...(input.stewards === undefined ? {} : { stewards: input.stewards }) };

  if (/^查看群记忆$/u.test(command)) {
    const entries = memory.listVisible(input.now, ["active"]);
    const settings = memory.memberSettingsCount();
    const lines = entries.map(entry => `${entry.shortCode}：${entry.title}${entry.tier === "confirmed" ? "" : "（未经确认的观察）"}`);
    return {
      handled: true,
      memoryRefs: entries.map(entry => entry.candidateId),
      message: [
        entries.length === 0 ? "这个群目前没有生效的群记忆。" : `这个群目前有 ${entries.length} 条群记忆：\n${lines.join("\n")}`,
        `成员个人设置：${settings} 条（不显示内容）。`,
      ].join("\n"),
    };
  }

  const lifecycle = /^(撤销记忆|恢复记忆)\s+([A-Za-z2-7]{6})$/u.exec(command);
  if (lifecycle !== null) {
    const entry = memory.getByShortCode(lifecycle[2]!);
    if (entry === null || entry.scope !== "group") {
      return { handled: true, memoryRefs: [], message: "没有找到这条记忆。" };
    }
    try {
      if (lifecycle[1] === "撤销记忆") {
        const retired = memory.retire(entry.candidateId, member, input.now);
        return { handled: true, memoryRefs: [retired.candidateId], message: `已撤下“${retired.title}”，之后的回答不会再使用它。` };
      }
      const restored = memory.restore(entry.candidateId, member, input.now);
      return {
        handled: true,
        memoryRefs: [restored.candidateId],
        message: restored.status === "pending"
          ? `已恢复“${restored.title}”为待确认，请回复「确认沉淀 ${restored.shortCode}」。`
          : `已恢复“${restored.title}”。`,
      };
    } catch (error) {
      if (!(error instanceof MemoryLifecycleError)) throw error;
      // Before M5 there are no operation proposals: an unauthorized member is refused.
      if (error.code === "forbidden") return { handled: true, memoryRefs: [], message: FORBIDDEN_REPLY };
      if (error.code === "forgotten_cannot_restore") {
        return { handled: true, memoryRefs: [], message: "这条记忆已被遗忘，内容已删除，不能恢复。" };
      }
      return { handled: true, memoryRefs: [], message: "这条记忆当前的状态不能执行这个操作。" };
    }
  }

  const language = /^设置我的回复语言\s*(中文|英文|汉语|英语)$/u.exec(command);
  if (language !== null) {
    memory.setMemberSetting(input.senderId, "reply_language", LANGUAGE[language[1]!]!, member);
    return {
      handled: true,
      memoryRefs: [],
      message: `好的，之后我会用${language[1] === "英文" || language[1] === "英语" ? "英文" : "中文"}回复你。注意：群里其他人能从回复语言看出这项设置。发送「清除我的设置」可以随时删除。`,
    };
  }
  if (/^清除我的设置$/u.test(command)) {
    const removed = memory.clearMemberSettings(input.senderId, member);
    return { handled: true, memoryRefs: [], message: removed === 0 ? "你目前没有个人设置。" : "已清除你的个人设置。" };
  }

  // `记住：<内容>` (M3): member setting, refusal of personal content, or an
  // explicit_remember group entry decided by the activation matrix.
  const remember = /^记住[:：]\s*([\s\S]+)$/u.exec(command);
  if (remember !== null) {
    const body = remember[1]!.trim();
    const verdict = classifyRemember(body, installationKind);
    if (verdict.kind === "member_setting") {
      memory.setMemberSetting(input.senderId, verdict.key, verdict.value, { ...member, role: "member" });
      return {
        handled: true,
        memoryRefs: [],
        message: `已记为你的个人设置：用${verdict.value === "en" ? "英文" : "中文"}回复你。群里其他人能从回复语言看出这项设置。`,
      };
    }
    if (verdict.kind === "personal") return { handled: true, memoryRefs: [], message: PERSONAL_REPLY };
    return rememberGroup(store, input, member, body, verdict.kind === "uncertain");
  }
  return NOT_HANDLED;
}

function rememberGroup(
  store: WorkspaceStore,
  input: { senderId: string; now: number; inboxId?: string; installationKind?: InstallationKind },
  actor: MemoryActor,
  body: string,
  uncertain: boolean,
): MemoryCommandResult {
  const memory = store.memory();
  const sourceMessageId = input.inboxId === undefined ? null : store.inboundMessageId(input.inboxId);
  // Content the host rule cannot place is held for a steward even when a
  // steward sent it (plan M3 "判断不了时…进入 pending，由管理人确认").
  const decision = decideActivation({ source: "explicit_remember", scope: "group", proposerRole: uncertain ? "member" : actor.role });
  if (decision.outcome === "reject") return { handled: true, memoryRefs: [], message: PERSONAL_REPLY };
  const title = Array.from(body.replace(/\s+/gu, " ")).slice(0, 60).join("");
  const result = memory.create({
    origin: "explicit_remember",
    sourceRuntimeRunId: `remember:${input.inboxId ?? crypto.randomUUID()}`,
    // Display only; a remembered group rule reads as a convention.
    kind: "convention",
    installationKind: input.installationKind ?? "group",
    title,
    content: body,
    sourceMessageIds: sourceMessageId === null ? [] : [sourceMessageId],
    proposerActorId: input.senderId,
    // The command itself is the source: current epoch, and it must not be excluded.
    learning: { sourceForgetEpoch: memory.forgetEpoch(), requiredSourceMessageIds: sourceMessageId === null ? [] : [sourceMessageId] },
    ...(decision.outcome === "active" ? { activate: { tier: decision.tier, actor, use: decision.use } } : {}),
    createdAt: input.now,
  });
  if (result.outcome === "needs_restore") {
    return { handled: true, memoryRefs: [result.tombstonedCandidateId],
      message: `这段内容之前被拒绝或撤下过。如果确实要恢复，请回复「恢复记忆 ${result.shortCode ?? ""}」。` };
  }
  if (result.outcome === "suppressed") {
    return { handled: true, memoryRefs: [], message: "这条内容现在不能记下。" };
  }
  const entry = result.entry;
  if (entry.status === "active") {
    return { handled: true, memoryRefs: [entry.candidateId], message: `已记下“${entry.title}”，放入群档案（${entry.shortCode}）。` };
  }
  return {
    handled: true,
    memoryRefs: [entry.candidateId],
    message: uncertain
      ? `这条内容可能涉及个人信息，已记为待确认（${entry.shortCode}），需要管理人或操作者回复「确认沉淀 ${entry.shortCode}」。`
      : `已记为待确认（${entry.shortCode}），需要管理人或操作者回复「确认沉淀 ${entry.shortCode}」后生效。`,
  };
}

/** M2-c fixed template: the only member-specific text a group run may see. */
export function memberSettingsInstruction(store: WorkspaceStore, senderId: string): string | null {
  const settings = store.memory().memberSettings(senderId);
  if (settings["reply_language"] === undefined) return null;
  return `MEMORY_PROFILE\n对当前发送者使用${settings["reply_language"] === "en" ? "英文" : "中文"}回复。`;
}
