// Agent-scoped owner view of the existing personal DWS twin host. No listener,
// credential, subscription or copy of the user's settings lives on this path.
import { createHash } from "node:crypto";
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

const recoveryAction = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("diagnose")}).strict(),
  z.object({kind:z.literal("login"),targetId:id.optional()}).strict(),
  z.object({kind:z.literal("loginStatus"),sessionId:id}).strict(),
  z.object({kind:z.literal("cancelLogin"),sessionId:id}).strict(),
]);
const groupAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list"), refresh:z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal("create"), profileId: z.string().regex(/^dws-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/).optional() }).strict(),
  z.object({ kind: z.literal("search"), twinId: id, query: twinSearchInput.shape.query }).strict(),
  z.object({ kind: z.literal("bind"), twinId: id, candidateId: id }).strict(),
  z.object({ kind: z.literal("toggleTwin"), twinId: id, expectedRevision: revision, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("configure"), twinId: id, groupId: id, expectedRevision: revision, patch: groupPatch }).strict(),
]);
export const dutyAction=z.union([groupAction,recoveryAction]);
export type DutyAction = z.output<typeof dutyAction>;
export type RecoveryAction = z.output<typeof recoveryAction>;

function projectGroup(g: Awaited<ReturnType<TwinInstancesHttpPort["groups"]>>[number]) {
  return { id: g.id, name: g.name, enabled: g.enabled, revision: g.revision, instructions: g.instructions,
    aliasOverride: g.aliasOverride, triggerAliases: g.triggerAliases, defaultReceiver: g.defaultReceiver,
    replyMode: g.replyMode, monitorEnabled: g.monitorEnabled, monitorAction: g.monitorAction,
    selfTriggerEnabled: g.selfTriggerEnabled, hostExecutionAuthorized: g.hostExecutionAuthorized };
}
type Profile = { profileId: string; label: string; aliases?: string[]; identity: TwinIdentity };
function sameIdentity(a: Omit<TwinIdentity,"ownerAccountId">, b: Omit<TwinIdentity,"ownerAccountId">) {
  return a.organizationId === b.organizationId && a.subjectId === b.subjectId && a.generation === b.generation;
}
// A selection from a previous login (even in the same slot) must never create a
// binding using new credentials. The renderer has no use for the native CLI ids.
function publicId({profileId,identity:i}: Profile): string {
  const hash = createHash("sha256").update(JSON.stringify([i.ownerAccountId,profileId,i.organizationId,i.subjectId,i.generation])).digest("hex");
  return `dws-${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
}
type Service = {create(owner: string, input: Parameters<TwinInstancesHttpPort["create"]>[1], identity: TwinIdentity): ReturnType<TwinInstancesHttpPort["create"]>} & Pick<TwinInstancesHttpPort, "list" | "groups" | "search" | "selectGroups" | "saveConfig" | "updateGroup">;
export function makeAgentDuties(
  store: Pick<TwinInstances, "list" | "get">, service: Service, connections: (owner: string) => Profile[],
  authorizeGroup: (...args: Parameters<Service["updateGroup"]>) => Promise<void>,
  authorizeInstance: (...args: Parameters<Service["saveConfig"]>) => Promise<void>,
) {
  return async (owner: string, agentId: string, action: z.output<typeof groupAction>, ownedAgentName: () => string) => {
    // Synchronous checks and the following store effect must remain in the same
    // turn. Console can reassign a twin to another Agent during a DWS probe.
    const name = ownedAgentName();
    const profiles = connections(owner).map(profile => ({ ...profile, id: publicId(profile) }));
    if (action.kind === "create") {
      if (!profiles.length) fail("twin_dws_not_connected");
      const selected = action.profileId ? profiles.find(p => p.id === action.profileId) : profiles.length === 1 ? profiles[0] : undefined;
      if (!selected) fail("CONFLICT");
      if (!store.list(owner).some(t => t.agentId === agentId && t.archivedAt === null && sameIdentity(selected.identity,t.identity))) {
        await service.create(owner, { name, agentId }, selected.identity);
      }
      return { kind: "changed" } as const;
    }
    if (action.kind === "list") {
      const { instances } = await service.list(owner);
      const selected = instances.flatMap(t => {
        const profile = profiles.find(p => sameIdentity(p.identity, t.observer));
        return t.archivedAt === null && t.agentId === agentId && profile ? [{t, profile}] : [];
      });
      const twins = await Promise.all(selected.map(async ({t,profile}) => ({
        id: t.id, name: t.name, enabled: t.enabled, revision: t.revision, state: t.state,
        profileId: profile.id, profileLabel: profile.label, groups: (await service.groups(owner, t.id)).map(projectGroup),
      })));
      ownedAgentName();
      const current = new Set(connections(owner).map(publicId));
      if (current.size !== profiles.length || profiles.some(p => !current.has(p.id))
        || selected.some(({t}) => store.get(owner, t.id)?.revision !== t.revision)) fail("CONFLICT");
      return { kind: "list", profiles: profiles.map(({id,label,aliases}) => ({id,label,...(aliases?.length ? {aliases} : {})})), twins } as const;
    }
    const snapshot = store.get(owner, action.twinId);
    if (!snapshot || snapshot.agentId !== agentId || snapshot.archivedAt !== null) fail("NOT_FOUND");
    const profile = profiles.find(p => sameIdentity(p.identity,snapshot.identity));
    if (!profile) fail("NOT_FOUND");
    const current = () => {
      ownedAgentName();
      if (!connections(owner).some(p => publicId(p) === profile.id)) fail("CONFLICT");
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
export type AgentDuties = (owner:string,agentId:string,action:DutyAction,ownedAgentName:()=>string)=>Promise<
  Awaited<ReturnType<ReturnType<typeof makeAgentDuties>>> |
  Awaited<ReturnType<ReturnType<typeof import("./dws-recovery.ts").createDwsRecovery>["run"]>>
>;
