import { afterEach, describe, expect, test as bunTest } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { CredentialStore } from "../../src/secrets/credential-store.ts";
import { Registry } from "../../src/storage/registry.ts";
import { WorkspaceManager } from "../../src/workspaces/workspace-manager.ts";
import { openAgent, restoreSession } from "../../src/channels/workbench/client/state/actions.ts";
import { createWorkbenchRuntime } from "../../src/channels/workbench/client/state/StoreProvider.tsx";
import { activeAgent, activeConversation, createWorkbenchStore } from "../../src/channels/workbench/client/state/store.ts";
import { buildRail } from "../../src/channels/workbench/client/state/selectors.ts";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

/** Each test boots a real adapter on a loopback port; a cold or loaded machine needs longer than the 5 s default, and a timeout would also tear the server down under a still-running test. */
const test = (name: string, fn: () => Promise<void>) => bunTest(name, fn, 30_000);

// A real WorkbenchAdapter on a loopback port, driven by the client's own transport and store actions.
const app = useClientDom();
const roots: string[] = [];
const live: Array<{ adapter: WorkbenchAdapter; connectionId: string; close: () => void }> = [];

afterEach(async () => {
  for (const item of live.splice(0)) {
    await item.adapter.disconnect(item.connectionId);
    item.close();
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function boot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-workbench-live-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const first = registry.createAgent({ displayName: "幕僚长", instructions: "Answer.", modelId: "fixture:model" });
  const second = registry.createAgent({ displayName: "研发助手", instructions: "Answer.", modelId: "fixture:model" });
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => {
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { hostname: "127.0.0.1", port: 0 },
    registry,
    workspaces,
    paths,
  });
  await adapter.connect(connection);
  live.push({ adapter, connectionId: connection.connectionId, close: () => { workspaces.close(); registry.close(); } });
  const openUrl = adapter.openUrl()!;
  return { openUrl, origin: new URL(openUrl).origin, agents: [first, second] };
}

/** The browser attaches Origin to mutations; the client's api does not set it itself. */
function browserFetch(origin: string): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, { ...init, headers: { origin, ...(init?.headers as Record<string, string> | undefined) } })) as typeof fetch;
}

describe("client against a live WorkbenchAdapter", () => {
  test("operator token from the address: session restored, Agents listed, thread opened", async () => {
    const { openUrl, origin, agents } = await boot();
    app.dom().window.happyDOM.setURL(openUrl);
    const runtime = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    const { store, context } = runtime;

    await restoreSession(context);

    expect(app.dom().window.location.hash).toBe("");
    let state = store.getState();
    expect(state.auth).toMatchObject({ phase: "signed-in", mode: "operator", user: null, busy: false });
    expect(state.auth.token).toMatch(/^[0-9a-f]{32}$/);
    expect(app.dom().window.localStorage.getItem("voxloom.workbench.token")).toBe(state.auth.token);
    expect(state.session!.connectionId).toBeTruthy();
    expect(state.session!.teams).toEqual([]);
    expect(state.session!.agents.map((agent) => agent.displayName).sort()).toEqual(["幕僚长", "研发助手"].sort());
    const entry = state.session!.agents.find((agent) => agent.agentId === agents[0]!.agentId)!;
    expect(entry).toMatchObject({ conversationId: `agent:${agents[0]!.agentId}`, installationId: null, workspace: { source: "agent" } });
    expect(entry.lastMessage).toBeNull();
    expect(state.activeAgentId).toBeNull();

    const rail = buildRail({ agents: state.session!.agents, teams: state.session!.teams, filter: "", operator: true, sharingAvailable: false });
    expect(rail.direct).toHaveLength(2);
    expect(rail.rooms.visible).toBe(false);

    await openAgent(context, agents[0]!.agentId, null);
    state = store.getState();
    expect(activeAgent(state)).toMatchObject({ agentId: agents[0]!.agentId, displayName: "幕僚长" });
    const conversation = activeConversation(state)!;
    expect(conversation).toMatchObject({ loaded: true, messages: [], stream: null, busy: null, task: null });
    expect(typeof conversation.installationRevision).toBe("number");
    expect(activeAgent(state)).toMatchObject({ installationId: expect.any(String), conversationId: `agent:${agents[0]!.agentId}` });
    expect(Object.keys(state.conversations)).toEqual([`agent:${agents[0]!.agentId}`]);
  });

  test("a wrong token is refused with the operator wording and nothing is stored", async () => {
    const { origin } = await boot();
    app.dom().window.happyDOM.setURL(`${origin}/#token=${"0".repeat(32)}`);
    const { store, context } = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    await restoreSession(context);
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", screen: "operator", error: "访问令牌无效或已失效" });
    expect(store.getState().session).toBeNull();
    expect(app.dom().window.localStorage.getItem("voxloom.workbench.token")).toBeNull();
  });

  test("without a session the server's 401 lands on the plain login", async () => {
    const { origin } = await boot();
    app.dom().window.happyDOM.setURL(`${origin}/`);
    const { store, context } = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    await restoreSession(context);
    expect(store.getState().auth).toMatchObject({ phase: "signed-out", screen: "login", busy: false });
    expect(store.getState().auth.error).toBeUndefined();
  });

  test("opening an Agent the server does not know surfaces its 404", async () => {
    const { openUrl, origin } = await boot();
    app.dom().window.happyDOM.setURL(openUrl);
    const { store, context } = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    await restoreSession(context);
    const error = await openAgent(context, "no-such-agent", null).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 404 });
    expect(store.getState().activeAgentId).toBeNull();
  });
});
