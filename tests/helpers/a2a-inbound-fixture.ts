// Shared fixtures of the A2A tests: the scripted-model helpers and the REAL inbound A2A server (A2aInboundServer over a
// Bun.serve listener, a scripted model behind a published Agent). Moved out of a2a-handrolled-peer.test.ts so
// tests/agent-client-a2a.test.ts drives the same server. Cleanups are registered on the array the caller passes.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { A2aInboundServer, type A2aClientIdentity } from "../../src/accounts/personal-tools/a2a-server.ts";
import type { PersonalAgentView, PersonalTaskView } from "../../src/accounts/personal-tools/http-contract.ts";
import type { PersonalActionDriver } from "../../src/accounts/personal-tools/action-driver.ts";
import { PersonalToolsService } from "../../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { DEFAULT_AGENT_SERVICE_PROFILE } from "../../src/domain.ts";
import { RuntimeHost } from "../../src/runtime/runtime-host.ts";
import { Registry } from "../../src/storage/registry.ts";
import { checkedDeliveryAnswer } from "./checked-delivery.ts";
import { removeAccountTestRoot } from "./plugin-account.ts";

export type Cleanups = Array<() => void | Promise<void>>;
export const USER = "11111111-1111-4111-8111-111111111111";

export const toolCall = (name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};

export const modelsFile = (paths: ReturnType<typeof resolvePaths>) => {
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
};

export const ASK = { tool: "ask", args: { prompt: "Which project?" } } as const;
export const FINAL = "Final answer for the client.";

export async function inboundFixture(cleanups: Cleanups) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "a2a-handrolled-in-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief. SECRET-INSTRUCTIONS" });
  modelsFile(paths);
  const hold = new Set<string>();
  /** The latest request text the scripted model saw per marker. */
  const seenInput: Record<string, string> = {};
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const text = JSON.stringify(request.messages);
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const marker = /MARK-\d+/u.exec(text)?.[0];
      if (marker !== undefined) seenInput[marker] = text;
      if (marker === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      for (let i = 0; i < 400 && hold.has(marker) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25);
      const index = request.messages.filter(m => m.role === "tool").length;
      if (marker === "MARK-4" && index === 0) { yield* toolCall("ask_user_question", ASK.args, "call-ask"); return; }
      for (const part of ["Final answer ", "for the ", "client."]) yield { kind: "model.content.delta", payload: { delta: part } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: { callableAgents: () => [] }, // turns on the collaboration store, hence artifact import
    execution: {
      paths, driver,
      inProcessForTests: { runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution, generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => { hold.clear(); }, () => host!.close());
  const view = (): PersonalAgentView => ({ ownerAccountId: USER, agentId: agent.agentId, revision: agent.revision, name: "Assistant", access: "off",
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "Helps with tasks", specialty: "ops" }, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: true, maxTaskRuntimeSeconds: 300 });
  const grant = [{ ownerAccountId: USER, agentId: agent.agentId }];
  const tokens: Record<string, A2aClientIdentity> = {
    "vlu_token-a": { tokenId: "tok-a", userId: USER, agents: grant },
    "vlu_token-b": { tokenId: "tok-b", userId: USER, agents: grant },
    /** A valid key that is granted no Agent: the endpoint answers 403. */
    "vlu_token-none": { tokenId: "tok-none", userId: USER, agents: [] },
  };
  let server: A2aInboundServer | null = null;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: async request => (await server!.handle(request)) ?? new Response("nope", { status: 404 }) });
  cleanups.push(() => http.stop(true));
  const base = `http://127.0.0.1:${http.port}`;
  server = new A2aInboundServer({
    origin: base, service, store: service.a2aInbound(), publishedTtlMs: 0, pollMs: 40,
    authenticate: request => tokens[/^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""] ?? null,
    resolveAgent: () => view(),
    publishedAgent: id => id === agent.agentId ? { ownerAccountId: USER, view: view() } : null,
  });
  service.setRunEventRetain(id => server!.retains(id));
  const cardUrl = `${base}/a2a/agents/${agent.agentId}/.well-known/agent-card.json`;
  const auth = (token = "vlu_token-a") => ({ Authorization: `Bearer ${token}` });
  /** The raw client: discover the RPC URL from the Card exactly as an integrator would. */
  const discover = async () => {
    const card = await (await fetch(cardUrl)).json() as { supportedInterfaces: Array<{ url: string }> };
    return { card, rpcUrl: card.supportedInterfaces[0]!.url };
  };
  const until = async (id: string, pick: (v: PersonalTaskView) => boolean) => {
    for (let i = 0; i < 800; i += 1) { const v = await service.task(USER, id); if (pick(v)) return v; await Bun.sleep(25); }
    throw new Error("timeout");
  };
  const agentUrl = `${base}/a2a/agents/${agent.agentId}`;
  return { service, hold, seenInput, discover, auth, until, inbound: service.a2aInbound(), base, agentUrl, cardUrl, agent };
}

