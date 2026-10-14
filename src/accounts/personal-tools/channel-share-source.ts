/**
 * Account sharing (design 2026-10-13 §4.3): re-verifies an intake's capability source against the host's own record. The
 * ledger row only says what the dispatcher saw when the message arrived; this decides what is still true when it runs.
 */
import type { ConversationInstallation } from "../../domain.ts";
import type { IntakeView } from "./channel-ledger.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "./channel-ledger.ts";

export type ShareSourceResolution = { accountId: string; pluginIds: string[] } | { refused: string };

export function resolveShareSource(input: {
  intake: Pick<IntakeView, "capabilitySource" | "hostAccountId" | "installationId">;
  /** Whether the account exists and is enabled. */
  accountEnabled: (accountId: string) => boolean;
  /** The platform registry's current installation (only consulted for the platform host). */
  installation: (installationId: string) => Pick<ConversationInstallation, "enabled" | "state" | "groupShareMode" | "shareSourceAccountId" | "bindingEpoch" | "sharedPluginIds"> | null;
  platformOwnerId?: string;
}): ShareSourceResolution {
  const { intake } = input;
  const source = intake.capabilitySource;
  if (source === null) return { refused: "no_source" };
  if (!input.accountEnabled(source.accountId)) return { refused: "source_disabled" };
  if (intake.hostAccountId !== (input.platformOwnerId ?? PLATFORM_OWNER_ACCOUNT_ID)) {
    // An account host can only share its own account; the root also compared the tenant's installation row at intake.
    return source.accountId === intake.hostAccountId ? { accountId: source.accountId, pluginIds: [...source.pluginIds] } : { refused: "source_mismatch" };
  }
  const installation = input.installation(intake.installationId);
  if (installation === null || !installation.enabled || installation.state !== "active"
    || installation.groupShareMode !== "account" || installation.shareSourceAccountId !== source.accountId
    || installation.bindingEpoch !== source.bindingEpoch || installation.sharedPluginIds.length === 0) return { refused: "source_changed" };
  // The registry's current list wins over the one the message was stamped with.
  return { accountId: source.accountId, pluginIds: [...installation.sharedPluginIds] };
}
