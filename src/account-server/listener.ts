// The only door other computers have to this voxloom: a loopback listener of its own, behind the person's HTTPS proxy or
// tunnel. It answers the paths a signed-in Flybots needs and nothing else. The console, its operator token, web registration,
// MCP and A2A are not here, so a mistake in the proxy cannot open them.
import { AGENT_API_PATH } from "../agents/api/contract.ts";
import { accountJson } from "../accounts/http.ts";
import type { ComputerConnection, ComputerPeer } from "../personal/computers/hub.ts";
import type { ComputerHubs } from "../personal/computers/hubs.ts";
import { COMPUTER_LINE_MAX_BYTES } from "../personal/computers/protocol.ts";
import type { AccountServerConfig } from "./config.ts";
import type { DeviceAuth } from "./devices.ts";
import { VISITOR_REFUSAL } from "./visitors.ts";

export const COMPUTER_LINK_PATH = `${AGENT_API_PATH}/computers/link`;
const WAKE = new RegExp(`^${AGENT_API_PATH}/watches/wake/[^/]+$`, "u");

/** Whose request this is, for counting attempts. Only the proxy on this computer can reach us, and the last address is the one it saw. */
export const clientAddress = (request: Request): string => (request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "local").slice(0, 64);

interface Link { userId: string; tokenId: string; computerId: string; connection?: ComputerConnection }

export function startAccountServer(options: {
  config: AccountServerConfig & { publicOrigin: string };
  devices: DeviceAuth;
  hubs: ComputerHubs;
  visitor(userId: string): boolean;
  maxRequestBodySize: number;
  /** The Agent API with the console's own body limits; every request given to it has a valid sign-in. */
  agentApi(request: Request): Promise<Response>;
}): { port: number; stop(): Promise<void> } {
  const { config, devices, hubs } = options;
  const server = Bun.serve<Link>({
    hostname: "127.0.0.1", port: config.port, idleTimeout: 120, maxRequestBodySize: options.maxRequestBodySize,
    async fetch(request, bunServer) {
      const { pathname } = new URL(request.url);
      // No browser page has business here.
      if (request.headers.has("origin")) return accountJson(403, { code: "origin_rejected", message: "Browser requests are not accepted here." });
      const auth = await devices.handle(request, clientAddress(request));
      if (auth !== null) return auth;
      if (pathname === COMPUTER_LINK_PATH) {
        const computer = devices.computer(request);
        // A visitor owns no Agent here, so there is nobody their computer could be for.
        if (computer !== null && options.visitor(computer.userId)) return accountJson(403, { code: "visitor", message: VISITOR_REFUSAL });
        if (computer === null) return accountJson(401, { code: "unauthorized", message: "This computer is not signed in any more." });
        return bunServer.upgrade(request, { data: computer }) ? undefined : accountJson(426, { code: "upgrade_required", message: "This address is for a computer's connection." });
      }
      if (!pathname.startsWith(`${AGENT_API_PATH}/`)) return accountJson(404, { code: "not_found", message: "Not found." });
      // Also `/meta`, which says what is installed on the server. A wake address carries its own secret.
      if (!WAKE.test(pathname) && devices.bearer(request) === null) return accountJson(401, { code: "unauthorized", message: "Sign in to this server first." });
      return await options.agentApi(request);
    },
    websocket: {
      maxPayloadLength: COMPUTER_LINE_MAX_BYTES + 1, idleTimeout: 120,
      open(socket) {
        const { userId, tokenId, computerId } = socket.data;
        const hub = hubs.of(userId);
        if (hub === null) { socket.close(); return; }
        const peer: ComputerPeer = {
          send: (text) => { socket.send(text); },
          end: (text) => { socket.send(text); socket.close(); },
          destroy: () => { socket.terminate(); },
          allowed: () => devices.valid(userId, tokenId) && hub.signedIn(tokenId) === computerId,
        };
        socket.data.connection = hub.accept(peer, computerId);
      },
      message(socket, message) { socket.data.connection?.data(typeof message === "string" ? Buffer.from(message, "utf8") : message); },
      close(socket) { socket.data.connection?.closed(); },
    },
  });
  return { port: server.port!, stop: async () => { await server.stop(true); } };
}
