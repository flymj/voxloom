// Group chat G5: the invitation code and its rules (pure): encode and decode, damage and tampering, the secret's digest, expiry, single use, revocation, consent.
import { expect, test } from "bun:test";
import { createEngineIdentity } from "../src/groups/identity.ts";
import { decodeInvitationCode, digestSecret, encodeInvitationCode, expiryOf, invitationRefusal, newInvitationId, newInvitationSecret, parseJoinStatement, secretMatches, signJoin, verifyJoin } from "../src/groups/invitations.ts";
import { GroupError, INVITATION_LIMITS } from "../src/groups/model.ts";

const identity = createEngineIdentity();
const body = () => ({ origin: "https://home.example:4430", certPin: "ab".repeat(32), engineId: identity.id, publicKey: identity.publicKey, groupId: "G".repeat(26), invitationId: newInvitationId(), secret: newInvitationSecret() });
const reason = (task: () => unknown): string => { try { task(); } catch (error) { if (error instanceof GroupError) return error.reason; throw error; } return "none"; };

test("a code is one opaque string that round-trips every fact it carries and nothing else", () => {
  const original = body();
  const code = encodeInvitationCode(original);
  expect(code).toMatch(/^vxgi1_[A-Za-z0-9_-]+_[0-9a-f]{8}$/u);
  expect(decodeInvitationCode(code)).toEqual(original);
  expect(decodeInvitationCode(`  ${code.slice(0, 20)}\n${code.slice(20)}  `)).toEqual(original); // copied across lines or with spaces
  expect(original.invitationId).toMatch(new RegExp(INVITATION_LIMITS.idPattern, "u"));
  expect(code).not.toContain(original.origin); // not readable by eye, not a link
  expect(code.length).toBeLessThan(700);
});

test("a damaged, cut, extended or tampered code is invalid_code and never parsed", () => {
  const code = encodeInvitationCode(body());
  for (const bad of [code.slice(0, -1), code.slice(0, 30), code + "x", code.replace("vxgi1_", "vxgi2_"), "", "vxgi1_", "vxgi1__", `vxgi1_abc_${"0".repeat(8)}`, "https://example.com/invite", 42 as unknown as string]) expect(reason(() => decodeInvitationCode(bad))).toBe("invalid_code");
  // flip one character of the payload: the checksum no longer matches
  const flipped = code.slice(0, 12) + (code[12] === "A" ? "B" : "A") + code.slice(13);
  expect(reason(() => decodeInvitationCode(flipped))).toBe("invalid_code");
  // a payload someone re-signed with a fresh checksum but with bad content is refused by its own checks
  const forge = (patch: Record<string, unknown>): string => {
    const original = body();
    const payload = Buffer.from(JSON.stringify({ v: 1, o: original.origin, p: original.certPin, e: original.engineId, k: original.publicKey, g: original.groupId, i: original.invitationId, s: original.secret, ...patch }), "utf8").toString("base64url");
    const sum = new Bun.CryptoHasher("sha256").update(payload).digest("hex").slice(0, 8);
    return `vxgi1_${payload}_${sum}`;
  };
  expect(reason(() => decodeInvitationCode(forge({})))).toBe("none");
  for (const patch of [{ o: "http://home.example:4430" }, { o: "https://user:pw@home.example" }, { p: "xyz" }, { e: "eng_short" }, { k: "short" }, { g: "nope" }, { i: "inv_x" }, { s: "short" }, { v: 2 }, { extra: 1 }]) expect(reason(() => decodeInvitationCode(forge(patch)))).toBe("invalid_code");
});

test("the home keeps only a digest of the secret; a wrong secret never matches; secrets and ids are unique", () => {
  const secret = newInvitationSecret();
  const digest = digestSecret(secret);
  expect(digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(digest).not.toContain(secret);
  expect(secretMatches(secret, digest)).toBe(true);
  expect(secretMatches(newInvitationSecret(), digest)).toBe(false);
  expect(secretMatches(secret, "00")).toBe(false);
  expect(new Set(Array.from({ length: 200 }, newInvitationSecret)).size).toBe(200);
  expect(new Set(Array.from({ length: 200 }, newInvitationId)).size).toBe(200);
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
});

test("expiry: seven days by default, at most thirty, more than none; a code is refused by its distinct reason", () => {
  const now = 1_000_000;
  expect(expiryOf(now, undefined)).toBe(now + 7 * 86_400_000);
  expect(expiryOf(now, 30)).toBe(now + 30 * 86_400_000);
  expect(expiryOf(now, 0.5)).toBe(now + 43_200_000);
  for (const bad of [0, -1, 31, Number.NaN, Number.POSITIVE_INFINITY, "7" as unknown as number]) expect(reason(() => expiryOf(now, bad))).toBe("invalid_expiry");
  const open = { state: "open" as const, expiresAt: now + 10 };
  expect(invitationRefusal(open, now)).toBeNull();
  expect(invitationRefusal(open, now + 10)).toBeNull(); // the last instant still counts
  expect(invitationRefusal(open, now + 11)?.reason).toBe("invitation_expired");
  expect(invitationRefusal({ ...open, state: "used" }, now)?.reason).toBe("invitation_used");
  expect(invitationRefusal({ ...open, state: "revoked" }, now)?.reason).toBe("invitation_revoked");
  expect(invitationRefusal({ ...open, state: "declined" }, now)?.reason).toBe("invitation_declined");
  // a used code stays used even past its time: the reason that matters most is given
  expect(invitationRefusal({ state: "used", expiresAt: now - 1 }, now)?.reason).toBe("invitation_used");
});

test("the invitee's consent: signed by its engine over exactly who, which invitation and which Agents; any change breaks it", () => {
  const statement = { groupId: "G".repeat(26), invitationId: "inv_abcdefghijklmnop", engineId: identity.id, accountId: "bob", displayName: "bob", agents: [{ ownerAccountId: "bob", agentId: "scribe" }], humanOnly: false };
  const consent = signJoin(identity, statement);
  expect(verifyJoin(identity.publicKey, consent)).toBe(true);
  expect(verifyJoin(createEngineIdentity().publicKey, consent)).toBe(false);
  for (const patch of [{ accountId: "mallory" }, { invitationId: "inv_zzzzzzzzzzzzzzzz" }, { agents: [] }, { agents: [{ ownerAccountId: "bob", agentId: "scribe" }, { ownerAccountId: "bob", agentId: "more" }] }, { humanOnly: true }, { displayName: "BOB" }, { groupId: "H".repeat(26) }]) {
    expect(verifyJoin(identity.publicKey, { ...consent, statement: { ...statement, ...patch } })).toBe(false);
  }
  expect(parseJoinStatement(statement)).toEqual(statement);
  expect(parseJoinStatement({ ...statement, extra: 1 })).toBeNull();
  expect(parseJoinStatement({ ...statement, agents: "none" })).toBeNull();
  expect(parseJoinStatement({ ...statement, engineId: "nope" })).toBeNull();
  expect(parseJoinStatement({ ...statement, displayName: "  " })).toBeNull();
  expect(parseJoinStatement(null)).toBeNull();
});
