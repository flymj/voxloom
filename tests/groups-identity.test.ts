// G2: engine identity, canonical body hash, event signatures and person links (pure; the key file is the only I/O).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bodyHash, canonicalJson, createEngineIdentity, eventSignaturePayload, fingerprintOf, isEngineId, loadEngineIdentity, parsePersonLink, signEvent, signPersonLink, verifyEvent, verifyPersonLink, verifySignature,
} from "../src/groups/identity.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), "vlg2-identity-")); dirs.push(dir); return dir; };

test("the key file is created once, 0600, and read back as the same identity", () => {
  const file = join(temp(), "control", "instance-key");
  const first = loadEngineIdentity(file);
  expect(isEngineId(first.id)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const again = loadEngineIdentity(file);
  expect(again.id).toBe(first.id);
  expect(again.publicKey).toBe(first.publicKey);
  expect(again.fingerprint).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/u);
  expect(again.fingerprint).toBe(fingerprintOf(first.publicKey));
  // The same key signs the same way: what was signed before a restart still verifies.
  expect(verifySignature(again.publicKey, "hello", first.sign("hello"))).toBe(true);
  expect(loadEngineIdentity(join(temp(), "instance-key")).id).not.toBe(first.id);
});

test("a key file that does not parse is an error, never silently replaced", () => {
  const file = join(temp(), "instance-key");
  writeFileSync(file, "{not json", { mode: 0o600 });
  expect(() => loadEngineIdentity(file)).toThrow();
  writeFileSync(file, JSON.stringify({ v: 1, id: "eng_aaaaaaaaaaaaaaaaaaaaaa", privateKey: "AA==", publicKey: "x" }));
  expect(() => loadEngineIdentity(file)).toThrow();
});

test("canonical JSON and the body hash do not depend on key order or undefined members", () => {
  expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"x":2,"y":1}]},"b":1}');
  expect(bodyHash("message.posted", { text: "hi", mentions: [] })).toBe(bodyHash("message.posted", { mentions: [], text: "hi", replyTo: undefined }));
  expect(bodyHash("message.posted", { text: "hi", mentions: [] })).not.toBe(bodyHash("message.posted", { text: "hi!", mentions: [] }));
  // A pinned vector: the hash is a fixed function of the content (sha256 of the canonical bytes), for every implementation.
  expect(bodyHash("message.posted", { text: "hi", mentions: [] })).toBe("45a8f34c3578e458d772698132de259e9b1ceb09cfbf285e6d4f6b2f49c60bb4");
  expect(() => canonicalJson({ n: Number.NaN })).toThrow();
});

test("turn.ended.messageSeq is the home's to fill in and is not part of what the author signs", () => {
  const body = { agent: { ownerAccountId: "o", agentId: "a" }, outcome: "replied", chainId: "c", grantSeq: 3, triggerSeq: 2 };
  expect(bodyHash("turn.ended", body)).toBe(bodyHash("turn.ended", { ...body, messageSeq: 9 }));
  expect(bodyHash("message.posted", { ...body })).not.toBe(bodyHash("message.posted", { ...body, messageSeq: 9 }));
});

test("an event signature binds group, event id, type, body and author; any change fails", () => {
  const engine = createEngineIdentity();
  const other = createEngineIdentity();
  const event = { groupId: "G".repeat(26), eventId: "evt-00000001", type: "message.posted", body: { text: "hello", mentions: [] }, author: { kind: "human", accountId: "u1", engineId: engine.id } };
  const sig = signEvent(engine, event);
  expect(verifyEvent(engine.publicKey, { ...event, sig })).toBe(true);
  expect(verifyEvent(other.publicKey, { ...event, sig })).toBe(false);
  for (const tampered of [
    { ...event, groupId: "H".repeat(26) }, { ...event, eventId: "evt-00000002" }, { ...event, type: "message.edited" },
    { ...event, body: { text: "hellp", mentions: [] } }, { ...event, author: { ...event.author, accountId: "u2" } },
  ]) expect(verifyEvent(engine.publicKey, { ...tampered, sig })).toBe(false);
  expect(verifyEvent(engine.publicKey, { ...event })).toBe(false);
  expect(verifyEvent(engine.publicKey, { ...event, sig: "x" })).toBe(false);
  expect(eventSignaturePayload(event)).toContain("voxloom.group-event.v1");
});

const A = createEngineIdentity();
const B = createEngineIdentity();
const link = parsePersonLink({ personId: "person-0001", accounts: [{ engineId: B.id, accountId: "b1" }, { engineId: A.id, accountId: "a1" }] })!;

test("a person link is normalised, needs two distinct engines and refuses anything malformed", () => {
  expect(link.accounts.map(account => account.engineId)).toEqual([A.id, B.id].sort());
  const good = { personId: "person-0001", accounts: [{ engineId: A.id, accountId: "a1" }, { engineId: B.id, accountId: "b1" }] };
  expect(parsePersonLink(good)).toEqual(parsePersonLink({ ...good, accounts: [...good.accounts].reverse() }));
  expect(parsePersonLink({ ...good, accounts: [good.accounts[0]] })).toBeNull();
  expect(parsePersonLink({ ...good, accounts: [good.accounts[0], { engineId: A.id, accountId: "a2" }] })).toBeNull();
  expect(parsePersonLink({ ...good, personId: "short" })).toBeNull();
  expect(parsePersonLink({ ...good, extra: 1 })).toBeNull();
  expect(parsePersonLink({ ...good, accounts: [good.accounts[0], { engineId: "nope", accountId: "b1" }] })).toBeNull();
  expect(parsePersonLink({ ...good, accounts: [good.accounts[0], { engineId: B.id, accountId: "b 1" }] })).toBeNull();
});

test("a person link verifies only when every listed engine signed exactly this statement", () => {
  const signatures = [signPersonLink(A, link), signPersonLink(B, link)];
  const verdict = verifyPersonLink(link, signatures, () => undefined);
  expect(verdict).toEqual({ ok: true, keys: { [A.id]: A.publicKey, [B.id]: B.publicKey } });
  expect(verifyPersonLink(link, [signatures[0]!], () => undefined)).toEqual({ ok: false, reason: "unsigned_engine" });
  // An account swapped after signing: both signatures were over another statement.
  const swapped = { ...link, accounts: link.accounts.map(account => account.engineId === B.id ? { ...account, accountId: "b2" } : account) };
  expect(verifyPersonLink(swapped, signatures, () => undefined)).toEqual({ ok: false, reason: "bad_signature" });
  // One engine signed with another key than the one already pinned for it.
  const impostor = createEngineIdentity(B.id);
  expect(verifyPersonLink(link, [signatures[0]!, signPersonLink(impostor, link)], id => id === B.id ? B.publicKey : undefined)).toEqual({ ok: false, reason: "engine_key_mismatch" });
  // The statement is a statement about those accounts only: a third engine cannot be added to a signed link.
  const C = createEngineIdentity();
  const wider = parsePersonLink({ personId: link.personId, accounts: [...link.accounts, { engineId: C.id, accountId: "c1" }] })!;
  expect(verifyPersonLink(wider, [...signatures, signPersonLink(C, wider)], () => undefined)).toEqual({ ok: false, reason: "bad_signature" });
});
