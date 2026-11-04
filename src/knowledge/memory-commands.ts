import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { MemoryAction, MemoryActionKind } from "./memory-actions.ts";
import { humanActor, MemoryLifecycleError, type MemoryActor } from "./memory-lifecycle.ts";
import { classifyRemember, decideActivation, type InstallationKind, type MemoryGovernance, type MemoryRole } from "./memory-policy.ts";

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
const PERMISSION_REPLY = "授权、权限或凭证类的内容不会被记住，授权需要在当下明确给出。";
const PERSONAL_REPLY = "个人偏好不会在群里保存。可以用「设置我的回复语言 英文」这类指令设置回复语言。";

export function handleMemoryCommand(store: WorkspaceStore, input: {
  text: string;
  senderId: string;
  now: number;
  /** M3: the sender's memory role; defaults to an ordinary member. */
  role?: Exclude<MemoryRole, "operator">;
  installationKind?: InstallationKind;
  /**
   * Governance of the store; defaults to what the store itself says (a personal
   * memory scope marker means "personal"). In personal governance the sender is
   * taken as the owner when `role` is "steward" (the wiring passes it for the
   * verified owner).
   */
  governance?: MemoryGovernance;
  /** The inbox of this command; its retained message is the source of `记住：`. */
  inboxId?: string;
  /** M3: current stewards, to tell steward-confirmed entries from member-confirmed ones. */
  stewards?: ReadonlySet<string>;
}): MemoryCommandResult {
  const command = input.text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
  const memory = store.memory();
  const role = input.role ?? "member";
  const governance: MemoryGovernance = input.governance ?? store.memoryScopeKind();
  const installationKind = governance === "personal" ? "direct" : input.installationKind ?? "group";
  const member: MemoryActor = { actorId: input.senderId, role, via: "group", ...(input.stewards === undefined ? {} : { stewards: input.stewards }) };

  const personalStore = governance === "personal";
  if (personalStore ? /^查看(个人|群)?记忆$/u.test(command) : /^查看群记忆$/u.test(command)) {
    const entries = memory.listVisible(input.now, ["active"]);
    const settings = memory.memberSettingsCount();
    const lines = entries.map(entry => `${entry.shortCode}：${entry.title}${entry.tier === "confirmed" ? "" : "（未经确认的观察）"}`);
    return {
      handled: true,
      memoryRefs: entries.map(entry => entry.candidateId),
      message: [
        personalStore
          ? entries.length === 0 ? "你目前没有生效的个人记忆。" : `你目前有 ${entries.length} 条个人记忆：\n${lines.join("\n")}`
          : entries.length === 0 ? "这个群目前没有生效的群记忆。" : `这个群目前有 ${entries.length} 条群记忆：\n${lines.join("\n")}`,
        ...(personalStore && settings === 0 ? [] : [`成员个人设置：${settings} 条（不显示内容）。`]),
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
      // M5: without the authority to act, the request becomes an operation
      // proposal for a steward or the operator; proposing grants nothing.
      if (error.code === "forbidden") {
        return proposeFor(store, lifecycle[1] === "撤销记忆" ? "retire" : "restore", [entry.candidateId], input.senderId, input.now);
      }
      if (error.code === "forgotten_cannot_restore") {
        return { handled: true, memoryRefs: [], message: "这条记忆已被遗忘，内容已删除，不能恢复。" };
      }
      return { handled: true, memoryRefs: [], message: "这条记忆当前的状态不能执行这个操作。" };
    }
  }

  const supersede = /^取代记忆\s+([A-Za-z2-7]{6})\s+([A-Za-z2-7]{6})$/u.exec(command);
  if (supersede !== null) {
    const old = memory.getByShortCode(supersede[1]!.toUpperCase());
    const replacement = memory.getByShortCode(supersede[2]!.toUpperCase());
    if (old === null || replacement === null || old.scope !== "group" || replacement.scope !== "group") {
      return { handled: true, memoryRefs: [], message: "没有找到这条记忆。" };
    }
    if (old.status !== "active" || replacement.status !== "pending") {
      return { handled: true, memoryRefs: [], message: "取代需要一条生效中的记忆和一条待确认的新记忆：「取代记忆 旧短码 新短码」。" };
    }
    const allowed = memory.authorizationFor("supersede", old.candidateId, member).allowed &&
      memory.authorizationFor("supersede", replacement.candidateId, member).allowed;
    if (!allowed) return proposeFor(store, "supersede", [old.candidateId, replacement.candidateId], input.senderId, input.now);
    try {
      const result = memory.supersedeWith(old.candidateId, replacement.candidateId, member, input.now);
      return { handled: true, memoryRefs: [result.old.candidateId, result.entry.candidateId],
        message: `已用 ${result.entry.shortCode} 取代 ${result.old.shortCode}，之后的回答使用新的这条。` };
    } catch (error) {
      if (!(error instanceof MemoryLifecycleError)) throw error;
      return { handled: true, memoryRefs: [], message: "这两条记忆当前的状态不能执行取代。" };
    }
  }

  const decide = /^(确认提议|驳回提议)\s+([A-Za-z2-7]{6})$/u.exec(command);
  if (decide !== null) {
    const actions = store.memoryActions();
    const action = actions.getByShortCode(decide[2]!.toUpperCase());
    if (action === null) return { handled: true, memoryRefs: [], message: "没有找到这条提议。" };
    const codes = targetCodes(store, action);
    if (decide[1] === "驳回提议") {
      const result = actions.reject(action.actionId, member, input.now);
      return { handled: true, memoryRefs: [], message: result.outcome === "rejected" ? `已驳回提议 ${action.shortCode}，记忆没有变化。`
        : result.outcome === "forbidden" ? "只有提议人，或有权限执行这条提议的管理人或操作者，才能驳回它。" : "这条提议已经处理过了。" };
    }
    const outcome = actions.confirm(action.actionId, member, input.now);
    if (outcome.outcome === "applied") {
      return { handled: true, memoryRefs: action.targets.map(target => target.candidate_id), message: `已执行提议 ${action.shortCode}（${ACTION_WORD[action.action]} ${codes}）。` };
    }
    if (outcome.outcome === "stale") return { handled: true, memoryRefs: [], message: `提议 ${action.shortCode} 涉及的记忆已经变化，提议已失效，需要时请重新提出。` };
    if (outcome.outcome === "forbidden") return { handled: true, memoryRefs: [], message: `你没有权限执行提议 ${action.shortCode}，需要管理人或操作者确认。` };
    return { handled: true, memoryRefs: [], message: "这条提议已经处理过了。" };
  }

  if (/^查看记忆提议$/u.test(command)) {
    const pending = store.memoryActions().list("pending");
    return { handled: true, memoryRefs: [], message: pending.length === 0 ? "目前没有待处理的记忆提议。"
      : `待处理的记忆提议：\n${pending.map(action => `${action.shortCode}：${ACTION_WORD[action.action]} ${targetCodes(store, action)}`).join("\n")}\n管理人或操作者可以回复「确认提议 短码」或「驳回提议 短码」。` };
  }

  const language = /^设置我的回复语言\s*(中文|英文|汉语|英语)$/u.exec(command);
  if (language !== null) {
    memory.setMemberSetting(input.senderId, "reply_language", LANGUAGE[language[1]!]!, member);
    return {
      handled: true,
      memoryRefs: [],
      message: `好的，之后我会用${language[1] === "英文" || language[1] === "英语" ? "英文" : "中文"}回复你。${personalStore ? "" : "注意：群里其他人能从回复语言看出这项设置。"}发送「清除我的设置」可以随时删除。`,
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
    const verdict = classifyRemember(body, installationKind, governance);
    if (verdict.kind === "member_setting") {
      memory.setMemberSetting(input.senderId, verdict.key, verdict.value, { ...member, role: "member" });
      return {
        handled: true,
        memoryRefs: [],
        message: `已记为你的个人设置：用${verdict.value === "en" ? "英文" : "中文"}回复你。${personalStore ? "" : "群里其他人能从回复语言看出这项设置。"}`,
      };
    }
    if (verdict.kind === "personal") return { handled: true, memoryRefs: [], message: PERSONAL_REPLY };
    return rememberGroup(store, { ...input, installationKind, governance }, member, body, verdict.kind === "uncertain" ? verdict.reason : null);
  }
  return NOT_HANDLED;
}

const ACTION_WORD: Record<MemoryActionKind, string> = { retire: "撤下", supersede: "取代", restore: "恢复" };

/** Short codes only (the proposal table and its replies never carry entry text). */
function targetCodes(store: WorkspaceStore, action: MemoryAction): string {
  return action.targets.map(target => store.memory().get(target.candidate_id)?.shortCode ?? "?").join(" ");
}

function proposeFor(store: WorkspaceStore, kind: MemoryActionKind, candidateIds: string[], senderId: string, now: number): MemoryCommandResult {
  try {
    const { action } = store.memoryActions().propose({ action: kind, candidateIds, proposerActorId: senderId, source: "member", now });
    return {
      handled: true,
      memoryRefs: [],
      message: `你没有权限直接${ACTION_WORD[kind]}这条记忆，已记下提议 ${action.shortCode}（${ACTION_WORD[kind]} ${targetCodes(store, action)}）。需要管理人或操作者回复「确认提议 ${action.shortCode}」后生效。`,
    };
  } catch (error) {
    if (!(error instanceof MemoryLifecycleError)) throw error;
    return { handled: true, memoryRefs: [], message: FORBIDDEN_REPLY };
  }
}

const SECRET_REPLY = "内容像是密钥或令牌，未保存。";

function rememberGroup(
  store: WorkspaceStore,
  input: { senderId: string; now: number; inboxId?: string; installationKind?: InstallationKind; governance?: MemoryGovernance },
  actor: MemoryActor,
  body: string,
  /** Why the host rule holds it for a steward; null when it is a recognized group rule. */
  uncertain: "person" | "unrecognized" | null,
): MemoryCommandResult {
  const memory = store.memory();
  const sourceMessageId = input.inboxId === undefined ? null : store.inboundMessageId(input.inboxId);
  // Content the host rule cannot place is held for a steward even when a
  // steward sent it (plan M3 "判断不了时…进入 pending，由管理人确认"; owner
  // Option A: only a recognized group rule goes through directly).
  const personal = input.governance === "personal";
  const decision = decideActivation({
    source: "explicit_remember", scope: "group", proposerRole: uncertain !== null ? "member" : humanActor(actor).role,
    ...(personal ? { governance: "personal" as const, isOwner: actor.role !== "member", body } : {}),
  });
  if (decision.outcome === "reject") {
    return { handled: true, memoryRefs: [], message: decision.reason === "permission" || personal ? PERMISSION_REPLY : PERSONAL_REPLY };
  }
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
    return { handled: true, memoryRefs: [], message: result.reason === "secret_detected" ? SECRET_REPLY : "这条内容现在不能记下。" };
  }
  const entry = result.entry;
  if (entry.status === "active") {
    return { handled: true, memoryRefs: [entry.candidateId], message: personal
      ? `已记下“${entry.title}”，放入你的个人记忆（${entry.shortCode}）。`
      : `已记下“${entry.title}”，放入群档案（${entry.shortCode}）。` };
  }
  return {
    handled: true,
    memoryRefs: [entry.candidateId],
    message: uncertain === "person"
      ? `这条内容可能涉及个人信息，已记为待确认（${entry.shortCode}），需要管理人或操作者回复「确认沉淀 ${entry.shortCode}」。`
      : uncertain === "unrecognized" && actor.role !== "member"
      ? `无法确认这是群里的规则，已记为待确认（${entry.shortCode}），管理人或操作者回复「确认沉淀 ${entry.shortCode}」后才会进入群档案。`
      : `已记为待确认（${entry.shortCode}），需要管理人或操作者回复「确认沉淀 ${entry.shortCode}」后生效。`,
  };
}

/** M2-c fixed template: the only member-specific text a group run may see. */
export function memberSettingsInstruction(store: WorkspaceStore, senderId: string): string | null {
  const settings = store.memory().memberSettings(senderId);
  if (settings["reply_language"] === undefined) return null;
  return `MEMORY_PROFILE\n对当前发送者使用${settings["reply_language"] === "en" ? "英文" : "中文"}回复。`;
}
