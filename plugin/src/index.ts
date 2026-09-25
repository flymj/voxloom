import { VoxLoomChatClient, VoxLoomPluginError, type LiveCursor } from "./client.ts";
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
  let guestToken: string | null = null;
  let guestReady = false;
  let guestSession: Promise<void> | null = null;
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
      if (credential?.kind === "token" || guestToken !== null) return "omit";
      return options.browser ? "include" : undefined;
    },
    headers: async (path) => {
      if (credential === null && path !== "/api/chat/v1/session" && path !== "/api/chat/v1/agents") {
        await ensureGuest();
      }
      const headers: Record<string, string> = {};
      if (!credential) {
        if (guestToken !== null) headers.authorization = `Bearer ${guestToken}`;
        return headers;
      }
      if (credential.kind === "token") headers.authorization = `Bearer ${credential.value}`;
      else if (!options.browser) headers.cookie = `voxloom_session=${credential.value}`;
      return headers;
    },
    cursor: liveCursor,
    onSession(session) {
      if (credential !== null) return;
      if (session.guestToken) guestToken = session.guestToken;
      guestReady = guestToken !== null || options.browser === true;
    },
    onUnauthorized(_path, headers) {
      if (credential !== null || !/^Bearer vlg_[A-Za-z0-9_-]{43}$/u.test(headers.authorization ?? "")) return false;
      if (headers.authorization === `Bearer ${guestToken}`) {
        guestToken = null;
        guestReady = false;
        cursor = null;
      }
      return true;
    },
  });
  async function ensureGuest(): Promise<void> {
    if (guestReady || credential !== null) return;
    if (guestSession === null) {
      const current = client.session().then(() => {
        if (!guestReady) throw new VoxLoomPluginError(502, "missing_guest_token");
      }).finally(() => {
        if (guestSession === current) guestSession = null;
      });
      guestSession = current;
    }
    await guestSession;
  }
  return {
    id: VOXLOOM_PLUGIN_ID,
    capabilities: VOXLOOM_PLUGIN_CAPABILITIES,
    client,
    setCredential(next) {
      pending.current.abort();
      pending.current = new AbortController();
      credential = next;
      guestToken = null;
      guestReady = false;
      guestSession = null;
      cursor = null;
    },
    setCursor(value: number | null) {
      cursor = value;
    },
  };
}
