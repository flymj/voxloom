import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  resolveWorkspacePaths,
  WorkspaceIdentityMismatchError,
  WorkspaceStore,
} from "../src/workspaces/workspace-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workspaces-"));
  roots.push(root);
  return root;
}

test("workspace paths accept only UUID identities and cannot escape the root", () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");

  expect(() => resolveWorkspacePaths(workspacesDir, "../outside")).toThrow(
    "workspace id must be a UUID",
  );
  expect(existsSync(join(root, "outside"))).toBe(false);

  const workspaceId = crypto.randomUUID();
  expect(resolveWorkspacePaths(workspacesDir, workspaceId)).toEqual({
    root: join(workspacesDir, workspaceId),
    database: join(workspacesDir, workspaceId, "workspace.sqlite"),
    staticKnowledge: join(workspacesDir, workspaceId, "knowledge", "static"),
  });
});

test("two installations open physically separate owner-only workspace stores", () => {
  const root = fixtureRoot();
  const manager = new WorkspaceManager(join(root, "workspaces"));
  const first = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const second = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };

  const firstStore = manager.open(first);
  const secondStore = manager.open(second);

  expect(firstStore.paths.root).not.toBe(secondStore.paths.root);
  expect(firstStore.paths.database).not.toBe(secondStore.paths.database);
  expect(firstStore.identity()).toEqual({ ...first, schemaVersion: 6 });
  expect(secondStore.identity()).toEqual({ ...second, schemaVersion: 6 });
  expect(statSync(firstStore.paths.root).mode & 0o777).toBe(0o700);
  expect(statSync(firstStore.paths.database).mode & 0o777).toBe(0o600);
  expect(statSync(secondStore.paths.root).mode & 0o777).toBe(0o700);
  expect(statSync(secondStore.paths.database).mode & 0o777).toBe(0o600);

  manager.close();
});

test("feedback events are idempotent while a later reaction updates current state", () => {
  const root = fixtureRoot();
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
  const first = store.recordFeedback({
    providerEventId: "feedback-1",
    responseId: "response-1",
    sourceInboxId: "inbox-1",
    provider: "feishu",
    actorId: "user-1",
    sentiment: "positive",
    occurredAt: 10,
    recordedAt: 11,
  });
  const replay = store.recordFeedback({
    providerEventId: "feedback-1",
    responseId: "response-1",
    sourceInboxId: "inbox-1",
    provider: "feishu",
    actorId: "user-1",
    sentiment: "positive",
    occurredAt: 10,
    recordedAt: 12,
  });
  const changed = store.recordFeedback({
    providerEventId: "feedback-2",
    responseId: "response-1",
    sourceInboxId: "inbox-1",
    provider: "feishu",
    actorId: "user-1",
    sentiment: "negative",
    occurredAt: 13,
    recordedAt: 14,
  });

  expect(first).toMatchObject({ inserted: true, current: { sentiment: "positive" } });
  expect(replay).toMatchObject({ inserted: false, current: { sentiment: "positive" } });
  expect(changed).toMatchObject({ inserted: true, current: { sentiment: "negative" } });
  expect(store.count("feedback_events")).toBe(2);
  expect(store.count("response_feedback")).toBe(1);
  store.retainFeedbackMessage({
    providerEventId: "feedback-2",
    actorId: "user-1",
    sentiment: "negative",
    occurredAt: 13,
    recordedAt: 14,
  });
  expect(store.listConversationMessages()).toEqual([
    expect.objectContaining({
      direction: "inbound",
      messageType: "feedback",
      text: "用户反馈：👎",
    }),
  ]);
  store.close();
});

test("a workspace database refuses a different installation identity", () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");
  const workspaceId = crypto.randomUUID();
  const originalInstallationId = crypto.randomUUID();
  WorkspaceStore.open({
    workspacesDir,
    workspaceId,
    installationId: originalInstallationId,
  }).close();

  expect(() =>
    WorkspaceStore.open({
      workspacesDir,
      workspaceId,
      installationId: crypto.randomUUID(),
    }),
  ).toThrow(WorkspaceIdentityMismatchError);

  const reopened = WorkspaceStore.open({
    workspacesDir,
    workspaceId,
    installationId: originalInstallationId,
  });
  expect(reopened.identity().installationId).toBe(originalInstallationId);
  reopened.close();
});

test("independent managers converge on one first-open metadata row", async () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const first = new WorkspaceManager(workspacesDir);
  const second = new WorkspaceManager(workspacesDir);

  const [a, b] = await Promise.all([
    Promise.resolve().then(() => first.open(identity)),
    Promise.resolve().then(() => second.open(identity)),
  ]);

  expect(a.identity()).toEqual(b.identity());
  expect(a.count("workspace_meta")).toBe(1);
  first.close();
  second.close();
});
