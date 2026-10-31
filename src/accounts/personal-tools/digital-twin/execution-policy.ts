/** Explicit personal-workspace trust, not an OS isolation claim. Inputs come only from the local host. */
export function allowsTrustedTwinHostExecution(input: { owner: string; soleOwner: string | null; explicitOwner?: string | null; multiUser: boolean; authorized: boolean; uid: number | null; euid: number | null; executorMode: "local" | "isolated" | null; dedicated: boolean; inProcess: boolean; rehearsal: boolean }): boolean {
  return input.authorized && input.uid !== null && Number.isInteger(input.uid) && input.uid > 0 && input.euid !== null && Number.isInteger(input.euid) && input.euid > 0
    && input.executorMode === "local" && !input.dedicated && !input.inProcess && !input.rehearsal
    && (input.multiUser || (input.explicitOwner ?? input.soleOwner) === input.owner);
}
