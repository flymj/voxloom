import {
  ChannelReactionError,
  type ChannelCapabilities,
  type MessageTarget,
} from "../channels/contracts.ts";
import type { Registry } from "../storage/registry.ts";

export interface ProcessingReactionChannelPort {
  capabilities(connectionId: string): ChannelCapabilities;
  react?(target: MessageTarget): Promise<unknown>;
  removeReaction?(target: MessageTarget, reactionReceipt?: string): Promise<unknown>;
}

export async function applyProcessingReaction(input: {
  registry: Registry;
  channels: ProcessingReactionChannelPort;
  inboxId: string;
  target: MessageTarget;
}): Promise<void> {
  if (
    !input.channels.capabilities(input.target.connectionId).reaction ||
    input.channels.react === undefined
  ) return;
  const effect = input.registry.ensureMessageEffect(input.inboxId);
  if (
    effect.reactionState !== "not_requested" &&
    effect.reactionState !== "requested"
  ) return;
  input.registry.recordReactionState(input.inboxId, "requested");
  try {
    const receipt = await input.channels.react(input.target);
    input.registry.recordReactionState(
      input.inboxId,
      "applied",
      "",
      typeof receipt === "string" ? receipt : "",
    );
  } catch (error) {
    input.registry.recordReactionState(
      input.inboxId,
      error instanceof ChannelReactionError && error.outcome === "unknown"
        ? "requested"
        : "apply_failed",
      errorText(error),
    );
  }
}

export async function removeProcessingReaction(input: {
  registry: Registry;
  channels: ProcessingReactionChannelPort;
  inboxId: string;
  target: MessageTarget;
}): Promise<void> {
  if (
    !input.channels.capabilities(input.target.connectionId).reaction ||
    input.channels.removeReaction === undefined
  ) return;
  const effect = input.registry.ensureMessageEffect(input.inboxId);
  if (
    effect.reactionState === "not_requested" ||
    effect.reactionState === "apply_failed" ||
    effect.reactionState === "failed" ||
    effect.reactionState === "removed"
  ) return;
  input.registry.recordReactionState(input.inboxId, "removal_requested");
  try {
    await input.channels.removeReaction(input.target, effect.reactionReceipt || undefined);
    input.registry.recordReactionState(input.inboxId, "removed");
  } catch (error) {
    input.registry.recordReactionState(
      input.inboxId,
      "removal_failed",
      errorText(error),
    );
    throw error;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
