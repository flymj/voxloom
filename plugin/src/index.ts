import { VoxLoomChatClient, type LiveCursor } from "./client.ts";
import { VOXLOOM_PLUGIN_CAPABILITIES, VOXLOOM_PLUGIN_ID } from "./contract.ts";

export { VoxLoomChatClient, VoxLoomPluginError } from "./client.ts";
export type { ChatAgent, ChatRoom, ChatSession, LiveCursor, LiveFrame, VoxLoomChatClientOptions } from "./client.ts";
export { groupTasks, VOXLOOM_PLUGIN_CAPABILITIES, VOXLOOM_PLUGIN_ID } from "./contract.ts";
export type { BoardColumn, TaskCard, TaskStatus, VoxLoomPluginCapability } from "./contract.ts";

export interface VoxLoomCredential {
  kind: "cookie" | "token";
  value: string;
}

export interface VoxLoomPluginOptions {
  server: string;
  browser?: boolean;
  credential?: VoxLoomCredential | null;
}

export interface VoxLoomPlugin {
  readonly id: typeof VOXLOOM_PLUGIN_ID;
  readonly capabilities: typeof VOXLOOM_PLUGIN_CAPABILITIES;
  readonly client: VoxLoomChatClient;
  setCredential(credential: VoxLoomCredential | null): void;
  setCursor(value: number | null): void;
}

/** One plugin instance for PZone chat and for Aerie discussion / task board. */
export function createVoxLoomPlugin(options: VoxLoomPluginOptions): VoxLoomPlugin {
  let credential = options.credential ?? null;
  let cursor: number | null = null;
  const pending = { current: new AbortController() };
  const liveCursor: LiveCursor = {
    get: () => cursor,
    set: (value) => {
      cursor = value;
    },
  };
  const client = new VoxLoomChatClient({
    server: options.server,
    signal: () => pending.current.signal,
    credentials: () => {
      if (credential?.kind === "token") return "omit";
      return options.browser ? "include" : undefined;
    },
    headers: () => {
      const headers: Record<string, string> = {};
      if (!credential) return headers;
      if (credential.kind === "token") headers.authorization = `Bearer ${credential.value}`;
      else if (!options.browser) headers.cookie = `voxloom_session=${credential.value}`;
      return headers;
    },
    cursor: liveCursor,
  });
  return {
    id: VOXLOOM_PLUGIN_ID,
    capabilities: VOXLOOM_PLUGIN_CAPABILITIES,
    client,
    setCredential(next) {
      pending.current.abort();
      pending.current = new AbortController();
      credential = next;
      cursor = null;
    },
    setCursor(value: number | null) {
      cursor = value;
    },
  };
}
