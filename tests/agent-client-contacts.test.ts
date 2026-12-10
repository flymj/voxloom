// The SDK's contact calls, end to end: each person's client talks to their own engine's `/contacts` routes, and the two engines talk over
// the contact link. Authentication and the preset check of the Agent API are outside this test (tests/agent-api-contacts.test.ts covers routes).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { handleContactsRoute } from "../src/agents/api/contacts-http.ts";
import { AgentApiError as ServerError } from "../src/agents/api/contract.ts";
import { createContactLinkHandler } from "../src/contacts/link-server.ts";
import { ContactService, type ContactPeerAddress } from "../src/contacts/service.ts";
import { ContactStore } from "../src/contacts/store.ts";
import { createEngineIdentity } from "../src/groups/identity.ts";
import { ACCOUNT_EVENT_TYPES, CONTACT_CODE_PREFIX, CONTACT_INVITE_STATES, CONTACT_REASONS, CONTACT_STATES, createAgentClient, supportsContacts, type Meta } from "../sdk/agent-client/src/index.ts";

const contract = JSON.parse(readFileSync(join(resolve(import.meta.dir, ".."), "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
const sorted = (values: readonly string[]): string[] => [...values].sort();

test("the SDK's contact constants equal the contract", () => {
  expect(CONTACT_CODE_PREFIX).toBe(contract.contacts.codePrefix);
  expect(sorted(CONTACT_STATES)).toEqual(contract.contacts.states);
  expect(sorted(CONTACT_INVITE_STATES)).toEqual(contract.contacts.inviteStates);
  expect(sorted(CONTACT_REASONS)).toEqual(contract.contacts.reasons);
  expect(sorted(ACCOUNT_EVENT_TYPES)).toEqual(contract.accountEvents.eventTypes);
  expect(supportsContacts({ capabilities: { contacts: true } } as unknown as Meta)).toBe(true);
  expect(supportsContacts({ capabilities: {} } as unknown as Meta)).toBe(false);
});

test("two people become contacts through their own clients", async () => {
  const links = new Map<string, (request: Request) => Promise<Response | null>>();
  const transport = (peer: ContactPeerAddress): typeof fetch => (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const handle = links.get(`${url.origin}|${peer.certPin}`);
    if (handle === undefined) throw new Error("unreachable");
    return (await handle(new Request(url.toString(), init as RequestInit))) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  const engine = (name: string, pin: string, account: string) => {
    const origin = `https://${name}.example:47822`;
    const service = new ContactService({ store: ContactStore.open(":memory:"), engine: { identity: createEngineIdentity(), publicLink: { origin, certPin: pin } }, directory: { accountLabel: id => id, accountEnabled: () => true }, transport, resolveAddress: async () => ({ decision: "ok", addresses: [] }) });
    links.set(`${origin}|${pin}`, createContactLinkHandler(service));
    // The person's own engine, as the Agent API serves it to their client.
    const apiFetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      const rest = url.pathname.slice("/api/agent/v1".length).split("/").slice(1).map(decodeURIComponent);
      const text = await request.text();
      try {
        return await handleContactsRoute({ request, url, rest, accountId: account, service, body: async () => text === "" ? {} : JSON.parse(text), checkAddress: async () => "ok" });
      } catch (error) {
        if (error instanceof ServerError) return Response.json({ code: error.code, message: error.message, ...(error.toolCode === undefined ? {} : { details: { toolCode: error.toolCode } }) }, { status: error.status });
        throw error;
      }
    }) as typeof fetch;
    return createAgentClient({ origin: `http://${name}.local`, token: "vlu_" + "x".repeat(43), fetch: apiFetch });
  };
  const ada = engine("ada", "a".repeat(64), "ada");
  const bo = engine("bo", "b".repeat(64), "bo");

  const card = await ada.createContactInvite!({ note: "IPD pilot" });
  expect(card.code.startsWith(CONTACT_CODE_PREFIX)).toBe(true);
  expect((await bo.previewContactCard!(card.code)).peer.displayName).toBe("ada");
  const sent = await bo.connectContact!(card.code);
  expect(sent.state).toBe("pending_out");
  const [request] = await ada.listContacts!();
  expect(request).toMatchObject({ state: "pending_in", peer: { displayName: "bo" }, note: "IPD pilot" });
  expect((await ada.acceptContact!(request!.contactId)).state).toBe("active");
  expect((await bo.getContact!(sent.contactId)).state).toBe("active");
  expect((await ada.contactInvites!())[0]!.state).toBe("used");
  expect((await bo.syncContacts!())).toHaveLength(1);
  await expect(bo.connectContact!("vxc1_broken_00000000")).rejects.toMatchObject({ code: "invalid_request" });
  expect((await ada.removeContact!(request!.contactId)).state).toBe("removed");
  expect((await bo.getContact!(sent.contactId))).toMatchObject({ state: "removed", endedBy: "them" });
  const spare = await ada.createContactInvite!();
  expect((await ada.revokeContactInvite!(spare.inviteId)).state).toBe("revoked");
});
