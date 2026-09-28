import { z } from "zod";

import type { ChannelEvent } from "../domain.ts";

/**
 * `voxloom.push_intent.v2` (design docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md,
 * owner decisions D1–D5). A host such as Aerie attaches it to a Chat message
 * when the person's own input asks for a group robot push. It never grants,
 * anchors or confirms anything by itself: the platform checks it against a
 * `robot_push:initiate` token, a direct room and the Agent owner; the worker
 * checks the same facts again; the grant it leads to always needs
 * `确认推送 CODE` from the same person.
 */
export const PUSH_INTENT_SCHEMA = "voxloom.push_intent.v2";

export const pushIntentEnvelopeSchema = z.object({
  schema: z.literal(PUSH_INTENT_SCHEMA),
  requested_by: z.string().regex(/^human:[A-Za-z0-9_-]{1,128}$/u),
  source_text: z.string().min(2).max(2_000).refine((value) => value.trim().length >= 2),
  source_kind: z.enum(["typed", "ui_action"]),
  destination: z.object({ robot_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) }).strict().optional(),
  // D1: only "always" exists; there is no value that skips confirmation.
  confirm: z.literal("always"),
  client: z.object({
    name: z.string().min(1).max(64),
    version: z.string().max(64),
    device_label: z.string().max(120),
  }).strict(),
}).strict();

export type PushIntentEnvelope = z.infer<typeof pushIntentEnvelopeSchema>;

/** Stable ingest refusal codes (HTTP body `code`); a host shows them verbatim. */
export type PushIntentRefusal =
  | "push_intent_invalid"
  | "push_intent_scope_required"
  | "push_intent_room_not_direct"
  | "push_intent_owner_required"
  | "push_intent_requester_mismatch"
  | "push_intent_source_mismatch";

/**
 * Facts that must hold between the envelope and the message it rides on.
 * Returns the first failing refusal code, or null. Both the platform (at
 * ingest) and the account worker (at admission) call it.
 */
export function pushIntentMismatch(envelope: PushIntentEnvelope, message: {
  authorId: string;
  body: string;
  roomKind: "direct" | "group" | undefined;
  initiatorUserId: string | undefined;
  agentOwnerAccountId: string;
}): PushIntentRefusal | null {
  // D5: group rooms are excluded.
  if (message.roomKind !== "direct") return "push_intent_room_not_direct";
  if (message.initiatorUserId === undefined || message.authorId !== `human:${message.initiatorUserId}` ||
    envelope.requested_by !== message.authorId) return "push_intent_requester_mismatch";
  // D2: only the Agent's owner may initiate.
  if (message.initiatorUserId !== message.agentOwnerAccountId) return "push_intent_owner_required";
  if (!message.body.includes(envelope.source_text)) return "push_intent_source_mismatch";
  return null;
}

/** The verified form carried on a ChannelEvent (camelCase, with its verifier). */
export function verifiedPushIntent(envelope: PushIntentEnvelope): NonNullable<ChannelEvent["pushIntent"]> {
  return {
    schema: envelope.schema,
    requestedBy: envelope.requested_by,
    sourceText: envelope.source_text,
    sourceKind: envelope.source_kind,
    destinationRobotId: envelope.destination?.robot_id ?? null,
    confirm: envelope.confirm,
    client: { name: envelope.client.name, version: envelope.client.version, deviceLabel: envelope.client.device_label },
    verifiedBy: "chat_scoped_token",
  };
}
