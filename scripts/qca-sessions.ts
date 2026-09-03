// Inspects the sessions the probe created and optionally cancels them. Read-only
// unless --cancel is passed. Reads credentials from the environment; prints no secret.
//
//   bun scripts/qca-sessions.ts            list
//   bun scripts/qca-sessions.ts --cancel   list, then cancel every non-terminal one
import { FetchQcaHttpPort } from "../src/qca/http-port.ts";
import { QcaClient } from "../src/qca/qca-client.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const TERMINAL = new Set(["terminated", "cancelled", "failed", "archived"]);

function required(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`${name} must be set`);
  return value;
}

const port = new FetchQcaHttpPort({
  endpoint: required("VOXLOOM_QCA_ENDPOINT"),
  token: required("VOXLOOM_QCA_PAT"),
});
const client = new QcaClient({ port, requestTimeoutMs: REQUEST_TIMEOUT_MS });

const response = await port.send({
  method: "GET",
  path: "/sessions",
  query: { limit: 20 },
  timeoutMs: REQUEST_TIMEOUT_MS,
});
if (response.status < 200 || response.status > 299) {
  process.stdout.write(`${JSON.stringify({ status: response.status, body: response.body.slice(0, 400) }, null, 2)}\n`);
  process.exit(1);
}

const payload = JSON.parse(response.body) as { data?: unknown };
const rows = Array.isArray(payload.data) ? payload.data : [];
const sessions = rows.map((row) => {
  const item = row as Record<string, unknown>;
  const agent = item.agent as Record<string, unknown> | undefined;
  return {
    id: String(item.id ?? ""),
    status: String(item.status ?? ""),
    title: String(item.title ?? ""),
    agentVersion: typeof agent?.version === "number" ? agent.version : null,
    // The V2 answer lives here: present means the server stored what was sent.
    metadata: item.metadata ?? null,
    createdAt: item.created_at ?? null,
  };
});
process.stdout.write(`${JSON.stringify({ count: sessions.length, sessions }, null, 2)}\n`);

if (process.argv.includes("--cancel")) {
  const outcome: Record<string, string> = {};
  for (const session of sessions) {
    if (TERMINAL.has(session.status)) continue;
    if (!session.title.startsWith("voxloom probe")) continue;
    try {
      await client.cancelSession(session.id);
      outcome[session.id] = "cancelled";
    } catch (error) {
      outcome[session.id] = error instanceof Error ? error.message : String(error);
    }
  }
  process.stdout.write(`${JSON.stringify({ cancelled: outcome }, null, 2)}\n`);
}
