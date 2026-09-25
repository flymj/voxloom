import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatStore } from "../src/chat/store.ts";
import {
  ChatCoordinator,
  type ChatExecutionPort,
} from "../src/chat/coordinator.ts";
import type { PublishedAgent } from "../src/chat/model.ts";
const dbs: Database[] = [];
afterEach(() => dbs.splice(0).forEach((db) => db.close()));
function fixture() {
  const db = new Database(":memory:");
  dbs.push(db);
  const store = new ChatStore(db);
  const user = {
    userId: "bob",
    username: "bob",
    displayName: "Bob",
    enabled: true,
  };
  const agent: PublishedAgent = {
    id: "agent:alice:helper",
    kind: "agent",
    handle: "helper",
    displayName: "Helper",
    ownerAccountId: "alice",
    agentId: "helper",
    ownerDisplayName: "Alice",
    pzoneAccess: "public",
    online: true,
    revision: 1,
  };
  const room = store.openDirect(user, agent);
  const { run } = store.admit(user, room.id, "hello", "one", agent);
  return { store, room, run, user, agent };
}
test("coordinator delivers persisted worker outputs and completes a run", async () => {
  const f = fixture();
  const port: ChatExecutionPort = {
    dispatch: async () => {},
    cancel: async () => {},
    poll: async () => ({
      events: [
        {
          sequence: 1,
          output: {
            messageKey: "reply",
            body: "Actual worker answer",
            state: "published",
            streamId: "reply",
            streamSeq: 1,
          },
        },
      ],
      complete: true,
    }),
  };
  const coordinator = new ChatCoordinator(
    f.store,
    { list: () => [f.agent], get: () => f.agent },
    port,
  );
  await coordinator.tick();
  expect(
    f.store.messages(f.user.userId, f.room.id).messages.map((m) => m.body),
  ).toEqual(["hello", "Actual worker answer"]);
  expect(f.store.getRun(f.run.runId)?.status).toBe("completed");
  coordinator.close();
});
test("revocation during in-flight worker polling blocks history and remains cancelled after republication", async () => {
  const f = fixture();
  const polling = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const port: ChatExecutionPort = {
    dispatch: async () => {},
    cancel: async () => {},
    poll: async () => {
      polling.resolve();
      await release.promise;
      return {
        events: [
          {
            sequence: 1,
            output: {
              messageKey: "reply",
              body: "must stay private",
              state: "published",
              streamId: "reply",
              streamSeq: 1,
            },
          },
        ],
        complete: true,
      };
    },
  };
  const coordinator = new ChatCoordinator(
    f.store,
    { list: () => [f.agent], get: () => f.agent },
    port,
  );
  const pending = coordinator.tick();
  await polling.promise;
  f.agent.revision = 2;
  release.resolve();
  await pending;
  expect(f.store.getRun(f.run.runId)?.status).toBe("cancelled");
  f.agent.revision = 3;
  await coordinator.tick();
  expect(
    f.store.messages(f.user.userId, f.room.id).messages.map((m) => m.body),
  ).toEqual(["hello"]);
  coordinator.close();
});

test("per-trigger cancellation reaches the worker during polling without stopping another run", async () => {
  const f = fixture();
  const other = f.store.admit(f.user, f.room.id, "another question", "two", f.agent);
  const polling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancelled: string[] = [];
  const port: ChatExecutionPort = {
    dispatch: async () => {},
    cancel: async run => { cancelled.push(run.runId); },
    poll: async run => {
      if (run.runId !== f.run.runId) return { events: [], complete: false };
      polling.resolve();
      await release.promise;
      return { events: [{ sequence: 1, output: {
        messageKey: "reply", body: "late answer", state: "published", streamId: "reply", streamSeq: 1,
      } }], complete: true };
    },
  };
  const coordinator = new ChatCoordinator(f.store, { list: () => [f.agent], get: () => f.agent }, port);
  const pending = coordinator.tick();
  await polling.promise;
  expect(f.store.cancelMessageRuns(f.user.userId, f.room.id, f.run.messageId)).toBe(1);
  release.resolve();
  await pending;

  expect(cancelled).toEqual([f.run.runId]);
  expect(f.store.pendingCancellations()).toEqual([]);
  expect(f.store.getRun(other.run.runId)?.status).toBe("running");
  expect(f.store.messages(f.user.userId, f.room.id).messages.some(message => message.body === "late answer")).toBe(false);
  coordinator.close();
});

test("cancellation is retried durably after a worker transport failure", async () => {
  const f = fixture();
  let attempts = 0;
  const port: ChatExecutionPort = {
    dispatch: async () => {},
    poll: async () => ({ events: [], complete: false }),
    cancel: async () => {
      if (++attempts === 1) throw new Error("temporary outage");
    },
  };
  const coordinator = new ChatCoordinator(
    f.store,
    { list: () => [], get: () => null },
    port,
  );
  await coordinator.tick();
  expect(f.store.pendingCancellations()).toHaveLength(1);
  await coordinator.tick();
  expect(f.store.pendingCancellations()).toHaveLength(0);
  expect(attempts).toBe(2);
  coordinator.close();
});

test("a permanent malformed worker response stops the run with a safe visible failure", async () => {
  const f = fixture();
  let cancellations = 0;
  const { ChatError } = await import("../src/chat/model.ts");
  const port: ChatExecutionPort = {
    dispatch: async () => {},
    poll: async () => {
      throw new ChatError(502, "invalid_worker_response");
    },
    cancel: async () => {
      cancellations++;
    },
  };
  const coordinator = new ChatCoordinator(
    f.store,
    { list: () => [f.agent], get: () => f.agent },
    port,
  );
  await coordinator.tick();
  expect(f.store.getRun(f.run.runId)?.status).toBe("failed");
  expect(
    f.store.messages(f.user.userId, f.room.id).messages.at(-1),
  ).toMatchObject({ state: "failed" });
  expect(cancellations).toBe(1);
  await coordinator.tick();
  expect(cancellations).toBe(1);
  coordinator.close();
});

test("published Agent mentions relay with the human sponsor and all shared history", async () => {
  const f = fixture();
  f.store.cancel(f.run.runId);
  const second: PublishedAgent = { ...f.agent, id: "agent:alice:second", agentId: "second", handle: "second" };
  const room = f.store.createGroup(f.user, { title: "Shared", humans: [], agents: [f.agent, second] });
  const handles = room.members.filter(m => m.kind === "agent");
  f.store.admitMessage(f.user, room.id, "Unmentioned human context", "plain", []);
  const admitted = f.store.admitMessage(f.user, room.id, `@${handles[0]!.handle} begin`, "start", [f.agent]);
  const dispatched: import("../src/chat/model.ts").ChatRun[] = [];
  const reply = `My reasoning. @${handles[1]!.handle} please continue`;
  const port: ChatExecutionPort = {
    dispatch: async run => { dispatched.push(run); },
    cancel: async () => {},
    poll: async run => ({ events: [{ sequence: 1, output: { messageKey: "reply", body: run.agentId === f.agent.agentId ? reply : "Finished", state: "published", streamId: "reply", streamSeq: 1 } }], complete: true }),
  };
  const directory = { list: () => [f.agent, second], get: (_user: string, ref: { agentId: string }) => [f.agent, second].find(a => a.agentId === ref.agentId) ?? null };
  const coordinator = new ChatCoordinator(f.store, directory, port);
  await coordinator.tick();
  await coordinator.tick();
  await coordinator.tick();
  const target = dispatched.find(run => run.agentId === second.agentId)!;
  expect(target).toBeDefined();
  expect(target.author.id).toBe(f.agent.id);
  expect(target.initiatorUserId).toBe(f.user.userId);
  expect(target.chainId).toBe(admitted.runs[0]!.chainId);
  expect(target.context!.messages.map(m => m.body)).toEqual(["Unmentioned human context", `@${handles[0]!.handle} begin`, reply]);
  expect(dispatched).toHaveLength(2);
  expect(f.store.messages(f.user.userId, room.id).messages.map(m => m.body)).toEqual(["Unmentioned human context", `@${handles[0]!.handle} begin`, reply, "Finished"]);
  coordinator.close();
});

test("removing a target during polling prevents late output and any automatic relay", async () => {
  const f = fixture();
  f.store.cancel(f.run.runId);
  const room = f.store.createGroup(f.user, { title: "Revocation", humans: [], agents: [f.agent] });
  const admitted = f.store.admitMessage(f.user, room.id, "go", "start", [f.agent]);
  const polling = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const port: ChatExecutionPort = {
    dispatch: async () => {}, cancel: async () => {},
    poll: async () => { polling.resolve(); await release.promise; return { events: [{ sequence: 1, output: { messageKey: "reply", body: "must not appear @a1", state: "published" as const, streamId: "reply", streamSeq: 1 } }], complete: true }; },
  };
  const coordinator = new ChatCoordinator(f.store, { list: () => [f.agent], get: () => f.agent }, port);
  const pending = coordinator.tick();
  await polling.promise;
  f.store.removeMember(f.user.userId, room.id, f.agent.id);
  release.resolve();
  await pending;
  await coordinator.tick();
  expect(f.store.getRun(admitted.runs[0]!.runId)!.status).toBe("cancelled");
  expect(f.store.messages(f.user.userId, room.id).messages.map(m => m.body)).toEqual(["go"]);
  expect(f.store.activeRuns()).toHaveLength(0);
  coordinator.close();
});

test("an already admitted Agent uses names from its immutable snapshot after room names migrate", async () => {
  const f = fixture();
  f.store.cancel(f.run.runId);
  const second: PublishedAgent = { ...f.agent, id: "agent:alice:second", agentId: "second", displayName: "Second" };
  const room = f.store.createGroup(f.user, { title: "Migration", humans: [], agents: [f.agent, second] });
  const original = room.members.filter(member => member.kind === "agent");
  const admitted = f.store.admitMessage(f.user, room.id, `@${original[0]!.handle} begin`, "begin", [f.agent]);
  f.store.db.query("UPDATE chat_member_handles SET handle=? WHERE room_id=? AND actor_id=?").run("New second name", room.id, second.id);
  // The old recipient name now belongs to another current member. Routing must
  // still use the immutable snapshot, rather than whichever name resolves now.
  f.store.db.query("UPDATE chat_member_handles SET handle=? WHERE room_id=? AND actor_id=?").run(original[1]!.handle, room.id, f.agent.id);
  const dispatched: import("../src/chat/model.ts").ChatRun[] = [];
  const coordinator = new ChatCoordinator(f.store, {
    list: () => [f.agent, second],
    get: (_user, ref) => [f.agent, second].find(agent => agent.id === `agent:${ref.ownerAccountId}:${ref.agentId}`) ?? null,
  }, {
    dispatch: async run => { dispatched.push(run); }, cancel: async () => {},
    poll: async run => ({ complete: true, events: [{ sequence: 1, output: {
      messageKey: "reply", streamId: "reply", streamSeq: 1, state: "published",
      body: run.agentId === f.agent.agentId ? `@${original[1]!.handle} continue` : "Done",
    } }] }),
  });
  await coordinator.tick(); await coordinator.tick();
  expect(dispatched.map(run => run.agentId)).toEqual([f.agent.agentId, second.agentId]);
  expect(f.store.getRun(admitted.runs[0]!.runId)!.context!.members).toEqual(room.members);
  expect(dispatched[1]!.context!.members.find(member => member.id === second.id)!.handle).toBe("New second name");
  coordinator.close();
});
