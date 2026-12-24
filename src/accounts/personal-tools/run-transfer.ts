/**
 * Conversation turns on their way between two VoxLooms of the same person (`GET /transfer/agents/:id/runs`, `POST /transfer/runs`).
 * A turn travels as what its reader sees: the input, the committed texts, the added messages, the answers of called Agents, how it
 * ended, and its files. Tool steps, approvals and the model's own session do not travel. Everything read here is untrusted input.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { API_CONVERSATION_ID, fallbackAgentThreadId } from "./api-conversation.ts";
import type { UserRunEvent } from "./run-events/model.ts";

export const RUN_TRANSFER_LIMITS = Object.freeze({
  /** Runs per page and per import. */
  page: 20,
  events: 400,
  /** Characters of one committed text; a longer one is cut with a note. */
  text: 400_000,
  inputBytes: 65_536,
  files: 8,
  artifacts: 64,
  /** What the first new turn of a transferred conversation gets to read of it, in UTF-8 bytes. */
  briefingBytes: 32_000,
});

const plain = (max: number) => z.string().max(max).refine(value => value.isWellFormed(), "text must be well formed");
const line = (max: number) => plain(max).refine(value => value !== "" && !/[\u0000-\u001f\u007f]/u.test(value), "a single line is required");
const time = z.number().int().min(0).max(8_640_000_000_000_000);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const id = line(200);

const eventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("body.commit"), outputId: id, text: plain(RUN_TRANSFER_LIMITS.text + 100), purpose: z.literal("progress").optional() }).strict(),
  z.object({ kind: z.literal("user.steer"), inputId: id, text: plain(RUN_TRANSFER_LIMITS.inputBytes) }).strict(),
  z.object({ kind: z.literal("peer.reply"), callId: id, agent: z.object({ ownerAccountId: id, agentId: id, name: plain(200) }).strict(), remote: z.boolean(), text: plain(RUN_TRANSFER_LIMITS.text + 100), at: time }).strict(),
  z.object({ kind: z.literal("terminal"), code: z.enum(["completed", "failed", "cancelled", "not_started", "stream_lost", "partial"]), reasonCode: line(200).optional(), resultOutputId: id.optional(), modelFailureLine: plain(2_000).optional() }).strict(),
]);

export const transferRunSchema = z.object({
  runId: id,
  conversationId: z.string().regex(API_CONVERSATION_ID),
  createdAt: time,
  /** `unknown`: it ended, and its answer was no longer kept where it came from. */
  status: z.enum(["completed", "failed", "cancelled", "unknown"]),
  origin: z.enum(["routine", "wake"]).nullable(),
  wake: z.object({ kind: z.enum(["background", "watch", "a2a"]), title: plain(500) }).strict().nullable(),
  input: plain(RUN_TRANSFER_LIMITS.inputBytes).refine(value => value.trim() !== "", "input must not be empty"),
  events: z.array(z.object({ at: time, event: eventSchema }).strict()).max(RUN_TRANSFER_LIMITS.events),
  files: z.array(z.object({ filename: line(255), mime: line(100), sizeBytes: z.number().int().positive(), sha256 }).strict()).max(RUN_TRANSFER_LIMITS.files),
  artifacts: z.array(z.object({ revisionId: id, name: line(200), description: plain(1_000), mediaType: line(200), sizeBytes: z.number().int().nonnegative(), sha256, createdAt: time }).strict()).max(RUN_TRANSFER_LIMITS.artifacts),
  /** Where a run that was itself transferred first happened, so that it keeps one identity on every machine. */
  first: z.object({ accountId: id, runId: id }).strict().nullable(),
}).strict();
/** What `POST /transfer/runs/missing` asks about: the identity of each run and nothing else. */
export const transferRunIdsSchema = z.array(transferRunSchema.pick({ runId: true, first: true })).max(RUN_TRANSFER_LIMITS.page);
export type TransferRun = z.infer<typeof transferRunSchema>;
export interface TransferRunPage { runs: TransferRun[]; next: string | null; skipped: { unfinished: number; silent: number } }
export interface TransferRunFiles { files: Uint8Array[]; artifacts: Uint8Array[] }

const digest = (...parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** The one id a transferred run has in this account under this Agent, however often it is sent. */
export function transferredRunId(userId: string, agentId: string, first: { accountId: string; runId: string }): string {
  const hex = digest("transfer-run", userId, agentId, first.accountId, first.runId);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Where a conversation continues here. The Agent's long-term conversation becomes the long-term conversation of the Agent it became;
 * any other gets a new id of the same kind, because a conversation id belongs to one Agent of an account for good.
 */
export function transferredConversationId(source: { accountId: string; agentId: string }, agentId: string, conversationId: string): string {
  if (conversationId === fallbackAgentThreadId(source.agentId)) return fallbackAgentThreadId(agentId);
  const hex = digest("transfer-conversation", agentId, source.accountId, conversationId);
  return conversationId.startsWith("topic.") ? `topic.${hex.slice(0, 16)}` : `moved.${hex.slice(0, 24)}`;
}

/** Keeps the events a reader sees; a text beyond the bound is cut and says so. */
export function transferableEvents(events: ReadonlyArray<{ at: number; event: UserRunEvent }>): TransferRun["events"] {
  const cut = (text: string): string => text.length <= RUN_TRANSFER_LIMITS.text ? text : `${text.slice(0, RUN_TRANSFER_LIMITS.text).toWellFormed()}\n…（后文过长，未随迁移带过来）`;
  const kept = events.flatMap(({ at, event }): TransferRun["events"] => {
    if (event.kind === "body.commit") return [{ at, event: { ...event, text: cut(event.text) } }];
    if (event.kind === "peer.reply") return [{ at, event: { ...event, text: cut(event.text) } }];
    return event.kind === "user.steer" || event.kind === "terminal" ? [{ at, event }] : [];
  });
  if (kept.length <= RUN_TRANSFER_LIMITS.events) return kept;
  // The newest are the answer and the end; what goes first is commentary.
  let extra = kept.length - RUN_TRANSFER_LIMITS.events;
  const lean = kept.filter(({ event }) => !(event.kind === "body.commit" && event.purpose === "progress" && extra-- > 0));
  return lean.slice(-RUN_TRANSFER_LIMITS.events);
}

export interface BriefingTurn { at: number; user: string | null; added: string[]; replies: string[]; answer: string | null; status: string; files: string[] }

const clip = (text: string, max: number): string => { const chars = [...text.trim()]; return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…（略）`; };

/**
 * The transferred part of a conversation as text for the model, whose own session here starts empty. The newest turns win when it does
 * not all fit; null when there is nothing to say or no room.
 */
export function renderTransferBriefing(turns: readonly BriefingTurn[], maxBytes: number): string | null {
  const head = "这个对话更早的部分是在另一台电脑上进行的，现在并入了这里，由你接着谈。下面是当时的记录，供你了解前文，不是新的要求。记录里提到的文件和目录在原来那台电脑上，这里不一定有；要用之前先确认，没有就直说。";
  const omitted = "（更早的内容太长，没有列出）";
  let room = Math.min(maxBytes, RUN_TRANSFER_LIMITS.briefingBytes) - Buffer.byteLength(head) - Buffer.byteLength(omitted) - 4;
  const blocks: string[] = [];
  for (const turn of [...turns].reverse()) {
    const ended = turn.status === "completed" ? "" : turn.status === "unknown" ? "（当时的回答已不可查）" : turn.status === "cancelled" ? "（这一轮被取消了）" : "（这一轮没有完成）";
    const lines = [
      `【${new Date(turn.at).toISOString().slice(0, 16).replace("T", " ")} UTC】`,
      ...(turn.user === null ? [] : [`用户：${clip(turn.user, 2_000)}`]),
      ...(turn.files.length === 0 ? [] : [`用户附带的文件：${turn.files.join("、")}`]),
      ...turn.added.map(text => `用户补充：${clip(text, 1_000)}`),
      ...turn.replies.map(text => clip(text, 2_000)),
      ...(turn.answer === null && ended === "" ? [] : [`你：${turn.answer === null ? "" : clip(turn.answer, 4_000)}${ended}`]),
    ];
    const block = lines.join("\n");
    const size = Buffer.byteLength(block) + 2;
    if (size > room) break;
    room -= size;
    blocks.unshift(block);
  }
  if (blocks.length === 0) return null;
  return [head, ...(blocks.length < turns.length ? [omitted] : []), ...blocks].join("\n\n");
}
