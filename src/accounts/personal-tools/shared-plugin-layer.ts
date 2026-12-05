import { createHash } from "node:crypto";
import type { ConversationInstallation, ShareLevel } from "../../domain.ts";
import { shareLevelRank } from "../../share-source.ts";
import { log } from "../../observability/logger.ts";
import type { PluginAuditInput } from "../../storage/registry.ts";

/**
 * R6-3: the group's shared plugins as a layer of a member's OWN run. The member's run keeps its own principal (the member); a plugin
 * action the member cannot run with their own connection is, when the group shares that plugin at a high enough confirmed level, executed
 * under the share source's connection and the result returned to the member's run. The layer is only a description plus the live
 * revalidation of the share: the execution itself is the personal service's root-mediated broker.
 */
export interface PersonalSharedPluginLayer {
  installationId: string;
  hostAccountId: string;
  /** The account whose connections serve the delegated calls. */
  sourceAccountId: string;
  /** How the group names the source (shown to the member in instructions and confirmations). */
  sourceLabel: string;
  /** pluginId -> confirmed level, as captured when the run was prepared. */
  plugins: ReadonlyMap<string, ShareLevel>;
  /** Host-derived DWS credential of a digital twin group. */
  dwsSlot?: string;
  /** Hash of everything a delegated call depends on (source, binding epoch, shared plugins and levels) when the run was prepared. */
  fingerprint: string;
  /** Re-reads the installation: `ok` only while the share still allows `level` of `pluginId` exactly as captured. */
  check(pluginId: string, level: ShareLevel): SharedPluginCheck;
  /** Persists one delegated-call decision (`plugin_audit`). Never throws. */
  audit(row: PluginAuditInput): void;
}

export type SharedPluginRefusal =
  | "share_withdrawn" | "share_changed" | "plugin_not_shared" | "level_above_confirmed" | "source_disabled" | "installation_inactive";
export type SharedPluginCheck = { ok: true } | { ok: false; reason: SharedPluginRefusal };

export interface PersonalSharedPluginPort {
  /** Null when the installation shares no plugin (or is unusable): the member's own connections are the only route. */
  forRun(input: { installation: { installationId: string; hostAccountId: string }; senderAccountId: string }): PersonalSharedPluginLayer | null;
}

/** A twin group is a real host-owned scope, not a synthetic bot installation. */
export function createTwinSharedPluginLayer(input: {
  dwsSlot: string;
  group: Pick<import("./digital-twin/model.ts").TwinGroup, "id" | "shareScope">;
  ownerAccountId: string;
  isLive: () => boolean;
  audit?: (row: PluginAuditInput) => void;
}): PersonalSharedPluginLayer {
  const plugins = new Map(input.group.shareScope.plugins.map(item => [item.pluginId, item.confirmedLevel] as const));
  return {
    installationId: input.group.id, hostAccountId: input.ownerAccountId, sourceAccountId: input.ownerAccountId,
    dwsSlot:input.dwsSlot,
    sourceLabel: "数字分身所有者", fingerprint: input.group.shareScope.fingerprint, plugins,
    check(pluginId, level) {
      try {
        if (!input.isLive()) return { ok: false, reason: "share_withdrawn" };
        const ceiling = plugins.get(pluginId);
        if (ceiling === undefined) return { ok: false, reason: "plugin_not_shared" };
        if (shareLevelRank(level) > shareLevelRank(ceiling)) return { ok: false, reason: "level_above_confirmed" };
        return { ok: true };
      } catch { return { ok: false, reason: "share_withdrawn" }; }
    },
    audit(row) { try { input.audit?.(row); } catch { /* audit failure does not authorize a call */ } },
  };
}

/** Hash of what a delegated call relies on; a different value than at preparation refuses the call. */
export function sharedPluginFingerprint(installation: Pick<ConversationInstallation, "shareSource" | "bindingEpoch">): string {
  const source = installation.shareSource;
  const plugins = (source?.plugins ?? []).map((plugin) => [plugin.pluginId, plugin.confirmedLevel] as const).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash("sha256").update(JSON.stringify({ accountId: source?.accountId ?? null, epoch: installation.bindingEpoch, plugins })).digest("hex");
}

export function createPersonalSharedPlugins(deps: {
  /** Reads the installation of a platform or account-worker registry; null when unknown. */
  installation: (hostAccountId: string, installationId: string) => ConversationInstallation | null;
  accountEnabled: (accountId: string) => boolean;
  accountLabel?: ((accountId: string) => string | null | undefined) | undefined;
  record: (row: PluginAuditInput) => void;
}): PersonalSharedPluginPort {
  return {
    forRun({ installation: ref, senderAccountId }) {
      try {
        const installation = deps.installation(ref.hostAccountId, ref.installationId);
        const source = installation?.shareSource ?? null;
        if (installation === null) throw new Error("personal_shared_scope_unavailable");
        if (source === null || source.accountId === null) return null;
        // A configured group identity stays authoritative even for its owner, an empty grant or a disabled source.
        const sourceAccountId = source.accountId;
        const epoch = installation.bindingEpoch;
        const fingerprint = sharedPluginFingerprint(installation);
        const plugins = new Map(source.plugins.map((plugin) => [plugin.pluginId, plugin.confirmedLevel] as const));
        return {
          installationId: installation.installationId, hostAccountId: ref.hostAccountId, sourceAccountId,
          sourceLabel: deps.accountLabel?.(sourceAccountId) ?? "群共享人", plugins, fingerprint,
          check(pluginId, level) {
            try {
              const current = deps.installation(ref.hostAccountId, ref.installationId);
              if (current === null || current.shareSource === null || current.shareSource.accountId !== sourceAccountId) return { ok: false, reason: "share_withdrawn" };
              if (!current.enabled || current.state !== "active" || current.bindingEpoch !== epoch) return { ok: false, reason: "installation_inactive" };
              if (!deps.accountEnabled(sourceAccountId)) return { ok: false, reason: "source_disabled" };
              const entry = current.shareSource.plugins.find((plugin) => plugin.pluginId === pluginId);
              if (entry === undefined) return { ok: false, reason: "plugin_not_shared" };
              if (shareLevelRank(level) > shareLevelRank(entry.confirmedLevel)) return { ok: false, reason: "level_above_confirmed" };
              if (sharedPluginFingerprint(current) !== fingerprint) return { ok: false, reason: "share_changed" };
              return { ok: true };
            } catch {
              return { ok: false, reason: "share_withdrawn" };
            }
          },
          audit(row) {
            // The persisted row is the record; the log line joins it to the process log by correlation id (ids only, never arguments or results).
            try {
              log(row.outcome.startsWith("refused") || row.outcome === "budget_exceeded" || row.outcome === "rejected" || row.outcome === "expired" ? "warn" : "info", "personal-service", "plugin_action_delegated", {
                ...(row.correlationId === undefined ? {} : { correlation_id: row.correlationId }), installation_id: row.installationId, plugin_id: row.pluginId, action_id: row.actionId,
                share_level: row.level, outcome: row.outcome, principal_account_id: row.principalAccountId ?? null, requester_subject_id: row.requesterSubjectId ?? null,
              });
            } catch { /* logging is best effort */ }
            try { deps.record(row); } catch { /* auditing never breaks a call */ }
          },
        };
      } catch {
        throw new Error("personal_shared_scope_unavailable");
      }
    },
  };
}
