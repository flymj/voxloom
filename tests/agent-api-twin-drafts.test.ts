import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { createAgentClient, supportsTwinDrafts } from "../sdk/agent-client/src/index.ts";
import { Database } from "bun:sqlite";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinDelivery } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import type { TwinDeliveryAuthority, TwinDraft, TwinIdentity } from "../src/accounts/personal-tools/digital-twin/model.ts";

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function setupTwinDeliveryTest() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-twin-drafts-test-"));
  const control = PersonalControlStore.open(dir, { isUserEnabled: () => true });
  const owner = "owner-1";
  const identity: TwinIdentity = { ownerAccountId: owner, organizationId: "org-1", subjectId: "sub-1", generation: 1 };
  const seed = new Database(join(dir, "control", "personal-tools.sqlite"));
  seed.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES(?,?,?,?,?,?,?)")
    .run(owner, "dws", 1, 1, 1, "connected", JSON.stringify({ organizationId: "org-1", subjectId: "sub-1" }));
  seed.close();
  const store = control.digitalTwins();
  const instances = control.twinInstances(() => true);
  const createdTwin = instances.create(owner, { name: "SLA大屎", agentId: "agent-sla", defaultAliases: [], identity });
  const [cand] = instances.saveCandidates(owner, createdTwin.id, [{ conversationId: "cid-group-1", name: "BTV 1.5 值班群" }], 1000);
  const [group] = instances.selectGroups(owner, createdTwin.id, [cand!.id], 1000);
  const updatedGroup = instances.updateGroupRouting(owner, createdTwin.id, group!.id, group!.revision, { enabled: true, replyMode: "approval" });
  const twin = instances.update(owner, createdTwin.id, createdTwin.revision, { enabled: true });
  const sentTexts: string[] = [];
  const observedDrafts: Array<{ owner: string; id: string; status: string }> = [];
  const originalText = "初步排查建议：请重启节点并观察 5 分钟。";
  const taskId = randomUUID();
  let active = true;
  const authority: TwinDeliveryAuthority = {
    version: 2,
    twinId: twin.id,
    identity,
    conversationId: updatedGroup.conversationId,
    triggerMessageId: "msg-1",
    senderId: "sender-1",
    groupId: updatedGroup.id,
    configRevision: twin.revision,
    groupRevision: updatedGroup.revision,
    replyMode: "approval",
    agentId: "agent-sla",
    agentRevision: 1,
    scopeFingerprint: updatedGroup.shareScope.fingerprint,
  };
  const delivery = new TwinDelivery(
    store,
    {
      recoverActive: () => active ? [{ identity, conversationId: updatedGroup.conversationId, messageId: "msg-1", senderId: "sender-1", taskId }] : [],
      result: async () => ({ status: "completed", text: originalText, reason: null }),
      complete: async () => { active = false; },
    },
    {
      snapshot: () => authority,
      isCurrent: () => true,
      // Authority verifies the ORIGINAL agent result digest — never an arbitrary unverified text!
      isResultCurrent: (tid, digest) => tid === taskId && digest === sha256(originalText),
    },
    (permits) => ({
      send: async (ident, input) => {
        const permit = permits.acquire({ identity: ident, input });
        if (!permit || !permit.isCurrent()) return { status: "failed", reason: "twin_send_not_authorized" };
        sentTexts.push(input.text);
        return { status: "sent", messageId: "sent-msg-1" };
      },
    }),
    () => 5_000,
    () => null,
    (o, d) => { observedDrafts.push({ owner: o, id: d.id, status: d.status }); },
  );
  return { close: () => { control.close(); rmSync(dir, { recursive: true, force: true }); }, store, delivery, owner, updatedGroup, taskId, originalText, sentTexts, observedDrafts };
}

describe("TwinDelivery owner edit-before-send + observer", () => {
  test("preserves original task result digest in sourceDigest while sending owner-edited text", async () => {
    const f = setupTwinDeliveryTest();
    try {
      const draft = await f.delivery.onTaskResult(f.taskId, { status: "completed", text: f.originalText, reason: null });
      expect(draft).not.toBeNull();
      expect(draft!.status).toBe("awaiting_approval");
      expect(f.observedDrafts).toEqual([{ owner: f.owner, id: draft!.id, status: "awaiting_approval" }]);

      // Empty edited text is rejected cleanly.
      await expect(f.delivery.decide(f.owner, draft!.id, {
        revision: draft!.revision,
        digest: draft!.digest,
        decision: "approve",
        text: "   ",
      })).rejects.toThrow("twin_draft_text_invalid");

      // Owner edits the draft text and approves -> sends exact edited text while verifying original result authority!
      const editedText = "排查结论：已定位到单卡显存 ECC，请先隔离 node-07 再恢复训练。";
      const sent = await f.delivery.decide(f.owner, draft!.id, {
        revision: draft!.revision,
        digest: draft!.digest,
        decision: "approve",
        text: editedText,
      });
      expect(sent.status).toBe("sent");
      expect(sent.text).toBe(editedText);
      expect(sent.digest).toBe(sha256(editedText));
      expect(sent.sourceDigest).toBe(sha256(f.originalText));
      expect(f.sentTexts).toEqual([editedText]);
      expect(f.observedDrafts.map(e => e.status)).toEqual(["awaiting_approval", "pending", "sent"]);
    } finally {
      f.close();
    }
  });
});

describe("Agent API v1 twin-drafts routes + SDK", () => {
  test("lists and decides twin drafts (approve with edit + reject) with management-only scope", async () => {
    const draftId = randomUUID();
    const taskId = randomUUID();
    const groupId = randomUUID();
    const twinId = randomUUID();
    let stored: {
      id: string; kind: "task"; taskId: string; twinId: string; twinName: string; agentId: string;
      groupId: string; groupName: string; text: string; digest: string; revision: number;
      status: TwinDraft["status"]; createdAt: number; updatedAt: number; expiresAt: number;
    } = {
      id: draftId,
      kind: "task",
      taskId,
      twinId,
      twinName: "SLA大屎",
      agentId: "agent-sla",
      groupId,
      groupName: "BTV 1.5 Qwen掉卡问题",
      text: "原草稿内容",
      digest: sha256("原草稿内容"),
      revision: 1,
      status: "awaiting_approval",
      createdAt: 1000,
      updatedAt: 1000,
      expiresAt: 86_400_000,
    };

    const api = new AgentApiHttp({
      authenticate: (req) => {
        const auth = req.headers.get("authorization");
        if (auth === "Bearer mgmt") return { userId: "owner-1", displayName: "Owner", tokenId: "t1", preset: "management", scopes: ["mcp"] };
        if (auth === "Bearer usage") return { userId: "owner-1", displayName: "Owner", tokenId: "t2", preset: "usage", scopes: ["mcp"] };
        return null;
      },
      service: {} as never,
      context: () => ({
        userId: "owner-1",
        ownedAgents: () => [{
          agentId: "agent-sla", revision: 1, displayName: "SLA大屎",
        }],
        grantedAgents: () => [],
      }) as never,
      twinDrafts: {
        list: async (owner) => owner === "owner-1" ? [stored] : [],
        decide: async (owner, id, input) => {
          if (owner !== "owner-1" || id !== stored.id || input.revision !== stored.revision || input.digest !== stored.digest) {
            throw new Error("twin_decision_conflict");
          }
          const nextText = input.decision === "approve" && input.text !== undefined ? input.text : stored.text;
          stored = {
            ...stored,
            text: nextText,
            digest: sha256(nextText),
            revision: stored.revision + 1,
            status: input.decision === "approve" ? "sent" : "rejected",
            updatedAt: 2000,
          };
          return stored;
        },
      },
    });

    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => api.handle(req).then(res => res ?? new Response("not found", { status: 404 })) });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const mgmtSdk = createAgentClient({ origin, token: "mgmt" });
      const usageSdk = createAgentClient({ origin, token: "usage" });

      const meta = await mgmtSdk.meta();
      expect(supportsTwinDrafts(meta)).toBe(true);

      // Usage token is refused with scope_required
      await expect(usageSdk.listTwinDrafts!()).rejects.toMatchObject({ code: "scope_required" });

      // Management token lists pending drafts with enriched agentName
      const listed = await mgmtSdk.listTwinDrafts!({ status: "awaiting_approval" });
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        id: draftId,
        agentId: "agent-sla",
        agentName: "SLA大屎",
        groupName: "BTV 1.5 Qwen掉卡问题",
        text: "原草稿内容",
        status: "awaiting_approval",
      });

      // Edit + approve via SDK
      const edited = "修改后的确认发送内容";
      const decided = await mgmtSdk.decideTwinDraft!(draftId, {
        revision: listed[0]!.revision,
        digest: listed[0]!.digest,
        decision: "approve",
        text: edited,
      });
      expect(decided.status).toBe("sent");
      expect(decided.text).toBe(edited);
      expect(decided.revision).toBe(2);

      // Filtering awaiting_approval now returns empty
      expect(await mgmtSdk.listTwinDrafts!({ status: "awaiting_approval" })).toEqual([]);
      // Re-deciding stale revision fails cleanly with revision_conflict
      await expect(mgmtSdk.decideTwinDraft!(draftId, {
        revision: 1,
        digest: listed[0]!.digest,
        decision: "reject",
      })).rejects.toMatchObject({ code: "revision_conflict" });
    } finally {
      server.stop(true);
    }
  });
});
