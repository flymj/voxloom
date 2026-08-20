import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  MessageTarget,
  SendReceipt,
  SendTarget,
  StreamStart,
  StreamUpdate,
} from "../../src/channels/contracts.ts";
import type { OutboundMessage } from "../../src/domain.ts";
import type {
  GenericRunInput,
  RuntimeRunResult,
} from "../../src/runtime/runtime-host.ts";
import { Registry } from "../../src/storage/registry.ts";

const fixtures: Array<{ root: string; registry: Registry }> = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.registry.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

export class FakeRuntime {
  readonly calls: GenericRunInput[] = [];

  constructor(private failuresRemaining = 0) {}

  async run(input: GenericRunInput): Promise<RuntimeRunResult> {
    this.calls.push(input);
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("fixture Runtime failure");
    }
    return {
      correlationId: input.correlationId,
      runtimeSessionId: `session:${input.sessionScopeId}`,
      runtimeRunId: `run:${input.correlationId}`,
      status: "completed",
      resultText: `answer:${input.message}`,
      errorText: "",
    };
  }
}

export class FakeChannel implements ChannelAdapter {
  readonly sent: Array<{ target: SendTarget; message: OutboundMessage }> = [];
  state: ChannelHealth["state"] = "ready";

  constructor(private failuresRemaining: number) {}

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  capabilities(): ChannelCapabilities {
    return { reaction: true, streamingMessage: true, directSend: true };
  }

  async react(_target: MessageTarget, _reaction: "👀"): Promise<void> {}

  async removeReaction(_target: MessageTarget, _reaction: "👀"): Promise<void> {}

  async startStream(_input: StreamStart): Promise<void> {}

  async updateStream(_input: StreamUpdate): Promise<void> {}

  health(): ChannelHealth {
    return { state: this.state, detail: "fixture", updatedAt: 0 };
  }

  async send(target: SendTarget, message: OutboundMessage): Promise<SendReceipt> {
    this.sent.push({ target, message });
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("fixture outbound failure");
    }
    return {
      providerMessageId: `sent:${this.sent.length}`,
      mode: "proactive",
    };
  }
}

export function makeDispatchFixture(
  options: { failFirstSend?: boolean; runtimeFailures?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dispatch-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  fixtures.push({ root, registry });
  registry.createConnection({
    connectionId: "c1",
    displayName: "DingTalk",
    clientId: `app-${crypto.randomUUID()}`,
    robotCode: "robot",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  const runtime = new FakeRuntime(options.runtimeFailures ?? 0);
  const channel = new FakeChannel(options.failFirstSend === true ? 1 : 0);
  const event = (
    conversationId: string,
    transportEventId: string,
    mentioned: boolean,
    text = "question",
  ) => ({
    provider: "dingtalk" as const,
    connectionId: "c1",
    transportEventId,
    conversationId,
    conversationKind: "group" as const,
    conversationTitle: conversationId,
    senderId: "user",
    senderDisplayName: "User",
    mentioned,
    messageType: "text" as const,
    text,
    occurredAt: 0,
    receivedAt: 0,
  });

  return {
    registry,
    runtime,
    channel,
    dependencies: {
      registry,
      runtime,
      channels: channel,
      workerId: "fixture-worker",
      leaseMs: 100,
      maxAttempts: 3,
    },
    bind(conversationId: string, displayName: string, instructions: string) {
      registry.discover({
        provider: "dingtalk",
        connectionId: "c1",
        conversationId,
        conversationKind: "group",
        displayName: conversationId,
        seenAt: 1,
      });
      const agent = registry.createAgent({
        displayName,
        instructions,
        modelId: "fixture:model",
        capabilityPacks: ["assistant"],
      });
      return registry.bindGroup("c1", conversationId, agent.agentId, null);
    },
    accept(conversationId: string, transportEventId: string, mentioned: boolean) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, mentioned),
      ).inboxId;
    },
    acceptMention(conversationId: string, transportEventId: string, text: string) {
      return registry.acceptEvent(
        event(conversationId, transportEventId, true, text),
      ).inboxId;
    },
  };
}
