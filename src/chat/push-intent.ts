import { z } from "zod";

import type { ChannelEvent } from "../domain.ts";

/**
 * `voxloom.push_intent.v3` (design docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md).
 * A host such as Aerie attaches it to a Chat message when the person's own
 * input asks for a group robot push. The envelope is the semantic trigger and
 * nothing else: the platform stores and forwards it verbatim, never re-checks
 * it against the message, and applies no owner, scope or room-kind gate. A
 * push-intent run still sends nothing on its own: the broker forces
 * confirmation, the scheduler hands the requester the exact content and a
 * code as a host notice, and only the requester's own 确认推送 reply delivers.
 */
export const PUSH_INTENT_SCHEMA = "voxloom.push_intent.v3";

export const pushIntentEnvelopeSchema = z.object({
  schema: z.literal(PUSH_INTENT_SCHEMA),
  requested_by: z.string().regex(/^human:[A-Za-z0-9_-]{1,128}$/u),
  source_text: z.string().min(2).max(2_000).refine((value) => value.trim().length >= 2),
  source_kind: z.enum(["typed", "ui_action"]),
  destination: z.object({ robot_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) }).strict().optional(),
  client: z.object({
    name: z.string().min(1).max(64),
    version: z.string().max(64),
    device_label: z.string().max(120),
  }).strict(),
}).strict();

export type PushIntentEnvelope = z.infer<typeof pushIntentEnvelopeSchema>;

/** The camelCase form carried on a ChannelEvent; ingest forwards it as given. */
export function verifiedPushIntent(envelope: PushIntentEnvelope): NonNullable<ChannelEvent["pushIntent"]> {
  return {
    schema: envelope.schema,
    requestedBy: envelope.requested_by,
    sourceText: envelope.source_text,
    sourceKind: envelope.source_kind,
    destinationRobotId: envelope.destination?.robot_id ?? null,
    client: { name: envelope.client.name, version: envelope.client.version, deviceLabel: envelope.client.device_label },
    verifiedBy: "chat_ingest",
  };
}
