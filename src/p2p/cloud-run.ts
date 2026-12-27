/** Private Cloud Run pilot. No account server, local API, directory or task store. */
import { isEngineId, isPublicKey } from "../groups/identity.ts";
import { createP2pRelay, P2P_RELAY_CONNECT_PATH, P2P_RELAY_MESSAGE_MAX_BYTES, type RelaySocketData } from "./relay-server.ts";

export interface CloudRelayOptions {
  members: readonly { engineId: string; publicKey: string }[];
  host?: string;
  port?: number;
  maxEngines?: number;
  publicReady?: boolean;
}

const MAX_ENGINES = 16;
const HANDSHAKE_SLOTS = 8;
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const rejected = (status: number) => new Response(null, { status, headers });

function membership(input: unknown): Map<string, string> {
  const invalid = () => new Error("Invalid VOXLOOM_RELAY_MEMBERS");
  if (!Array.isArray(input) || !input.length || input.length > 64) throw invalid();
  const result = new Map<string, string>();
  const keys = new Set<string>();
  for (const row of input) {
    if (!row || typeof row !== "object" || Object.keys(row).length !== 2) throw invalid();
    const { engineId, publicKey } = row;
    if (!isEngineId(engineId) || !isPublicKey(publicKey) || Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey ||
        result.has(engineId) || keys.has(publicKey)) throw invalid();
    result.set(engineId, publicKey);
    keys.add(publicKey);
  }
  return result;
}

export function startCloudRelay(options: CloudRelayOptions) {
  const membersOnly = membership(options.members);
  const maxEngines = options.maxEngines ?? MAX_ENGINES;
  if (!Number.isInteger(maxEngines) || maxEngines < 1 || maxEngines > MAX_ENGINES) throw new Error("Invalid relay capacity");
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid relay port");
  const relay = createP2pRelay({ membersOnly, maxEngines });
  let stopping: Promise<void> | undefined;
  const server = Bun.serve<RelaySocketData>({
    hostname: host,
    port,
    development: false,
    fetch(request, srv) {
      if (stopping) return rejected(503);
      const url = new URL(request.url);
      if (request.method !== "GET" || url.search) return rejected(404);
      if (url.pathname === "/startupz" || url.pathname === "/healthz" || url.pathname === "/relay/v1/health") {
        return Response.json({ ok: true }, { headers });
      }
      if (url.pathname === "/relay/v1/readiness" && options.publicReady === true) {
        return Response.json({ ready: true, protocol: "voxloom.pm-relay.v1", admission: "signed-members.v1" }, { headers });
      }
      if (url.pathname !== P2P_RELAY_CONNECT_PATH) return rejected(404);
      // Includes unauthenticated sockets. Reserve room to replace a connection after a network change.
      if (srv.pendingWebSockets >= maxEngines + HANDSHAKE_SLOTS) return rejected(503);
      if (srv.upgrade(request, { data: relay.accept("") })) return;
      return rejected(400);
    },
    error: () => rejected(500),
    websocket: {
      idleTimeout: 120,
      maxPayloadLength: P2P_RELAY_MESSAGE_MAX_BYTES,
      backpressureLimit: 2 * P2P_RELAY_MESSAGE_MAX_BYTES,
      closeOnBackpressureLimit: true,
      open: relay.open,
      message: relay.message,
      close: relay.close,
    },
  });
  const boundPort = server.port ?? port;
  return {
    port: boundPort,
    origin: `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${boundPort}`,
    close(): Promise<void> {
      if (!stopping) {
        relay.shutdown();
        // Also terminate pending handshakes and idle HTTP connections within the platform's exit window.
        stopping = server.stop(true);
      }
      return stopping;
    },
  };
}

export function cloudRelayOptions(env: Record<string, string | undefined>): CloudRelayOptions {
  const port = env.PORT ?? "8080";
  if (!/^[1-9][0-9]{0,4}$/u.test(port) || Number(port) > 65535) throw new Error("Invalid PORT");
  let raw: unknown;
  try { raw = JSON.parse(env.VOXLOOM_RELAY_MEMBERS ?? ""); }
  catch { throw new Error("Invalid VOXLOOM_RELAY_MEMBERS"); }
  const members = Array.from(membership(raw), ([engineId, publicKey]) => ({ engineId, publicKey }));
  if (env.VOXLOOM_PM_PUBLIC_READY !== undefined && !["0", "1"].includes(env.VOXLOOM_PM_PUBLIC_READY)) throw new Error("Invalid VOXLOOM_PM_PUBLIC_READY");
  return { host: "0.0.0.0", port: Number(port), members, ...(env.VOXLOOM_PM_PUBLIC_READY === "1" ? { publicReady: true } : {}) };
}

if (import.meta.main) {
  try {
    const relay = startCloudRelay(cloudRelayOptions(process.env));
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void relay.close().catch(() => { process.exitCode = 1; });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    console.log('{"event":"relay_ready"}');
  } catch {
    console.error('{"event":"relay_start_failed"}');
    process.exitCode = 1;
  }
}
