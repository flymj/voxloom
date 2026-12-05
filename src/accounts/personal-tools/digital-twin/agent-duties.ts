// Agent-scoped owner view of the existing personal DWS twin host. No listener,
// credential, subscription or copy of the user's settings lives on this path.
import { z } from "zod";
import { fail } from "../control-validation.ts";
import { twinInstanceGroupPatch, type TwinInstancesHttpPort } from "./instance-http.ts";
import { twinSearchInput } from "./http.ts";
import type { TwinInstances } from "./instances.ts";
import type { TwinIdentity } from "./model.ts";

const id = z.string().uuid();
const revision = z.number().int().positive().safe();
const groupPatch = z.unknown().transform((value, ctx) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.hasOwn(value, "expectedRevision")) {
    ctx.addIssue({ code: "custom", message: "Invalid group patch" });
    return z.NEVER;
  }
  const checked = twinInstanceGroupPatch.safeParse({ ...value, expectedRevision: 1 });
  if (!checked.success) { ctx.addIssue({ code: "custom", message: "Invalid group patch" }); return z.NEVER; }
  const { expectedRevision: _, ...patch } = checked.data;
  return patch;
});

export const dutyAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list") }).strict(),
  z.object({ kind: z.literal("create") }).strict(),
  z.object({ kind: z.literal("search"), twinId: id, query: twinSearchInput.shape.query }).strict(),
  z.object({ kind: z.literal("bind"), twinId: id, candidateId: id }).strict(),
  z.object({ kind: z.literal("toggleTwin"), twinId: id, expectedRevision: revision, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("configure"), twinId: id, groupId: id, expectedRevision: revision, patch: groupPatch }).strict(),
]);
export type DutyAction = z.output<typeof dutyAction>;

function projectGroup(g: Awaited<ReturnType<TwinInstancesHttpPort["groups"]>>[number]) {
  return { id: g.id, name: g.name, enabled: g.enabled, revision: g.revision, instructions: g.instructions,
    aliasOverride: g.aliasOverride, triggerAliases: g.triggerAliases, defaultReceiver: g.defaultReceiver,
    replyMode: g.replyMode, monitorEnabled: g.monitorEnabled, monitorAction: g.monitorAction,
    selfTriggerEnabled: g.selfTriggerEnabled, hostExecutionAuthorized: g.hostExecutionAuthorized };
}
type Service = Pick<TwinInstancesHttpPort, "list" | "groups" | "create" | "search" | "selectGroups" | "saveConfig" | "updateGroup">;
export function makeAgentDuties(
  store: Pick<TwinInstances, "list" | "get">, service: Service, currentIdentity: (owner: string) => TwinIdentity,
  authorizeGroup: (...args: Parameters<Service["updateGroup"]>) => Promise<void>,
  authorizeInstance: (...args: Parameters<Service["saveConfig"]>) => Promise<void>,
) {
  return async (owner: string, agentId: string, action: DutyAction, ownedAgentName: () => string) => {
    // Synchronous checks and the following store effect must remain in the same
    // turn. Console can reassign a twin to another Agent during a DWS probe.
    const name = ownedAgentName();
    const identity = currentIdentity(owner);
    const matchesIdentity = (snapshot: Omit<TwinIdentity, "ownerAccountId">) => identity.organizationId === snapshot.organizationId
      && identity.subjectId === snapshot.subjectId && identity.generation === snapshot.generation;
    const assertIdentity = () => { if (!matchesIdentity(currentIdentity(owner))) fail("CONFLICT"); };
    if (action.kind === "create") {
      if (!store.list(owner).some(t => t.agentId === agentId && t.archivedAt === null && matchesIdentity(t.identity))) {
        await service.create(owner, { name: name, agentId });
      }
      return { kind: "changed" } as const;
    }
    if (action.kind === "list") {
      const { instances } = await service.list(owner);
      const selected = instances.filter(t => t.archivedAt === null && t.agentId === agentId && matchesIdentity(t.observer));
      const twins = await Promise.all(selected.map(async t => ({
        id: t.id, name: t.name, enabled: t.enabled, revision: t.revision, state: t.state,
        groups: (await service.groups(owner, t.id)).map(projectGroup),
      })));
      ownedAgentName();
      assertIdentity();
      if (selected.some(t => store.get(owner, t.id)?.revision !== t.revision)) fail("CONFLICT");
      return { kind: "list", twins } as const;
    }
    const snapshot = store.get(owner, action.twinId);
    if (!snapshot || snapshot.agentId !== agentId || snapshot.archivedAt !== null || !matchesIdentity(snapshot.identity)) fail("NOT_FOUND");
    const current = () => {
      ownedAgentName();
      assertIdentity();
      if (store.get(owner, action.twinId)?.revision !== snapshot.revision) fail("CONFLICT");
    };
    switch (action.kind) {
      case "search": {
        const found = await service.search(owner, action.twinId, action.query);
        current();
        return { kind: "search", ...found } as const;
      }
      case "bind":
        await service.selectGroups(owner, action.twinId, [action.candidateId]);
        break;
      case "toggleTwin": {
        const input = { expectedRevision: action.expectedRevision, enabled: action.enabled };
        await authorizeInstance(owner, action.twinId, input);
        current();
        await service.saveConfig(owner, action.twinId, input);
        break;
      }
      case "configure": {
        const input = { ...action.patch, expectedRevision: action.expectedRevision };
        await authorizeGroup(owner, action.twinId, action.groupId, input);
        current();
        await service.updateGroup(owner, action.twinId, action.groupId, input);
        break;
      }
    }
    return { kind: "changed" } as const;
  };
}
export type AgentDuties = ReturnType<typeof makeAgentDuties>;
