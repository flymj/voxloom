// Artifact store: staged writes, size/hash checks, quotas, grants, retention. Real control database and real files.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_ARTIFACT_LIMITS, AgentArtifactError } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { ArtifactStore } from "../src/accounts/personal-tools/artifact-store.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = 1_800_000_000_000;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture(live: (id: string) => boolean = () => false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "artifact-store-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const dir = join(root, "artifacts");
  const store = control.artifacts({ root: dir, isRequestLive: live });
  return { store, control, dir, root };
}
const code = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof AgentArtifactError ? e.code : "other"; } };
const text = (store: ArtifactStore, producer: string, extra: Record<string, unknown> = {}) =>
  store.publish({ userId: USER, producerRequestId: producer, kind: "text", name: "note", mediaType: "text/plain", content: { text: "hello" }, now: NOW, ...extra } as never);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("artifact store", () => {
  test("publishes text, json and file; reads back verified; files are private", () => {
    const { store, dir } = fixture();
    const t = text(store, "p1");
    const j = store.publish({ userId: USER, producerRequestId: "p1", kind: "json", name: "data", mediaType: "application/json", content: { data: { a: 1 } }, now: NOW });
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const f = store.publish({ userId: USER, producerRequestId: "p1", kind: "file", name: "bin", mediaType: "application/octet-stream", content: { bytes, sha256: sha(bytes) }, now: NOW });
    expect(t).toMatchObject({ state: "available", sizeBytes: 5, sha256: sha(Buffer.from("hello")) });
    expect(store.readText("p1", t.revisionId).text).toBe("hello");
    expect(store.readJson("p1", j.revisionId).data).toEqual({ a: 1 });
    expect(Array.from(store.readBytes("p1", f.revisionId).bytes)).toEqual([1, 2, 3, 250]);
    const file = join(dir, USER, f.revisionId);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, USER)).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, USER, ".staging"))).toEqual([]);
    expect(t.retentionUntil).toBe(NOW + AGENT_ARTIFACT_LIMITS.retentionDays * 86_400_000);
  });

  test("a declared hash that does not match is refused and leaves nothing behind", () => {
    const { store, dir } = fixture();
    const bytes = new Uint8Array([9, 9]);
    expect(code(() => store.publish({ userId: USER, producerRequestId: "p1", kind: "file", name: "x", mediaType: "application/octet-stream", content: { bytes, sha256: "0".repeat(64) }, now: NOW }))).toBe("agent_artifact_invalid_input");
    expect(store.list("p1", { limit: 10 })).toEqual([]);
    expect(existsSync(join(dir, USER)) ? readdirSync(join(dir, USER)).filter(n => n !== ".staging") : []).toEqual([]);
  });

  test("size limits: inline over 64 KiB and file over 8 MiB are too large", () => {
    const { store } = fixture();
    expect(code(() => text(store, "p1", { content: { text: "x".repeat(AGENT_ARTIFACT_LIMITS.inlineMaxBytes + 1) } }))).toBe("agent_artifact_too_large");
    expect(code(() => store.publish({ userId: USER, producerRequestId: "p1", kind: "json", name: "d", mediaType: "application/json",
      content: { data: { v: "x".repeat(AGENT_ARTIFACT_LIMITS.inlineMaxBytes) } }, now: NOW }))).toBe("agent_artifact_too_large");
    const big = new Uint8Array(AGENT_ARTIFACT_LIMITS.fileMaxBytes + 1);
    expect(code(() => store.publish({ userId: USER, producerRequestId: "p1", kind: "file", name: "b", mediaType: "application/octet-stream", content: { bytes: big, sha256: sha(big) }, now: NOW }))).toBe("agent_artifact_too_large");
    expect(code(() => text(store, "p1", { content: { data: {} } }))).toBe("agent_artifact_invalid_input");
  });

  test("a task may publish at most perTaskMaxRevisions", () => {
    const { store } = fixture();
    for (let i = 0; i < AGENT_ARTIFACT_LIMITS.perTaskMaxRevisions; i += 1) text(store, "p1", { name: `n${i}` });
    expect(code(() => text(store, "p1"))).toBe("agent_artifact_quota_exceeded");
    expect(() => text(store, "p2")).not.toThrow();
  });

  test("chain quota counts the root and its children together", () => {
    const { control, dir } = fixture();
    const store = control.artifacts({ root: dir, chainMaxBytes: 12 });
    const collab = control.collaboration();
    const call = collab.createCall({ userId: USER, parentRequestId: "root", parentToolCallId: "t", callerOwnerAccountId: USER, callerAgentId: "a",
      target: { ownerAccountId: USER, agentId: "b" }, chainId: "root", depth: 1, path: ["a", "b"], deadlineAt: NOW + 1e6, now: NOW }).record;
    collab.bindChild(call.callId, "child", NOW);
    expect(store.chainRootOf("child")).toBe("root");
    expect(store.chainRootOf("root")).toBe("root");
    text(store, "root");                       // 5 bytes
    text(store, "child");                      // 10 bytes in the chain
    expect(code(() => text(store, "child"))).toBe("agent_artifact_quota_exceeded");
    expect(code(() => text(store, "root"))).toBe("agent_artifact_quota_exceeded");
    // A different chain has its own budget.
    expect(() => text(store, "elsewhere")).not.toThrow();
  });

  test("supersedes keeps the artifact id with a new revision; only own revisions can be superseded", () => {
    const { store } = fixture();
    const first = text(store, "p1");
    const second = text(store, "p1", { content: { text: "v2" }, supersedesRevisionId: first.revisionId });
    expect(second.artifactId).toBe(first.artifactId);
    expect(second.revisionId).not.toBe(first.revisionId);
    expect(second.supersedesRevisionId).toBe(first.revisionId);
    expect(store.readText("p1", first.revisionId).text).toBe("hello");
    expect(store.list("p1", { artifactId: first.artifactId, limit: 10 }).map(r => r.revisionId).sort()).toEqual([first.revisionId, second.revisionId].sort());
    // Another task that can read it may derive from it but not supersede it; an unreadable one is simply not found.
    store.grant(first.revisionId, "p2", "manual", null, NOW);
    expect(code(() => text(store, "p2", { supersedesRevisionId: first.revisionId }))).toBe("agent_artifact_not_permitted");
    expect(text(store, "p2", { derivedFromRevisionId: first.revisionId }).derivedFromRevisionId).toBe(first.revisionId);
    expect(code(() => text(store, "p3", { derivedFromRevisionId: first.revisionId }))).toBe("agent_artifact_not_found");
    expect(code(() => text(store, "p3", { derivedFromRevisionId: "not-a-uuid" }))).toBe("agent_artifact_invalid_input");
  });

  test("grants decide readability: producer, call grants, revoke, list and describe filtering", () => {
    const { store } = fixture();
    const a = text(store, "p1");
    expect(store.canRead("p1", a.revisionId)).toBe(true);
    expect(store.canRead("p2", a.revisionId)).toBe(false);
    expect(store.describe("p2", a.revisionId)).toBeNull();
    expect(code(() => store.readText("p2", a.revisionId))).toBe("agent_artifact_not_found");
    store.grant(a.revisionId, "p2", "call_input", null, NOW);
    expect(store.canRead("p2", a.revisionId)).toBe(true);
    expect(store.list("p2", { limit: 10 }).map(r => r.revisionId)).toEqual([a.revisionId]);
    expect(store.list("p3", { limit: 10 })).toEqual([]);
    expect(store.toView(a, "p2").origin).toBe("parent");
    expect(store.toView(a, "p1").origin).toBe("self");
    expect(JSON.stringify(store.toView(a, "p1"))).not.toContain(USER);
    expect(store.revokeGrants(a.revisionId, NOW)).toBe(2);
    expect(store.canRead("p1", a.revisionId)).toBe(false);
    expect(code(() => store.grant(randomUUID(), "p2", "manual", null, NOW))).toBe("agent_artifact_not_found");
  });

  test("reading verifies the stored bytes", () => {
    const { store, dir } = fixture();
    const a = text(store, "p1");
    writeFileSync(join(dir, USER, a.revisionId), "HELLO");
    expect(code(() => store.readText("p1", a.revisionId))).toBe("agent_artifact_failed");
    writeFileSync(join(dir, USER, a.revisionId), "hello!");
    expect(code(() => store.readText("p1", a.revisionId))).toBe("agent_artifact_failed");
  });

  test("a kind mismatch on read is invalid input; non-uuid revision ids never reach the filesystem", () => {
    const { store } = fixture();
    const a = text(store, "p1");
    expect(code(() => store.readJson("p1", a.revisionId))).toBe("agent_artifact_invalid_input");
    expect(store.canRead("p1", "../../etc/passwd")).toBe(false);
    expect(code(() => store.readBytes("p1", "../../etc/passwd"))).toBe("agent_artifact_not_found");
  });

  test("user ids that are not plain tokens are hashed into the directory name", () => {
    const { store, dir } = fixture();
    store.publish({ userId: "../escape", producerRequestId: "p1", kind: "text", name: "n", mediaType: "text/plain", content: { text: "x" }, now: NOW });
    expect(readdirSync(dir)).toEqual([createHash("sha256").update("../escape").digest("hex")]);
  });

  test("expire removes unreferenced revisions past retention and keeps live ones", () => {
    const live = new Set<string>();
    const { store, dir, control } = fixture(id => live.has(id));
    const old = text(store, "gone");
    const kept = text(store, "busy");
    live.add("busy");
    const fresh = text(store, "later", { now: NOW + 10 * 86_400_000 });
    const after = NOW + AGENT_ARTIFACT_LIMITS.retentionDays * 86_400_000 + 1;
    expect(store.expire(after)).toBe(1);
    expect(store.canRead("gone", old.revisionId)).toBe(false);
    expect(existsSync(join(dir, USER, old.revisionId))).toBe(false);
    expect(store.canRead("busy", kept.revisionId)).toBe(true);
    expect(existsSync(join(dir, USER, kept.revisionId))).toBe(true);
    expect(store.canRead("later", fresh.revisionId)).toBe(true);
    // A grantee that is still live also keeps a revision.
    const shared = text(store, "gone2");
    store.grant(shared.revisionId, "busy", "call_input", null, NOW);
    expect(store.expire(after)).toBe(0);
    expect(store.canRead("gone2", shared.revisionId)).toBe(true);
    // A chain with a non-terminal call keeps the producer's revisions.
    const collab = control.collaboration();
    const call = collab.createCall({ userId: USER, parentRequestId: "rootX", parentToolCallId: "t", callerOwnerAccountId: USER, callerAgentId: "a",
      target: { ownerAccountId: USER, agentId: "b" }, chainId: "rootX", depth: 1, path: ["a", "b"], deadlineAt: NOW + 1e6, now: NOW }).record;
    collab.bindChild(call.callId, "childX", NOW);
    const inChain = text(store, "childX");
    live.delete("busy");
    expect(store.expire(after)).toBe(2); // busy's and gone2's; childX's chain is still running
    expect(store.canRead("childX", inChain.revisionId)).toBe(true);
  });

  test("a failed staging leaves no file and no row", () => {
    const { store, dir } = fixture();
    text(store, "p1"); // creates the directories
    rmSync(join(dir, USER, ".staging"), { recursive: true });
    writeFileSync(join(dir, USER, ".staging"), "not a directory");
    expect(code(() => text(store, "p1", { name: "second" }))).toBe("agent_artifact_failed");
    expect(store.list("p1", { limit: 10 }).map(r => r.name)).toEqual(["note"]);
    expect(readdirSync(join(dir, USER)).filter(n => n !== ".staging")).toHaveLength(1);
  });
});

describe("external artifacts and A2A download links", () => {
  const external = { remoteTaskId: "rt1", remoteArtifactId: "ra1", remoteContextId: "rc1", cardUrl: "https://peer.example/card", url: "https://peer.example/f/1" };

  test("an external publish records source.remote, shows origin external to the receiving task and cannot be forged by source", () => {
    const { store } = fixture();
    const record = text(store, "p1", { source: { remote: { forged: true }, machine: "m" }, external });
    expect(record.source).toEqual({ machine: "m", remote: { task_id: "rt1", artifact_id: "ra1", context_id: "rc1", card_url: "https://peer.example/card", url: "https://peer.example/f/1" } });
    expect(store.canRead("p1", record.revisionId)).toBe(true);
    expect(store.toView(record, "p1").origin).toBe("external");
    // a plain publish by the same task is still its own
    expect(store.toView(text(store, "p1"), "p1").origin).toBe("self");
  });

  test("download links: opaque 43-char token, digest only at rest, expiry, revocation, availability", () => {
    const { store, control } = fixture();
    const links = control.a2aArtifactLinks();
    const rev = text(store, "p1").revisionId;
    const { linkId, token } = links.issue({ revisionId: rev, clientTokenId: "tok", taskId: "t1", ttlMs: 1000, now: NOW });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(linkId).toMatch(/^[0-9a-f-]{36}$/);
    expect(links.resolve(token, NOW + 10)).toEqual({ revisionId: rev, clientTokenId: "tok" });
    expect(links.resolve(token, NOW + 10)).not.toBeNull(); // repeatable within the TTL
    expect(links.resolve(token.slice(0, 42) + (token.endsWith("A") ? "B" : "A"), NOW + 10)).toBeNull();
    expect(links.resolve("short", NOW + 10)).toBeNull();
    expect(links.resolve(token, NOW + 1000)).toBeNull(); // expired
    const second = links.issue({ revisionId: rev, clientTokenId: "tok", taskId: "t1", ttlMs: 60_000, now: NOW });
    expect(links.revokeForRevision(rev, NOW + 5)).toBe(2);
    expect(links.resolve(second.token, NOW + 6)).toBeNull();
    const third = links.issue({ revisionId: rev, clientTokenId: "tok", taskId: "t1", ttlMs: 60_000, now: NOW });
    store.expire(NOW + AGENT_ARTIFACT_LIMITS.retentionDays * 86_400_000 + 1);
    expect(links.resolve(third.token, NOW + 7)).toBeNull(); // the artifact is no longer available
    expect(links.prune(NOW + 10 * 86_400_000)).toBeGreaterThan(0);
  });
  test("handoff: a callee passes readable revisions to its caller (origin child), idempotently and all-or-nothing", () => {
    const { store, control } = fixture();
    const collab = control.collaboration();
    const { record: call } = collab.createCall({ userId: USER, parentRequestId: "pm", parentToolCallId: "t1", callerOwnerAccountId: USER, callerAgentId: "pm",
      target: { ownerAccountId: USER, agentId: "diag" }, chainId: "pm", depth: 1, path: ["x/pm", "x/diag"], deadlineAt: NOW + 60_000, now: NOW });
    collab.bindChild(call.callId, "diag", NOW);
    const raw = text(store, "collect"); // produced by a grandchild, readable by diag through a call_result grant
    store.grant(raw.revisionId, "diag", "call_result", "other-call", NOW);
    expect(store.canRead("pm", raw.revisionId)).toBe(false);
    const handed = store.handoff("diag", [raw.revisionId, raw.revisionId], NOW + 1);
    expect(handed.parentRequestId).toBe("pm");
    expect(store.canRead("pm", raw.revisionId)).toBe(true);
    expect(store.toView(raw, "pm").origin).toBe("child");
    expect(store.listHandedTo("pm", call.callId).map(r => r.revisionId)).toEqual([raw.revisionId]);
    expect(store.handoff("diag", [raw.revisionId], NOW + 2).records).toHaveLength(1); // idempotent
    // Unreadable revision refuses the whole batch; a root task has no caller.
    const mine = text(store, "diag", { name: "mine" });
    const hidden = text(store, "elsewhere");
    expect(code(() => store.handoff("diag", [mine.revisionId, hidden.revisionId], NOW))).toBe("agent_artifact_not_found");
    expect(store.canRead("pm", mine.revisionId)).toBe(false);
    expect(code(() => store.handoff("pm", [raw.revisionId], NOW))).toBe("agent_artifact_not_permitted");
  });

  test("revokeGrant withdraws one grantee only; a revoked grant can be granted again", () => {
    const { store } = fixture();
    const a = text(store, "p1");
    store.grant(a.revisionId, "p2", "call_input", "c1", NOW);
    store.grant(a.revisionId, "p3", "call_input", "c1", NOW);
    expect(store.revokeGrant(a.revisionId, "p2", NOW)).toBe(1);
    expect(store.revokeGrant(a.revisionId, "p2", NOW)).toBe(0);
    expect(store.canRead("p2", a.revisionId)).toBe(false);
    expect(store.canRead("p3", a.revisionId)).toBe(true);
    expect(store.canRead("p1", a.revisionId)).toBe(true);
    store.grant(a.revisionId, "p2", "handoff", "c1", NOW + 1);
    expect(store.canRead("p2", a.revisionId)).toBe(true);
  });

  test("a grant for a request id can exist before that request is admitted, and admission under the id keeps it", () => {
    const { store, control } = fixture();
    const a = text(store, "parent");
    const pre = randomUUID();
    store.grant(a.revisionId, pre, "call_input", "c1", NOW);
    expect(store.canRead(pre, a.revisionId)).toBe(true);
    expect(() => control.readRequest(USER, pre)).toThrow(); // no request row yet
    const admission = {
      source: { provider: "agent" as const, connectionScope: "agent:parent", conversationId: "parent", messageId: "c1" },
      agent: { ownerAccountId: USER, agentId: "child", revision: 1 },
      input: "go", policy: { revision: 0, catalogRevision: 1, actionIds: ["dws.doc.search" as const] }, idempotencyKey: "c1",
    };
    const request = control.admitRequest(USER, admission, NOW, { requestId: pre });
    expect(request.requestId).toBe(pre);
    expect(control.readRequest(USER, pre).requestId).toBe(pre);
    expect(store.canRead(pre, a.revisionId)).toBe(true);
    // A taken id is a conflict, a malformed one is invalid input.
    expect(() => control.admitRequest(USER, { ...admission, idempotencyKey: "c2", source: { ...admission.source, messageId: "c2" } }, NOW, { requestId: pre })).toThrow();
    expect(() => control.admitRequest(USER, { ...admission, idempotencyKey: "c3", source: { ...admission.source, messageId: "c3" } }, NOW, { requestId: "nope" })).toThrow();
  });
});
