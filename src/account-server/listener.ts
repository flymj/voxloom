// The only door other computers have to this voxloom: a listener of its own, on loopback behind the person's HTTPS proxy or
// tunnel, and with a plain http address of the internal network also on that address. It answers the paths a signed-in Flybots needs and nothing else. The console, its operator token, web registration,
// MCP and A2A are not here, so a mistake in the proxy cannot open them.
import { networkInterfaces } from "node:os";
import type { Server, ServerWebSocket } from "bun";
import { AGENT_API_PATH } from "../agents/api/contract.ts";
import { accountJson } from "../accounts/http.ts";
import { REALTIME_MESSAGE_MAX_BYTES, realtimeSocket, takeRealtime, type RealtimeSocketData } from "../agents/api/realtime-relay.ts";
import { P2P_RELAY_CONNECT_PATH, P2P_RELAY_MESSAGE_MAX_BYTES, type P2pRelayCore, type RelaySocketData } from "../p2p/relay-server.ts";
import type { ComputerConnection, ComputerPeer } from "../personal/computers/hub.ts";
import type { ComputerHubs } from "../personal/computers/hubs.ts";
import { COMPUTER_LINE_MAX_BYTES } from "../personal/computers/protocol.ts";
import { lanHost, type AccountServerConfig } from "./config.ts";
import type { DeviceAuth } from "./devices.ts";
import { VISITOR_REFUSAL } from "./visitors.ts";

export const COMPUTER_LINK_PATH = `${AGENT_API_PATH}/computers/link`;
const WAKE = new RegExp(`^${AGENT_API_PATH}/watches/wake/[^/]+$`, "u");

/** Whose request this is, for counting attempts: the computer that connected or, behind the proxy on this computer, the last address that one saw. */
export const clientAddress = (request: Request, from?: string): string => (from !== undefined && !/^(?:::ffff:)?127\.|^::1$/u.test(from) ? from : request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "local").slice(0, 64);

interface Link { kind: "computer"; userId: string; tokenId: string; computerId: string; connection?: ComputerConnection }
type RelaySocket = ServerWebSocket<RelaySocketData>;
type RealtimeSocket = ServerWebSocket<RealtimeSocketData>;
type SocketData = Link | RelaySocketData | RealtimeSocketData;

export function startAccountServer(options: {
  config: AccountServerConfig & { publicOrigin: string };
  devices: DeviceAuth;
  hubs: ComputerHubs;
  visitor(userId: string): boolean;
  maxRequestBodySize: number;
  /** Carries the end-to-end encrypted calls between friends' engines. It has its own sign-in: the key of the engine. */
  relay: P2pRelayCore;
  /** The Agent API with the console's own body limits; every request given to it has a valid sign-in. */
  agentApi(request: Request): Promise<Response>;
}): { port: number; stop(): Promise<void> } {
  const { config, devices, hubs, relay } = options;
  const listen = (hostname: string, port: number): Server<SocketData> => Bun.serve<SocketData>({
    hostname, port, idleTimeout: 120, maxRequestBodySize: options.maxRequestBodySize,
    async fetch(request, bunServer) {
      const { pathname } = new URL(request.url);
      // No browser page has business here.
      if (request.headers.has("origin")) return accountJson(403, { code: "origin_rejected", message: "Browser requests are not accepted here." });
      if (pathname === P2P_RELAY_CONNECT_PATH) {
        return bunServer.upgrade(request, { data: relay.accept(clientAddress(request, bunServer.requestIP(request)?.address)) }) ? undefined : accountJson(426, { code: "upgrade_required", message: "This address is for an engine's connection." });
      }
      const auth = await devices.handle(request, clientAddress(request, bunServer.requestIP(request)?.address));
      if (auth !== null) return auth;
      if (pathname === COMPUTER_LINK_PATH) {
        const computer = devices.computer(request);
        // A visitor owns no Agent here, so there is nobody their computer could be for.
        if (computer !== null && options.visitor(computer.userId)) return accountJson(403, { code: "visitor", message: VISITOR_REFUSAL });
        if (computer === null) return accountJson(401, { code: "unauthorized", message: "This computer is not signed in any more." });
        return bunServer.upgrade(request, { data: { kind: "computer", ...computer } }) ? undefined : accountJson(426, { code: "upgrade_required", message: "This address is for a computer's connection." });
      }
      if (!pathname.startsWith(`${AGENT_API_PATH}/`)) return accountJson(404, { code: "not_found", message: "Not found." });
      // Also `/meta`, which says what is installed on the server. A wake address carries its own secret.
      if (!WAKE.test(pathname) && devices.bearer(request) === null) return accountJson(401, { code: "unauthorized", message: "Sign in to this server first." });
      const response = await options.agentApi(request);
      const realtime = takeRealtime(request);
      return realtime !== null && bunServer.upgrade(request, { data: realtime }) ? undefined : response;
    },
    websocket: {
      maxPayloadLength: Math.max(COMPUTER_LINE_MAX_BYTES + 1, P2P_RELAY_MESSAGE_MAX_BYTES, REALTIME_MESSAGE_MAX_BYTES), idleTimeout: 120,
      open(socket) {
        if (socket.data.kind === "relay") { relay.open(socket as RelaySocket); return; }
        if (socket.data.kind === "realtime") { realtimeSocket.open(socket as RealtimeSocket); return; }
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
      message(socket, message) {
        if (socket.data.kind === "relay") relay.message(socket as RelaySocket, message);
        else if (socket.data.kind === "realtime") realtimeSocket.message(socket as RealtimeSocket, message);
        else socket.data.connection?.data(typeof message === "string" ? Buffer.from(message, "utf8") : message);
      },
      close(socket) { if (socket.data.kind === "relay") relay.close(socket as RelaySocket); else if (socket.data.kind === "realtime") realtimeSocket.close(socket as RealtimeSocket); else socket.data.connection?.closed(); },
    },
  });
  // Only the address people were given, so another network this computer is in does not get plain http. A name, or an address that is not an
  // interface here (a container, a forwarded port), says nothing about the interface: then all of them.
  const lan = lanHost(config);
  if (lan !== null && !Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => address === lan))) {
    const server = listen("0.0.0.0", config.port);
    return { port: server.port!, stop: async () => { await server.stop(true); } };
  }
  const server = listen("127.0.0.1", config.port);
  let direct: typeof server | null = null;
  try { direct = lan === null ? null : listen(lan, server.port!); } catch (error) { void server.stop(true); throw error; }
  return { port: server.port!, stop: async () => { await Promise.all([server.stop(true), direct?.stop(true)]); } };
}
