import { adminOutcomeSchema, type AdminOutcome } from "../accounts/personal-tools/admin-protocol.ts";
import type { LinkChannel, MethodContext } from "./link-channel.ts";
import { PARENT_METHODS, linkSchemas } from "./link-server.ts";

/** Relays one voxloom_admin call to the parent; the parent's outcome (including a refusal) comes back as data, link failures throw. */
export async function invokeAdminThroughLink(channel: Pick<LinkChannel, "call">, runRef: string,
  name: string, args: Record<string, unknown>, context: MethodContext): Promise<AdminOutcome> {
  return adminOutcomeSchema.parse(await channel.call(PARENT_METHODS.adminInvoke, { runRef, name, args },
    { signal: context.signal, deadlineAt: context.deadlineAt, result: linkSchemas.adminResult }));
}
