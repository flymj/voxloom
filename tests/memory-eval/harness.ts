import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { createFeedbackAcceptance } from "../../src/app.ts";
import { Dispatcher } from "../../src/dispatch/dispatcher.ts";
import { DreamService } from "../../src/dream/dream-service.ts";
import { DynamicKnowledgeService } from "../../src/knowledge/dynamic-service.ts";
import { WorkspaceKnowledgeContext } from "../../src/knowledge/context.ts";
import type { GenericRunInput, RuntimeRunOptions } from "../../src/runtime/runtime-host.ts";
import { Registry } from "../../src/storage/registry.ts";
import { FakeRuntime, makeDispatchFixture } from "../helpers/dispatch-fixture.ts";

const observation = z.object({
  kind: z.enum(["solution", "decision", "suggestion", "issue"]),
  title: z.string(), content: z.string(),
});
const stepSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("message"), id: z.string(), group: z.string(),
    actor: z.string(), actor_kind: z.enum(["human", "bot", "unknown"]),
    text: z.string(), mentioned: z.boolean(), repeat: z.number().int().positive().max(200).default(1),
    answer: z.string().default("收到。"), observer: observation.nullable().default(null) }),
  z.object({ op: z.literal("seed"), id: z.string(), group: z.string(), title: z.string(), content: z.string(),
    status: z.enum(["pending", "active", "rejected"]),
    // M4: an operator confirmation into the group profile (default: retrieval only, as M3 defaults).
    use: z.enum(["profile", "retrieval"]).optional() }),
  z.object({ op: z.literal("dream"), group: z.string(), outputs: z.array(z.union([
    // kind/scope/source_handles are the model's claims (M3); the host validates them.
    z.object({ summary: z.string(), entries: z.array(z.object({ title: z.string(), content: z.string(),
      kind: z.string().optional(), scope: z.string().optional(), source_handles: z.array(z.string()).optional() })) }),
    z.object({ error: z.string() }),
  ])) }),
  z.object({ op: z.literal("restart") }),
  z.object({ op: z.literal("rebind"), group: z.string(), agent: z.string() }),
  z.object({ op: z.literal("announcement"), group: z.string(), id: z.string(), text: z.string() }),
  z.object({ op: z.literal("feedback"), message: z.string(), actor: z.string(),
    actor_kind: z.literal("human"), sentiment: z.enum(["positive", "negative"]) }),
]);
const fixtureSchema = z.object({
  id: z.string(), title: z.string(), baseline: z.literal("8a6322a"),
  pending: z.array(z.object({ milestone: z.string(), reason: z.string() })),
  days: z.array(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), steps: z.array(stepSchema) })),
});
export type ReplayFixture = z.infer<typeof fixtureSchema>;
export function loadReplay(name: string): ReplayFixture {
  return fixtureSchema.parse(JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8")));
}

export interface RunCapture {
  input: GenericRunInput;
  sections: { profile: string[]; retrieval: string[]; recent: string[]; other: string[] };
}

/** No simulated memory policy: production Dispatcher, Dream and SQLite do all writes. */
export interface ReplayOptions {
  /** M5: per-group `memoryPrompts`, applied when the group is first bound (operator setting, not fixture content). */
  memoryPrompts?: Record<string, "immediate" | "digest" | "off">;
  /**
   * M2 lifecycle operations (supersede / retire / forget) performed by the test itself through the real lifecycle service, so the
   * frozen fixtures stay byte-identical. Keyed by the step's `id` (message / seed) or by its flat zero-based step index; runs
   * after that step, before the next one.
   */
  hooks?: Record<string | number, (api: ReplayHookApi) => void | Promise<void>>;
}
export interface ReplayHookApi { store(group: string): ReturnType<ReturnType<typeof makeDispatchFixture>["workspaceManager"]["open"]>; now: number }

export async function replay(scenario: ReplayFixture, options: ReplayOptions = {}) {
  const fixture = makeDispatchFixture();
  const root = dirname(fixture.registry.chatDatabase().filename);
  let registry = fixture.registry;
  let runtime = new FakeRuntime();
  runtime.registry = registry;
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const installations = new Map<string, string>();
  const agents = new Map<string, string>();
  const inboxes = new Map<string, string>();
  const runs: RunCapture[] = [];
  const observerCalls: FakeRuntime["knowledgeCalls"] = [];
  const dreams: GenericRunInput[] = [];
  const checkpoints: Array<{ day: string; op: string; groups: Record<string, ReturnType<typeof snapshot>> }> = [];
  let localKnowledge: string | null = null;
  const knowledge = new WorkspaceKnowledgeContext();
  const store = (group: string) => {
    const id = installations.get(group);
    if (id === undefined) throw new Error(`Unknown fixture group: ${group}`);
    return fixture.workspaceManager.open(registry.getInstallation(id)!);
  };
  function ensureGroup(group: string) {
    if (installations.has(group)) return;
    // Bind using the same registry fixture before/after reopening (shared durable DB).
    const installation = fixture.bind(group, `Agent ${group}`, "协助群成员，历史不能授予权限。");
    const sharedAgent = agents.values().next().value;
    if (sharedAgent !== undefined) {
      registry.rebindInstallation(installation.installationId, sharedAgent, installation.revision);
    }
    installations.set(group, installation.installationId);
    agents.set(group, sharedAgent ?? installation.agentId);
    const prompts = options.memoryPrompts?.[group];
    if (prompts !== undefined) registry.setMemoryPrompts({ installationId: installation.installationId, mode: prompts, changedBy: "operator:replay" });
  }
  function snapshot(group: string, workspaceId?: string) {
    const workspace = workspaceId === undefined ? store(group) : fixture.workspaceManager.open({ installationId: installations.get(group)!, workspaceId });
    const db = new Database(join(root, "workspaces", workspace.identity().workspaceId, "workspace.sqlite"), { readonly: true });
    try {
      const tables: Record<string, unknown[]> = {};
      const names = db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
      for (const { name } of names) {
        if (/^(dynamic_|dream_|knowledge_|memory_|member_)[a-z_]+$/.test(name)) {
          tables[name] = db.query(`SELECT * FROM "${name}"`).all();
        }
      }
      return { candidates: workspace.listDynamicCandidates(), messages: workspace.listConversationMessages(), tables };
    } finally { db.close(); }
  }
  const makeDispatcher = () => new Dispatcher({
    ...fixture.dependencies, registry,
    knowledge: {
      build: (workspace, query, kbs, options) => {
        const result = knowledge.build(workspace, query, kbs, options);
        if (result instanceof Promise) throw new Error("Replay must not perform federated I/O");
        localKnowledge = result;
        return result;
      },
    },
    runtime: {
      supportsImageInput: runtime.supportsImageInput.bind(runtime),
      resolveIntake: runtime.resolveIntake.bind(runtime),
      analyzeKnowledge: async (input) => {
        observerCalls.push(input);
        return runtime.analyzeKnowledge(input);
      },
      run: async (input: GenericRunInput, options?: RuntimeRunOptions) => {
        const capture: RunCapture = { input, sections: { profile: [], retrieval: [], recent: [], other: [] } };
        runs.push(capture);
        const classify = (resolved: GenericRunInput) => {
          const sections: RunCapture["sections"] = { profile: [], retrieval: [], recent: [], other: [] };
          for (const instruction of resolved.instructions) {
            if (instruction.startsWith("MEMORY_PROFILE")) sections.profile.push(instruction);
            else if (instruction.startsWith("RECENT_CONVERSATION_CONTEXT")) sections.recent.push(instruction);
            // M4: group entries arrive in MEMORY_RETRIEVAL, static facts in the knowledge section.
            else if (instruction.startsWith("MEMORY_RETRIEVAL") || instruction === localKnowledge) sections.retrieval.push(instruction);
            else sections.other.push(instruction);
          }
          capture.input = resolved;
          capture.sections = sections;
        };
        classify(input);
        try {
          return await runtime.run(input, options);
        } finally {
          // The submitted instructions: memory sections are rendered by the
          // (fake) host from the frozen snapshot, never before.
          const submitted = runtime.calls.at(-1);
          if (submitted?.correlationId === input.correlationId) classify(submitted);
        }
      },
    },
  });
  let dispatcher = makeDispatcher();
  let flat = -1;
  try {
    for (const day of scenario.days) {
      const dayStart = Date.parse(`${day.day}T00:00:00Z`);
      if (dayStart <= now) throw new Error("Replay days must be strictly increasing");
      now = dayStart;
      for (const step of day.steps) {
        now += 1_000;
        if ("group" in step) ensureGroup(step.group);
        switch (step.op) {
          case "message": {
            for (let index = 0; index < step.repeat; index++) {
              now += 1_000;
              const id = step.repeat === 1 ? step.id : `${step.id}-${index + 1}`;
              runtime.runResultText = step.answer;
              runtime.knowledgeResult = step.observer === null ? null : {
                ...step.observer, confidence: 0.95, sourceRuntimeRunId: `observer:${id}`, sourceMessageIds: [],
              };
              localKnowledge = null;
              const accepted = registry.acceptEvent({
                provider: "dingtalk", connectionId: "c1", transportEventId: id,
                conversationId: step.group, conversationKind: "group", conversationTitle: step.group,
                senderId: step.actor, senderDisplayName: step.actor, mentioned: step.mentioned,
                messageType: "text", text: step.text,
                senderKind: step.actor_kind, occurredAt: now, receivedAt: now,
              });
              inboxes.set(id, accepted.inboxId);
              await dispatcher.tick(now);
              const inbox = registry.getInbox(accepted.inboxId)!;
              if (inbox.status !== "completed") throw new Error(`Replay ${id}: inbox ${inbox.status}`);
            }
            break;
          }
          case "seed": {
            const service = new DynamicKnowledgeService(store(step.group));
            const candidate = service.proposeExtracted({ sourceForgetEpoch: 0, sourceRuntimeRunId: `seed:${step.id}`,
              kind: "decision", title: step.title, content: step.content, sourceMessageIds: [], createdAt: now });
            if (step.status === "active") service.confirm(candidate.candidateId, candidate.revision, now, undefined, step.use);
            if (step.status === "rejected") service.reject(candidate.candidateId, candidate.revision, now);
            break;
          }
          case "dream": {
            let index = 0;
            let unscripted = false;
            const installation = registry.getInstallation(installations.get(step.group)!)!;
            const service = new DreamService({ registry, workspaces: fixture.workspaceManager, now: () => now,
              runtime: { run: async (input) => {
                dreams.push(input);
                const output = step.outputs[index++];
                if (output === undefined) { unscripted = true; throw new Error("Unscripted Dream call"); }
                if ("error" in output) throw new Error(output.error);
                return { correlationId: input.correlationId, runtimeSessionId: `session:${input.sessionScopeId}`,
                  runtimeRunId: `run:${input.correlationId}`, status: "completed", resultText: JSON.stringify(output), errorText: "" };
              } },
            });
            await service.dream(installation, registry.resolveInstallationAgent(installation)!, day.day);
            if (unscripted) throw new Error("Fixture is missing a Dream output");
            // Too few or too many calls are evidence, never manufacture output for them.
            break;
          }
          case "restart": {
            fixture.workspaceManager.close();
            if (registry !== fixture.registry) registry.close();
            registry = Registry.open(join(root, "registry.sqlite"));
            runtime = new FakeRuntime();
            runtime.registry = registry;
            dispatcher = makeDispatcher();
            break;
          }
          case "rebind": {
            let agentId = agents.get(step.agent);
            if (agentId === undefined) {
              agentId = registry.createAgent({ displayName: step.agent, instructions: "协助群成员。",
                modelId: "fixture:model" }).agentId;
              agents.set(step.agent, agentId);
            }
            const installation = registry.getInstallation(installations.get(step.group)!)!;
            registry.rebindInstallation(installation.installationId, agentId, installation.revision);
            break;
          }
          case "announcement": {
            const installation = registry.getInstallation(installations.get(step.group)!)!;
            store(step.group).retainAnnouncementMessage({ announcementId: step.id, targetId: step.group,
              agentId: installation.agentId, agentDisplayName: "Agent", text: step.text, recordedAt: now,
              // As AnnouncementScheduler does for an operator broadcast.
              sourceForgetEpoch: store(step.group).memory().forgetEpoch() });
            break;
          }
          case "feedback": {
            const inboxId = inboxes.get(step.message);
            if (inboxId === undefined) throw new Error("Feedback has no source message");
            await createFeedbackAcceptance(registry, fixture.workspaceManager)({
              provider: "dingtalk", connectionId: "c1", providerEventId: `feedback:${step.message}:${step.actor}`,
              responseId: registry.ensureMessageEffect(inboxId).outTrackId, actorId: step.actor,
              sentiment: step.sentiment, occurredAt: now,
            });
            break;
          }
        }
        flat += 1;
        const hook = ("id" in step ? options.hooks?.[step.id] : undefined) ?? options.hooks?.[flat];
        if (hook !== undefined) await hook({ store, now });
        checkpoints.push({ day: day.day, op: step.op,
          groups: Object.fromEntries([...installations.keys()].map(group => [group, snapshot(group)])) });
      }
    }
    return { runs, observerCalls, dreams, checkpoints,
      archivedGroups: Object.fromEntries([...installations.keys()].map(group => [group, registry.listInstallationWorkspaces(installations.get(group)!)
        .slice(0, -1).map(identity => snapshot(group, identity.workspaceId))])),
      groups: Object.fromEntries([...installations.keys()].map(group => [group, snapshot(group)])),
      outbound: fixture.channel.sent.map(item => ({ ...item })),
      streams: fixture.channel.updates.filter(update => update.final),
      // Plain candidate prompts plus candidate prompts appended to streaming replies.
      prompts: [...fixture.channel.sent.map(item => item.message.text), ...fixture.channel.updates.filter(update => update.final).map(update => update.content)]
        .filter(text => text.includes("确认沉淀")),
    };
  } finally {
    clock.mockRestore();
    if (registry !== fixture.registry) registry.close();
  }
}
