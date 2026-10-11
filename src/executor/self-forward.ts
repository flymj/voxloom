import type { SelfOperation } from "../accounts/personal-tools/self-protocol.ts";
import { selfDescribeResultSchema } from "../accounts/personal-tools/self-protocol.ts";
import type { LinkChannel, MethodContext } from "./link-channel.ts";
import { PARENT_METHODS, linkSchemas } from "./link-server.ts";
import { LinkError } from "./link-protocol.ts";

/** Read-only optional RPC; only an older host's missing method permits the legacy fallback. */
export async function invokeSelfThroughLink(channel: Pick<LinkChannel, "call">, runRef: string,
  operation: SelfOperation, args: Record<string, unknown>, context: MethodContext): Promise<Record<string, unknown>> {
  const options = { signal: context.signal, deadlineAt: context.deadlineAt };
  if (operation === "describe") {
    try {
      return await channel.call(PARENT_METHODS.selfDescribeContext, { runRef }, { ...options, result: selfDescribeResultSchema }) as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof LinkError) || error.code !== "link_method_unknown") throw error;
    }
  }
  return await channel.call(PARENT_METHODS.selfInvoke, { runRef, operation, args }, { ...options, result: linkSchemas.selfResult }) as Record<string, unknown>;
}
