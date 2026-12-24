import { describe, expect, test } from "bun:test";
import { handleContactsRoute } from "../src/agents/api/contacts-http.ts";
import { AGENT_API_ACCOUNT_EVENTS, AGENT_API_CONTACTS, AGENT_API_ROUTES, AgentApiError } from "../src/agents/api/contract.ts";
import { createContactLinkHandler } from "../src/contacts/link-server.ts";
import { CONTACT_REASONS } from "../src/contacts/model.ts";
import { ContactService, type ContactPeerAddress } from "../src/contacts/service.ts";
import { ContactStore } from "../src/contacts/store.ts";
import { createEngineIdentity } from "../src/groups/identity.ts";

function pair() {
  const handlers = new Map<string, (request: Request) => Promise<Response | null>>();
  const transport = (peer: ContactPeerAddress): typeof fetch => (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const handle = handlers.get(`${url.origin}|${peer.certPin}`);
    if (handle === undefined) throw new Error("unreachable");
    return (await handle(new Request(url.toString(), init as RequestInit))) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  const make = (name: string, pin: string) => {
    const origin = `https://${name}.lan:47822`;
    const service = new ContactService({
      store: ContactStore.open(":memory:"), engine: { identity: createEngineIdentity(), publicLink: { origin, certPin: pin } },
      directory: { accountLabel: id => id.toUpperCase(), accountEnabled: () => true }, transport, resolveAddress: async () => ({ decision: "ok", addresses: [] }),
    });
    handlers.set(`${origin}|${pin}`, createContactLinkHandler(service));
    return service;
  };
  return { ada: make("ada", "a".repeat(64)), bo: make("bo", "b".repeat(64)) };
}

/** Calls the route as the Agent API would, after authentication and the preset check. */
async function call(service: ContactService, accountId: string, method: string, path: string, body?: Record<string, unknown>, address: "ok" | "private" | "host" | "special" = "ok") {
  const url = new URL(`https://engine.local/api/agent/v1${path}`);
  const rest = url.pathname.slice("/api/agent/v1".length).split("/").slice(1);
  try {
    const response = await handleContactsRoute({
      request: new Request(url.toString(), { method }), url, rest, accountId, service,
      body: async allowed => {
        const given = body ?? {};
        const unknown = Object.keys(given).find(key => !allowed.includes(key));
        if (unknown !== undefined) throw new AgentApiError("invalid_request", `Unknown field ${unknown}.`);
        return given;
      },
      checkAddress: async (_url, options) => address === "special" ? "private" : address === "private" && options.allowPrivate === true ? "ok" : address,
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  } catch (error) {
    if (error instanceof AgentApiError) return { status: error.status, body: { code: error.code, toolCode: error.toolCode, message: error.message } as Record<string, any> };
    throw error;
  }
}

describe("contacts routes", () => {
  test("card, preview, connect, accept and list, end to end through the routes", async () => {
    const { ada, bo } = pair();
    const created = await call(ada, "ada", "POST", "/contacts/invites", { note: "Platform team" });
    expect(created.status).toBe(201);
    expect(Object.keys(created.body.invite).sort()).toEqual([...AGENT_API_CONTACTS.createdInviteKeys]);
    const code = created.body.invite.code as string;

    const preview = await call(bo, "bo", "POST", "/contacts/preview", { code });
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toMatchObject({ peer: { displayName: "ADA" }, existing: null, privateAddress: false, note: "Platform team" });

    const connected = await call(bo, "bo", "POST", "/contacts/connect", { code });
    expect(connected.status).toBe(201);
    expect(connected.body.contact.state).toBe("pending_out");
    for (const key of AGENT_API_CONTACTS.contactViewKeys) expect(connected.body.contact).toHaveProperty(key);

    const listed = await call(ada, "ada", "GET", "/contacts");
    const request = listed.body.contacts[0];
    expect(request).toMatchObject({ state: "pending_in", direction: "in", peer: { displayName: "BO" } });
    const accepted = await call(ada, "ada", "POST", `/contacts/${request.contactId}/accept`);
    expect(accepted.body.contact.state).toBe("active");
    expect((await call(bo, "bo", "GET", `/contacts/${connected.body.contact.contactId}`)).body.contact.state).toBe("active");

    const invites = await call(ada, "ada", "GET", "/contacts/invites");
    expect(invites.body.invites[0]).toMatchObject({ state: "used", note: "Platform team" });
    const synced = await call(bo, "bo", "POST", "/contacts/sync");
    expect(synced.body.contacts).toHaveLength(1);

    const removed = await call(bo, "bo", "DELETE", `/contacts/${connected.body.contact.contactId}`);
    expect(removed.body.contact).toMatchObject({ state: "removed", endedBy: "you" });
  });

  test("a private address needs allowPrivate; a forbidden one is refused", async () => {
    const { ada, bo } = pair();
    const code = (await call(ada, "ada", "POST", "/contacts/invites", {})).body.invite.code;
    expect((await call(bo, "bo", "POST", "/contacts/preview", { code }, "private")).body.preview.privateAddress).toBe(true);
    const refused = await call(bo, "bo", "POST", "/contacts/connect", { code }, "private");
    expect(refused).toMatchObject({ status: 400, body: { toolCode: "private_address" } });
    expect((await call(bo, "bo", "POST", "/contacts/connect", { code, allowPrivate: true }, "private")).status).toBe(201);
    const other = (await call(ada, "ada", "POST", "/contacts/invites", {})).body.invite.code;
    expect(await call(bo, "bo", "POST", "/contacts/connect", { code: other }, "host")).toMatchObject({ status: 400, body: { toolCode: "invalid_link" } });
    // Link-local / metadata, unspecified, multicast: "private" to the policy even with allowPrivate. Never offered as a LAN choice.
    expect(await call(bo, "bo", "POST", "/contacts/preview", { code: other }, "special")).toMatchObject({ status: 400, body: { toolCode: "invalid_link" } });
    expect(await call(bo, "bo", "POST", "/contacts/connect", { code: other, allowPrivate: true }, "special")).toMatchObject({ status: 400, body: { toolCode: "invalid_link" } });
    expect(await call(bo, "bo", "POST", "/contacts/connect", { code: other }, "special")).toMatchObject({ status: 400, body: { toolCode: "invalid_link" } });
  });

  test("refusals keep the closed code set and carry their own reason", async () => {
    const { ada, bo } = pair();
    expect(await call(bo, "bo", "POST", "/contacts/connect", { code: "nonsense" })).toMatchObject({ status: 400, body: { code: "invalid_request", toolCode: "invalid_code" } });
    expect(await call(bo, "bo", "GET", "/contacts/ct_0000000000000000000000")).toMatchObject({ status: 404, body: { code: "not_found" } });
    expect(await call(bo, "bo", "PUT", "/contacts")).toMatchObject({ status: 405 });
    expect(await call(bo, "bo", "POST", "/contacts/invites", { expiresInDays: 99 })).toMatchObject({ status: 400 });
    expect(await call(bo, "bo", "POST", "/contacts/invites", { color: "red" })).toMatchObject({ status: 400 });
    const invite = (await call(ada, "ada", "POST", "/contacts/invites", {})).body.invite;
    expect((await call(ada, "ada", "DELETE", `/contacts/invites/${invite.inviteId}`)).body.invite.state).toBe("revoked");
    expect(await call(bo, "bo", "POST", "/contacts/connect", { code: invite.code })).toMatchObject({ status: 403, body: { code: "not_granted", toolCode: "invite_revoked" } });
    // Another account cannot read or answer someone else's contacts.
    const sent = (await call(bo, "bo", "POST", "/contacts/connect", { code: (await call(ada, "ada", "POST", "/contacts/invites", {})).body.invite.code })).body.contact;
    expect(await call(bo, "mallory", "GET", `/contacts/${sent.contactId}`)).toMatchObject({ status: 404 });
  });

  test("the contract lists every route, reason and the account event", () => {
    const paths = AGENT_API_ROUTES.filter(route => route.path.startsWith("/contacts")).map(route => `${route.method} ${route.path}`).sort();
    expect(paths).toEqual([
      "DELETE /contacts/:id", "DELETE /contacts/invites/:id", "GET /contacts", "GET /contacts/:id", "GET /contacts/:id/grants",
      "GET /contacts/:id/peer-agents", "GET /contacts/:id/peer-agents/:agentId/card", "GET /contacts/group-invites", "GET /contacts/invites",
      "POST /contacts/:id/accept", "POST /contacts/:id/chat", "POST /contacts/:id/decline", "POST /contacts/:id/group-invites",
      "POST /contacts/:id/peer-agents/:agentId/rpc", "POST /contacts/connect", "POST /contacts/friend-code", "POST /contacts/group-invites/:inviteId/accept",
      "POST /contacts/group-invites/:inviteId/decline", "POST /contacts/invites", "POST /contacts/preview", "POST /contacts/request", "POST /contacts/sync",
      "PUT /contacts/:id/grants",
    ]);
    expect(AGENT_API_CONTACTS.reasons).toEqual([...CONTACT_REASONS]);
    expect([...AGENT_API_CONTACTS.reasons]).toEqual([...AGENT_API_CONTACTS.reasons].sort());
    expect(AGENT_API_ACCOUNT_EVENTS.eventTypes).toContain("contact.changed");
    expect(AGENT_API_ACCOUNT_EVENTS.managementOnly).toContain("contact.changed");
    expect(AGENT_API_ACCOUNT_EVENTS.keys["contact.changed"]).toEqual(["contactId"]);
  });
});
