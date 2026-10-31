import {matchesTwinAlias,normalizeTwinAliases} from "./aliases.ts";

export interface TwinRouteCandidate {
  twinId: string;
  groupId: string;
  aliases: string[];
  enabled: boolean;
  selfEligible: boolean;
  defaultReceiver: boolean;
}
export interface TwinRouteSnapshot { candidates: TwinRouteCandidate[] }
export interface TwinRouteEvidence { body: string | null; mentioned: boolean; isSelf: boolean }
export type TwinRouteState = 'pending_body' | 'pending_mention' | 'routed_alias' | 'routed_default' | 'suppressed' | 'expired';
export interface TwinRouteResult { state: TwinRouteState; recipients: Array<{ twinId: string; groupId: string }>; expiresAt: number }
/**
 * Decide only from the first-intake snapshot and monotonically merged evidence.
 * The caller filters AI echoes before invoking this function, persists outcomes
 * atomically, never recomputes terminal receipts, and rechecks current authority
 * before admission. This helper neither reads current configuration nor grants it.
 */
export function routeTwinReceipt(snapshot: TwinRouteSnapshot, evidence: TwinRouteEvidence, firstIntake: number, now: number): TwinRouteResult {
  const expiresAt = firstIntake + 86_400_000;
  const result = (state: TwinRouteState, recipients: TwinRouteResult["recipients"] = []): TwinRouteResult => ({state,recipients,expiresAt});
  if (now >= expiresAt) return result('expired');
  if (evidence.body === null) return result('pending_body');
  const matches = snapshot.candidates.filter(candidate => matchesTwinAlias(evidence.body!,normalizeTwinAliases(candidate.aliases)));
  const eligible = (candidate: TwinRouteCandidate) => candidate.enabled && (!evidence.isSelf || candidate.selfEligible);
  if (matches.length) {
    const seen = new Set<string>();
    const recipients: TwinRouteResult['recipients'] = [];
    for (const candidate of matches) {
      if (!eligible(candidate) || seen.has(candidate.twinId)) continue;
      seen.add(candidate.twinId);
      recipients.push({twinId:candidate.twinId,groupId:candidate.groupId});
    }
    return result(recipients.length ? 'routed_alias' : 'suppressed',recipients);
  }
  if (!evidence.mentioned) return result('pending_mention');
  const defaults = snapshot.candidates.filter(candidate => candidate.defaultReceiver);
  if (defaults.length !== 1 || !eligible(defaults[0]!)) return result('suppressed');
  const target = defaults[0]!;
  return result('routed_default',[{twinId:target.twinId,groupId:target.groupId}]);
}
