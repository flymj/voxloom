import type { ChannelConnection } from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import type { Registry } from "../../storage/registry.ts";
import {
  mintWorkbenchToken,
  WORKBENCH_CLIENT_ID,
  WORKBENCH_ROBOT_CODE,
} from "./model.ts";

export function ensureWorkbenchConnection(
  registry: Registry,
  credentials: Pick<CredentialStore, "putDingTalkSecret">,
): ChannelConnection {
  const existing = registry.listConnections().find(
    (item) => item.provider === "workbench",
  );
  if (existing !== undefined) return existing;
  const connectionId = crypto.randomUUID();
  const secretRef = `workbench/${connectionId}`;
  const secretGeneration = credentials.putDingTalkSecret(
    secretRef,
    mintWorkbenchToken(),
  );
  return registry.createConnection({
    connectionId,
    provider: "workbench",
    displayName: "本地工作台",
    clientId: WORKBENCH_CLIENT_ID,
    robotCode: WORKBENCH_ROBOT_CODE,
    secretRef,
    secretGeneration,
  });
}
