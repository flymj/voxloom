import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AnnouncementDraftPort } from "../src/announcements/draft-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { CONSOLE_HTML, CONSOLE_JS } from "../src/admin/console-assets.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-announcement-surface-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({
    displayName: "发布助手",
    instructions: "简洁发布。",
    modelId: "fixture:model",
  });
  registry.createConnection({
    connectionId: "connection-1",
    displayName: "DingTalk",
    clientId: `surface-${crypto.randomUUID()}`,
    robotCode: "robot",
    secretRef: "dingtalk/surface",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "connection-1",
    conversationId: "group-1",
    conversationKind: "group",
    displayName: "版本发布群",
    seenAt: 1,
  });
  const installation = registry.bindGroup(
    "connection-1",
    "group-1",
    agent.agentId,
    null,
  );
  registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "connection-1",
    transportEventId: "surface-event",
    conversationId: "group-1",
    conversationKind: "group",
    conversationTitle: "版本发布群",
    senderId: "sender-1",
    senderDisplayName: "成员",
    mentioned: true,
    messageType: "text",
    text: "hello",
    occurredAt: 1,
    receivedAt: 1,
  });
  registry.close();
  const announcementDraft: AnnouncementDraftPort = {
    async generate() {
      return "## VoxLoom 2.0\n\n异步任务更稳定，欢迎更新。";
    },
  };
  return { root, paths, agent, installation, announcementDraft };
}

function headers(origin: string) {
  return {
    authorization: "Bearer announcement-console-token",
    origin,
    "content-type": "application/json",
  };
}

describe("announcement CLI", () => {
  test("drafts, previews, and requires an explicit confirmation flag", async () => {
    const value = fixture();
    const targets = await runCli([
      "--data-dir", value.root,
      "announcement", "targets",
      "--agent", value.agent.agentId,
      "--json",
    ], { announcementDraft: value.announcementDraft });
    expect(targets.code).toBe(0);
    expect(JSON.parse(targets.stdout)).toEqual([
      expect.objectContaining({
        installationId: value.installation.installationId,
        displayName: "版本发布群",
      }),
    ]);

    const drafted = await runCli([
      "--data-dir", value.root,
      "announcement", "draft",
      "--agent", value.agent.agentId,
      "--installations", value.installation.installationId,
      "--prompt", "发布 2.0",
      "--command-id", "cli-draft",
      "--json",
    ], { announcementDraft: value.announcementDraft });
    expect(drafted.code).toBe(0);
    const draft = JSON.parse(drafted.stdout) as {
      announcementId: string;
      revision: number;
      status: string;
    };
    expect(draft.status).toBe("draft");

    const refused = await runCli([
      "--data-dir", value.root,
      "announcement", "confirm",
      "--announcement", draft.announcementId,
      "--expected-revision", String(draft.revision),
      "--json",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--yes");

    const confirmed = await runCli([
      "--data-dir", value.root,
      "announcement", "confirm",
      "--announcement", draft.announcementId,
      "--expected-revision", String(draft.revision),
      "--command-id", "cli-confirm",
      "--yes",
      "--json",
    ]);
    expect(confirmed.code).toBe(0);
    expect(JSON.parse(confirmed.stdout)).toMatchObject({ status: "queued" });
  });
});

describe("announcement Admin API", () => {
  test("shares draft, edit, confirm, list, and detail contracts", async () => {
    const value = fixture();
    const console = await startAdminConsole({
      paths: value.paths,
      hostname: "127.0.0.1",
      port: 0,
      token: "announcement-console-token",
      announcementDraft: value.announcementDraft,
    });
    stops.push(console.stop);

    const targetResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements/targets?agentId=${value.agent.agentId}`,
      { headers: { authorization: "Bearer announcement-console-token" } },
    );
    expect(targetResponse.status).toBe(200);
    expect(await targetResponse.json()).toEqual([
      expect.objectContaining({ installationId: value.installation.installationId }),
    ]);

    const createdResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements/drafts`,
      {
        method: "POST",
        headers: headers(console.origin),
        body: JSON.stringify({
          commandId: "api-draft",
          agentId: value.agent.agentId,
          installationIds: [value.installation.installationId],
          prompt: "发布 2.0",
        }),
      },
    );
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as {
      announcementId: string;
      revision: number;
    };

    const unknownField = await fetch(
      `${console.origin}/api/admin/v1/announcements/${created.announcementId}`,
      {
        method: "PATCH",
        headers: headers(console.origin),
        body: JSON.stringify({
          commandId: "api-edit-bad",
          expectedRevision: created.revision,
          body: "new body",
          unexpected: true,
        }),
      },
    );
    expect(unknownField.status).toBe(400);

    const editedResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements/${created.announcementId}`,
      {
        method: "PATCH",
        headers: headers(console.origin),
        body: JSON.stringify({
          commandId: "api-edit",
          expectedRevision: created.revision,
          body: "## VoxLoom 2.0\n\n现在升级。",
        }),
      },
    );
    expect(editedResponse.status).toBe(200);
    const edited = await editedResponse.json() as { revision: number };

    const stale = await fetch(
      `${console.origin}/api/admin/v1/announcements/${created.announcementId}/confirm`,
      {
        method: "POST",
        headers: headers(console.origin),
        body: JSON.stringify({
          commandId: "api-confirm-stale",
          expectedRevision: created.revision,
        }),
      },
    );
    expect(stale.status).toBe(409);

    const confirmedResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements/${created.announcementId}/confirm`,
      {
        method: "POST",
        headers: headers(console.origin),
        body: JSON.stringify({
          commandId: "api-confirm",
          expectedRevision: edited.revision,
        }),
      },
    );
    expect(confirmedResponse.status).toBe(200);
    expect(await confirmedResponse.json()).toMatchObject({ status: "queued" });

    const listResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements`,
      { headers: { authorization: "Bearer announcement-console-token" } },
    );
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toEqual([
      expect.objectContaining({ announcementId: created.announcementId }),
    ]);
    const detailResponse = await fetch(
      `${console.origin}/api/admin/v1/announcements/${created.announcementId}`,
      { headers: { authorization: "Bearer announcement-console-token" } },
    );
    expect(detailResponse.status).toBe(200);
    expect(await detailResponse.json()).toMatchObject({
      announcementId: created.announcementId,
      body: "## VoxLoom 2.0\n\n现在升级。",
      targetCount: 1,
    });
  });
});

describe("announcement Web Console", () => {
  test("exposes a preview-first workbench with no preselected targets", () => {
    expect(CONSOLE_HTML).toContain('data-view="announcements"');
    expect(CONSOLE_HTML).toContain("主动广播");
    expect(CONSOLE_JS).toContain("renderAnnouncements");
    expect(CONSOLE_JS).toContain('name="announcementTarget"');
    expect(CONSOLE_JS).toContain("先生成草稿，不会立即发送");
    expect(CONSOLE_JS).toContain("确认向所选会话发送这条消息吗？");
    expect(CONSOLE_JS).toContain("/announcements/targets?agentId=");
    expect(CONSOLE_JS).toContain("function newCommandId()");
    expect(CONSOLE_JS).toContain('return "console:" + Date.now()');
    expect(CONSOLE_JS).not.toContain('name="announcementTarget" checked');
    expect(() => new Function(CONSOLE_JS)).not.toThrow();
  });
});
