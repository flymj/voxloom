import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { TargetAdmin } from "../src/ops/target-admin.ts";
import { TargetConnectionResolver } from "../src/ops/target-credentials.ts";
import { TargetRegistry, TargetRevisionConflictError } from "../src/ops/target-registry.ts";
import { EXECUTION_TARGET_TABLES_DDL } from "../src/ops/target-schema.ts";
import { CredentialStore, redact } from "../src/secrets/credential-store.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const rotatedKey = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
const publicBytes = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const hostBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(publicBytes)]);
const knownHosts = `lab.example.test ssh-ed25519 ${hostBlob.toString("base64")}\n`;
const fingerprint = `SHA256:${createHash("sha256").update(hostBlob).digest("base64").replace(/=+$/u, "")}`;

function profile(patch: Record<string, unknown> = {}) {
  return { targetId: "lab-01", displayName: "Lab profile", transport: "ssh", host: "lab.example.test",
    user: "reader", defaultCwd: "/srv/app", enforcement: "restricted_ro", pathScopes: ["/srv/app"],
    privateKey, knownHosts, ...patch };
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-target-admin-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const db = new Database(":memory:");
  cleanup.push(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE agents(agent_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
    INSERT INTO agents(agent_id) VALUES('agent-a'),('agent-b');
    CREATE TABLE audit(audit_id TEXT PRIMARY KEY,action TEXT NOT NULL,entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,detail_json TEXT NOT NULL,created_at INTEGER NOT NULL);`);
  db.exec(EXECUTION_TARGET_TABLES_DDL);
  const registry = new TargetRegistry(db);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const dependencies = { registry, credentials, paths };
  return { ...dependencies, db, admin: new TargetAdmin(dependencies), resolver: new TargetConnectionResolver(dependencies) };
}
function documentFor(f: ReturnType<typeof fixture>) {
  const target = f.registry.getTarget("lab-01")!;
  const entry = f.credentials.getDingTalkSecret(target.credentialRef);
  return { target, entry, document: JSON.parse(entry.value) as Record<string, unknown> };
}
function overwriteDocument(f: ReturnType<typeof fixture>, patch: Record<string, unknown>, generation = 1) {
  const { target, document } = documentFor(f);
  const vault = JSON.parse(readFileSync(f.paths.credentialsFile, "utf8"));
  vault.values[target.credentialRef] = { generation, value: JSON.stringify({ ...document, ...patch }) };
  writeFileSync(f.paths.credentialsFile, JSON.stringify(vault), { mode: 0o600 });
}

describe("trusted-owner target administration", () => {
  test("creates strict by default with a write-only structured credential and safe projection", () => {
    const f = fixture();
    const view = f.admin.create(profile());
    expect(view).toMatchObject({ targetId: "lab-01", configVersion: 1, hostKeyPolicy: "strict", port: 22,
      attestationStatus: "missing", credentialStatus: "configured" });
    const { target, entry, document } = documentFor(f);
    expect(target.credentialRef).toMatch(/^ssh-target:[0-9a-f-]{36}$/u);
    expect(target.knownHostsRef).toBe(target.credentialRef);
    expect(entry.generation).toBe(1);
    expect(document).toMatchObject({ schemaVersion: 1, kind: "ssh-target", targetId: "lab-01", configVersion: 1,
      generation: 1, secret: privateKey.trim(), knownHosts: knownHosts.trim() });
    expect(f.admin.list()).toEqual([view]);
    expect(f.admin.detail("lab-01")).toEqual(view);
    const publicJson = JSON.stringify([view, f.admin.list(), f.admin.detail("lab-01"), f.db.query("SELECT * FROM audit").all()]);
    for (const sensitive of [privateKey.trim(), knownHosts.trim(), target.credentialRef, "BEGIN PRIVATE KEY", "identityFile", "knownHostsFile"]) {
      expect(publicJson).not.toContain(sensitive);
    }
    expect(redact(privateKey.trim(), f.credentials.redactionSecrets())).toBe("[REDACTED]");
    expect(lstatSync(f.paths.credentialsFile).mode & 0o777).toBe(0o600);
  });

  test("strict requires host material and rejects empty, malformed or nonmatching known-host text", () => {
    const f = fixture();
    for (const material of [undefined, "", "# comment only", "not a host key", knownHosts.replace("lab.example.test", "other.example.test")]) {
      expect(() => f.admin.create(profile({ knownHosts: material }))).toThrow();
    }
    expect(f.admin.list()).toEqual([]);
    expect(f.db.query("SELECT count(*) AS n FROM audit").get()).toEqual({ n: 0 });
    expect(existsSync(f.paths.credentialsFile)).toBe(false);
  });

  test("fingerprint-only strict config is explicitly waiting for Runtime key verification", () => {
    const f = fixture();
    const view = f.admin.create(profile({ knownHosts: undefined, hostKeyFingerprints: [fingerprint] }));
    expect(view.credentialStatus).toBe("needs_runtime_key_verification");
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("needs_runtime_key_verification");
    expect(existsSync(join(f.paths.root, "ssh-target-credentials"))).toBe(false);
  });

  test("strict provided host keys must agree with configured fingerprints", () => {
    const f = fixture();
    const otherFingerprint = `SHA256:${Buffer.alloc(32, 9).toString("base64").replace(/=+$/u, "")}`;
    expect(() => f.admin.create(profile({ hostKeyFingerprints: [otherFingerprint] }))).toThrow();
    expect(f.admin.create(profile({ hostKeyFingerprints: [fingerprint] })).credentialStatus).toBe("configured");
  });

  test("accept-new requires literal per-target confirmation at creation", () => {
    const f = fixture();
    for (const confirmAcceptNew of [undefined, false, "true", 1]) {
      expect(() => f.admin.create(profile({ knownHosts: undefined, hostKeyPolicy: "accept-new", confirmAcceptNew }))).toThrow();
    }
    expect(f.admin.create(profile({ knownHosts: undefined, hostKeyPolicy: "accept-new", confirmAcceptNew: true })).credentialStatus).toBe("configured");
    expect(documentFor(f).document.acceptNewConfirmed).toBe(true);
  });

  test("switching to TOFU or changing its identity requires fresh confirmation", () => {
    const f = fixture(); f.admin.create(profile());
    expect(() => f.admin.update("lab-01", 1, { hostKeyPolicy: "accept-new", knownHosts: null })).toThrow();
    f.admin.update("lab-01", 1, { hostKeyPolicy: "accept-new", knownHosts: null, confirmAcceptNew: true });
    for (const patch of [{ host: "other.example.test" }, { user: "other" }, { port: 2222 }, { privateKey: rotatedKey }, { knownHosts }]) {
      expect(() => f.admin.update("lab-01", 2, patch)).toThrow();
    }
    expect(f.admin.update("lab-01", 2, { displayName: "Renamed" }).configVersion).toBe(3);
    expect(f.admin.update("lab-01", 3, { host: "other.example.test", confirmAcceptNew: true }).configVersion).toBe(4);
    expect(() => f.admin.update("lab-01", 4, { hostKeyPolicy: "strict" })).toThrow();
  });

  test("rejects body authority, reference, path and credential mechanism overrides", () => {
    const f = fixture(); f.admin.create(profile());
    for (const field of ["actor", "authority", "owner", "credentialRef", "knownHostsRef", "identityFile", "knownHostsFile", "password", "sshAgent", "configVersion"]) {
      expect(() => f.admin.create(profile({ [field]: "INJECTED" }))).toThrow("target_input_invalid");
      expect(() => f.admin.update("lab-01", 1, { [field]: "INJECTED" })).toThrow("target_input_invalid");
    }
    expect(() => f.admin.update("lab-01", 1, { targetId: "other" })).toThrow();
    expect(() => f.admin.create(profile({ host: "-oProxyCommand=x" }))).toThrow();
    expect(() => f.admin.update("lab-01", 1, { limits: { timeoutMs: Infinity } })).toThrow();
  });

  test("bounds keys and rejects encrypted, public, malformed and interactive material without leaking it", () => {
    const f = fixture();
    const encrypted = keys.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "fixture-only" }).toString();
    for (const key of ["", "ssh-agent", "PRIVATE_SENTINEL", privateKey.repeat(100), encrypted,
      keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      "-----BEGIN PRIVATE KEY-----\nYWJj\n-----END PRIVATE KEY-----", privateKey + "\npassword=bad"]) {
      let message = "";
      try { f.admin.create(profile({ privateKey: key })); } catch (error) { message = String(error); }
      expect(message).toContain("target_input_invalid");
      expect(message).not.toContain("PRIVATE_SENTINEL");
      expect(message).not.toContain("BEGIN");
    }
    expect(() => f.admin.create(profile({ knownHosts: knownHosts.repeat(100) }))).toThrow();
    expect(f.admin.list()).toEqual([]);
  });

  test("recognizes unencrypted OpenSSH framing but rejects encrypted envelopes", () => {
    const f = fixture();
    const one = Buffer.from([0, 0, 0, 1]);
    const check = Buffer.from([1, 2, 3, 4]);
    const seed = keys.privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32);
    const block = Buffer.concat([check, check, sshString("ssh-ed25519"), sshString(publicBytes),
      sshString(Buffer.concat([seed, publicBytes])), sshString("synthetic fixture"), Buffer.from([1, 2, 3, 4, 5])]);
    const envelope = (cipher: string) => {
      const bytes = Buffer.concat([Buffer.from("openssh-key-v1\0"), sshString(cipher), sshString("none"), sshString(""),
        one, sshString(hostBlob), sshString(block)]);
      return `-----BEGIN OPENSSH PRIVATE KEY-----\n${bytes.toString("base64")}\n-----END OPENSSH PRIVATE KEY-----`;
    };
    expect(() => f.admin.create(profile({ privateKey: envelope("aes256-ctr") }))).toThrow();
    expect(f.admin.create(profile({ privateKey: envelope("none") })).credentialStatus).toBe("configured");
  });

  test("immutable key and known-host rotations bump versions while retaining previous credentials", () => {
    const f = fixture(); f.admin.create(profile());
    const initial = documentFor(f);
    f.admin.update("lab-01", 1, { privateKey: rotatedKey });
    const rotated = documentFor(f);
    expect(rotated.target.configVersion).toBe(2);
    expect(rotated.target.credentialRef).not.toBe(initial.target.credentialRef);
    expect(f.credentials.getDingTalkSecret(initial.target.credentialRef)).toEqual(initial.entry);
    f.admin.update("lab-01", 2, { knownHosts: `${knownHosts.trim()} fixture rotation\n` });
    const third = documentFor(f);
    expect(third.target.configVersion).toBe(3);
    expect(third.target.credentialRef).not.toBe(rotated.target.credentialRef);
    expect(f.credentials.getDingTalkSecret(rotated.target.credentialRef)).toEqual(rotated.entry);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow(TargetRevisionConflictError);
    expect(JSON.stringify(f.db.query("SELECT * FROM audit").all())).not.toContain("ssh-target:");
    expect(f.admin.update("lab-01", 3, { privateKey: rotatedKey }).configVersion).toBe(4);
  });

  test("no-op patches keep the generation; metadata changes get version-matching documents", () => {
    const f = fixture(); const created = f.admin.create(profile()); const first = documentFor(f);
    expect(f.admin.update("lab-01", 1, { port: undefined, enabled: undefined })).toEqual(created);
    expect(documentFor(f).target.credentialRef).toBe(first.target.credentialRef);
    f.admin.update("lab-01", 1, { displayName: "New name" });
    expect(documentFor(f).document.configVersion).toBe(2);
    expect(f.resolver.resolveConnection("lab-01", 2).configVersion).toBe(2);
  });

  test("stale target CAS restores the credential snapshot under the existing store lock", () => {
    const f = fixture(); f.admin.create(profile());
    const before = readFileSync(f.paths.credentialsFile, "utf8");
    expect(() => f.admin.update("lab-01", 9, { privateKey: rotatedKey })).toThrow(TargetRevisionConflictError);
    expect(readFileSync(f.paths.credentialsFile, "utf8")).toBe(before);
    expect(() => f.admin.create(profile())).toThrow(TargetRevisionConflictError);
    expect(readFileSync(f.paths.credentialsFile, "utf8")).toBe(before);
    expect(f.registry.getTarget("lab-01")?.configVersion).toBe(1);
  });

  test("registry commit failure rolls back credentials but presentation failure never does", () => {
    const f = fixture(); f.admin.create(profile());
    const before = readFileSync(f.paths.credentialsFile, "utf8");
    f.db.exec(`CREATE TRIGGER fail_update BEFORE INSERT ON audit WHEN NEW.action='execution_target.updated'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;`);
    expect(() => f.admin.update("lab-01", 1, { privateKey: rotatedKey })).toThrow();
    expect(readFileSync(f.paths.credentialsFile, "utf8")).toBe(before);
    f.db.exec("DROP TRIGGER fail_update");
    // Instance-only fault: not a shared prototype/global mutation.
    const get = f.credentials.getDingTalkSecret.bind(f.credentials);
    f.credentials.getDingTalkSecret = (ref) => {
      if (f.registry.getTarget("lab-01")!.configVersion > 1) throw new Error("presentation fixture");
      return get(ref);
    };
    expect(f.admin.update("lab-01", 1, { privateKey: rotatedKey }).credentialStatus).toBe("invalid");
    expect(f.registry.getTarget("lab-01")!.configVersion).toBe(2);
    f.credentials.getDingTalkSecret = get;
    expect(documentFor(f).document.secret).toBe(rotatedKey.trim());
  });

  test("many Agents share a stable profile; one host supports distinct profiles", () => {
    const f = fixture(); f.admin.create(profile());
    f.admin.create(profile({ targetId: "lab-admin", user: "admin", displayName: "Admin profile" }));
    const a = f.admin.bind({ agentId: "agent-a", targetId: "lab-01" });
    const b = f.admin.bind({ agentId: "agent-b", targetId: "lab-01" });
    f.admin.bind({ agentId: "agent-a", targetId: "lab-admin" });
    expect(f.registry.listBindings()).toHaveLength(3);
    expect(f.admin.list()).toHaveLength(2);
    expect(() => f.admin.bind({ agentId: "agent-a", targetId: "lab-admin", authority: "owner" })).toThrow();
    expect(() => f.admin.unbind(a.bindingId, 9)).toThrow(TargetRevisionConflictError);
    expect(f.admin.unbind(a.bindingId, a.revision).revision).toBe(2);
    expect(f.registry.getBinding(b.bindingId)).toEqual(b);
  });

  test("retirement unbinds assignments, retains credentials and fences recreation", () => {
    const f = fixture(); f.admin.create(profile()); f.admin.bind({ agentId: "agent-a", targetId: "lab-01" });
    const original = documentFor(f);
    expect(f.admin.retire("lab-01", 1)).toMatchObject({ configVersion: 2, enabled: false, credentialStatus: "inactive" });
    expect(f.admin.list()).toEqual([]);
    expect(f.admin.detail("lab-01")).toBeNull();
    expect(f.admin.detail("lab-01", { includeRetired: true })?.retiredAt).not.toBeNull();
    expect(f.registry.listBindings()).toEqual([]);
    expect(f.credentials.getDingTalkSecret(original.target.credentialRef)).toEqual(original.entry);
    expect(() => f.resolver.resolveConnection("lab-01", 2)).toThrow("target_unavailable");
    expect(() => f.admin.create(profile())).toThrow(TargetRevisionConflictError);
    expect(f.admin.create(profile(), 2).configVersion).toBe(3);
  });
});

describe("private Runtime credential resolution", () => {
  test("materializes only account-private hash-named files and returns a separate compatible DTO", () => {
    const f = fixture(); f.admin.create(profile());
    const target = documentFor(f).target;
    const hash = createHash("sha256").update(target.credentialRef).digest("hex");
    const connection = f.resolver.resolveConnection("lab-01", 1);
    expect(connection).toEqual({ targetId: "lab-01", configVersion: 1, host: "lab.example.test", user: "reader", port: 22,
      identityFile: join(f.paths.root, "ssh-target-credentials", hash, "identity"),
      knownHostsFile: join(f.paths.root, "ssh-target-credentials", hash, "known_hosts"),
      knownHostsVerified: true, hostKeyPolicy: "strict", defaultCwd: "/srv/app", limits: { timeoutMs: 30000, maxOutputBytes: 1048576 } });
    for (const path of [dirname(connection.identityFile), dirname(dirname(connection.identityFile))]) {
      expect(lstatSync(path).mode & 0o777).toBe(0o700);
    }
    for (const path of [connection.identityFile, connection.knownHostsFile]) expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(connection.identityFile, "utf8")).toBe(privateKey.trim() + "\n");
    expect(readFileSync(connection.knownHostsFile, "utf8")).toBe(knownHosts.trim() + "\n");
    expect(f.resolver.resolveConnection("lab-01", 1)).toEqual(connection);
    expect(JSON.stringify(f.admin.detail("lab-01"))).not.toContain(f.paths.root);
    expect("resolveConnection" in f.admin).toBe(false);
  });

  test("TOFU uses an empty isolated known_hosts only after recorded confirmation", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const connection = f.resolver.resolveConnection("lab-01", 1);
    expect(connection.hostKeyPolicy).toBe("accept-new");
    expect(readFileSync(connection.knownHostsFile, "utf8")).toBe("");
    overwriteDocument(f, { acceptNewConfirmed: false });
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("credential_invalid");
  });

  test("TOFU pins the first learned file and supports repeated resolutions without credential rotation", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    const metadataPath = join(dirname(c.knownHostsFile), "tofu-state.json");
    const metadata = () => JSON.parse(readFileSync(metadataPath, "utf8"));
    const original = documentFor(f);
    expect(metadata()).toMatchObject({ schemaVersion: 1, kind: "ssh-target-tofu-cache", ref: original.target.credentialRef,
      targetId: "lab-01", configVersion: 1, digest: null });
    expect(lstatSync(metadataPath).mode & 0o777).toBe(0o600);
    writeFileSync(c.knownHostsFile, knownHosts); // Synthetic authorized SSH first-use behavior.
    expect(f.resolver.resolveConnection("lab-01", 1)).toEqual(c);
    expect(new TargetConnectionResolver(f).resolveConnection("lab-01", 1)).toEqual(c);
    expect(metadata().digest).toBe(createHash("sha256").update(knownHosts).digest("hex"));
    expect(documentFor(f)).toEqual(original);
    expect(JSON.stringify([f.admin.detail("lab-01"), f.db.query("SELECT * FROM audit").all()])).not.toContain(metadata().digest);
  });

  test("renaming or rotating a login key preserves the already learned host key", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const first = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(first.knownHostsFile, knownHosts); f.resolver.resolveConnection("lab-01", 1);
    f.admin.update("lab-01", 1, { displayName: "Renamed" });
    const renamed = f.resolver.resolveConnection("lab-01", 2);
    expect(readFileSync(renamed.knownHostsFile, "utf8")).toBe(knownHosts);
    f.admin.update("lab-01", 2, { privateKey: rotatedKey, confirmAcceptNew: true });
    expect(readFileSync(f.resolver.resolveConnection("lab-01", 3).knownHostsFile, "utf8")).toBe(knownHosts);
  });
  test.each([{ host: "other.example.test" }, { port: 2222 }])("changing a trusted endpoint starts fresh host trust with explicit consent %j", patch => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const first = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(first.knownHostsFile, knownHosts); f.resolver.resolveConnection("lab-01", 1);
    f.admin.update("lab-01", 1, { displayName: "Renamed" });
    expect(() => f.admin.update("lab-01", 2, patch)).toThrow();
    f.admin.update("lab-01", 2, { ...patch, confirmAcceptNew: true });
    expect(readFileSync(f.resolver.resolveConnection("lab-01", 3).knownHostsFile, "utf8")).toBe("");
  });

  test("TOFU refuses later content changes until explicit credential reconfiguration", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(c.knownHostsFile, knownHosts); f.resolver.resolveConnection("lab-01", 1);
    const metadataPath = join(dirname(c.knownHostsFile), "tofu-state.json");
    const pinned = readFileSync(metadataPath, "utf8");
    const changed = knownHosts.trim() + " changed\n";
    writeFileSync(c.knownHostsFile, changed);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(readFileSync(metadataPath, "utf8")).toBe(pinned);
    f.admin.update("lab-01", 1, { knownHosts: changed, confirmAcceptNew: true });
    expect(f.resolver.resolveConnection("lab-01", 2).knownHostsFile).not.toBe(c.knownHostsFile);
  });

  test.each(["strict", "accept-new"])("preseeded %s never self-learns", (hostKeyPolicy) => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(c.knownHostsFile, knownHosts.trim() + " changed\n");
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(existsSync(join(dirname(c.knownHostsFile), "tofu-state.json"))).toBe(false);
  });

  test("TOFU cannot adopt an arbitrary existing generation directory without creation metadata", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const hash = createHash("sha256").update(documentFor(f).target.credentialRef).digest("hex");
    const directory = join(f.paths.root, "ssh-target-credentials", hash);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "identity"), privateKey.trim() + "\n", { mode: 0o600 });
    writeFileSync(join(directory, "known_hosts"), "", { mode: 0o600 });
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(existsSync(join(directory, "tofu-state.json"))).toBe(false);
  });

  test.each(["missing", "malformed", "symlink", "mode"])("TOFU fails closed on %s metadata", (failure) => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    const metadataPath = join(dirname(c.knownHostsFile), "tofu-state.json");
    const original = readFileSync(metadataPath, "utf8");
    if (failure === "missing") unlinkSync(metadataPath);
    else if (failure === "malformed") writeFileSync(metadataPath, "{");
    else if (failure === "mode") chmodSync(metadataPath, 0o644);
    else {
      const outside = join(f.paths.root, "metadata-substitute"); writeFileSync(outside, original, { mode: 0o600 });
      unlinkSync(metadataPath); symlinkSync(outside, metadataPath);
    }
    writeFileSync(c.knownHostsFile, knownHosts);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    if (failure === "mode") expect(lstatSync(metadataPath).mode & 0o777).toBe(0o644);
  });

  test.each([{ ref: "ssh-target:other" }, { targetId: "other" }, { configVersion: 2 }, { schemaVersion: 2 },
    { knownHostsFile: { dev: 0, ino: 0 } }])("TOFU rejects mismatched creation metadata %j", (patch) => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    const metadataPath = join(dirname(c.knownHostsFile), "tofu-state.json");
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    writeFileSync(metadataPath, JSON.stringify({ ...metadata, ...patch }));
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
  });

  test("TOFU serializes first pinning and fails closed during cooperative lock contention", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    const directory = dirname(c.knownHostsFile);
    const lock = join(directory, ".tofu-lock");
    const before = readFileSync(join(directory, "tofu-state.json"), "utf8");
    writeFileSync(c.knownHostsFile, knownHosts);
    writeFileSync(lock, "fixture active resolver", { flag: "wx", mode: 0o600 });
    const other = new TargetConnectionResolver(f);
    expect(() => other.resolveConnection("lab-01", 1)).toThrow("trust_cache_busy");
    expect(readFileSync(lock, "utf8")).toBe("fixture active resolver");
    expect(readFileSync(join(directory, "tofu-state.json"), "utf8")).toBe(before);
    unlinkSync(lock);
    expect(f.resolver.resolveConnection("lab-01", 1)).toEqual(c);
    expect(other.resolveConnection("lab-01", 1)).toEqual(c);
  });

  test("TOFU rejects replacement files even when their key contents match", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(c.knownHostsFile, knownHosts); f.resolver.resolveConnection("lab-01", 1);
    const replacement = join(dirname(c.knownHostsFile), "replacement");
    writeFileSync(replacement, knownHosts, { mode: 0o600 }); renameSync(replacement, c.knownHostsFile);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
  });

  test("TOFU learns only bounded target-specific host-key rows", () => {
    const f = fixture(); f.admin.create(profile({ hostKeyPolicy: "accept-new", knownHosts: undefined, confirmAcceptNew: true }));
    const c = f.resolver.resolveConnection("lab-01", 1);
    const metadataPath = join(dirname(c.knownHostsFile), "tofu-state.json");
    const before = readFileSync(metadataPath, "utf8");
    const otherHost = knownHosts.replace("lab.example.test", "other.example.test");
    for (const text of [otherHost, knownHosts + otherHost, "# no key", privateKey, knownHosts.repeat(100)]) {
      writeFileSync(c.knownHostsFile, text);
      expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
      expect(readFileSync(metadataPath, "utf8")).toBe(before);
    }
    writeFileSync(c.knownHostsFile, knownHosts);
    expect(f.resolver.resolveConnection("lab-01", 1)).toEqual(c);
  });

  test("missing documents have safe readiness and safe resolution errors", () => {
    const f = fixture(); f.admin.create(profile());
    const { target } = documentFor(f); f.credentials.deleteDingTalkSecret(target.credentialRef);
    expect(f.admin.detail("lab-01")?.credentialStatus).toBe("missing");
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("credential_missing");
    try { f.resolver.resolveConnection("lab-01", 1); } catch (error) { expect(String(error)).not.toContain(target.credentialRef); }
  });

  test.each([
    { targetId: "other" }, { configVersion: 2 }, { generation: 2 }, { schemaVersion: 2 }, { kind: "other" },
    { ref: "ssh-target:other" }, { configDigest: "0".repeat(64) }, { secret: "PRIVATE_SENTINEL" }, { knownHosts: "invalid" },
  ])("rejects mismatched or invalid immutable documents %j", (patch) => {
    const f = fixture(); f.admin.create(profile()); overwriteDocument(f, patch);
    expect(f.admin.detail("lab-01")?.credentialStatus).toBe("invalid");
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("credential_invalid");
  });

  test("rejects overwritten store generations and split known-host references", () => {
    const f = fixture(); f.admin.create(profile()); overwriteDocument(f, {}, 2);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("credential_invalid");
    overwriteDocument(f, {}, 1);
    f.registry.updateTarget("lab-01", 1, { knownHostsRef: "ssh-target:substituted" });
    expect(() => f.resolver.resolveConnection("lab-01", 2)).toThrow("credential_invalid");
  });

  test.each(["directory", "generation", "identity", "known_hosts"])("refuses symlink substitution at %s", (at) => {
    const f = fixture(); f.admin.create(profile());
    const connection = f.resolver.resolveConnection("lab-01", 1);
    const path = at === "directory" ? dirname(dirname(connection.identityFile)) : at === "generation" ? dirname(connection.identityFile)
      : at === "identity" ? connection.identityFile : connection.knownHostsFile;
    const outside = join(f.paths.root, "untouched");
    if (at === "directory" || at === "generation") mkdirSync(outside, { mode: 0o755 });
    else writeFileSync(outside, "DO NOT MODIFY", { mode: 0o644 });
    rmSync(path, { recursive: true }); symlinkSync(outside, path);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(lstatSync(outside).mode & 0o777).toBe(at === "directory" || at === "generation" ? 0o755 : 0o644);
    if (at === "identity" || at === "known_hosts") expect(readFileSync(outside, "utf8")).toBe("DO NOT MODIFY");
  });

  test("rejects existing insecure directories without chmod", () => {
    const f = fixture(); f.admin.create(profile()); const directory = join(f.paths.root, "ssh-target-credentials");
    mkdirSync(directory, { mode: 0o755 });
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(lstatSync(directory).mode & 0o777).toBe(0o755);
    rmSync(directory, { recursive: true }); chmodSync(f.paths.root, 0o755);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    expect(lstatSync(f.paths.root).mode & 0o777).toBe(0o755);
  });

  test("refuses unexpected contents, hard links and insecure file modes", () => {
    const f = fixture(); f.admin.create(profile()); const c = f.resolver.resolveConnection("lab-01", 1);
    writeFileSync(c.knownHostsFile, "unexpected");
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    writeFileSync(c.knownHostsFile, knownHosts.trim() + "\n"); chmodSync(c.identityFile, 0o644);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    chmodSync(c.identityFile, 0o600); const alias = join(f.paths.root, "hard-link"); linkSync(c.identityFile, alias);
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
    unlinkSync(alias);
    expect(f.resolver.resolveConnection("lab-01", 1)).toEqual(c);
  });

  test("refuses a symlinked account root", () => {
    const f = fixture(); f.admin.create(profile());
    const alias = join(f.paths.root, "root-alias"); symlinkSync(f.paths.root, alias);
    const resolver = new TargetConnectionResolver({ ...f, paths: { ...f.paths, root: alias } });
    expect(() => resolver.resolveConnection("lab-01", 1)).toThrow("unsafe_credential_path");
  });

  test("honors configured command timeouts above ten minutes while bounding output", () => {
    const f = fixture();
    f.admin.create(profile({ limits: { timeoutMs: 3600000, maxOutputBytes: 16777216, maxConcurrency: 32 } }));
    expect(f.resolver.resolveConnection("lab-01", 1).limits).toEqual({ timeoutMs: 3600000, maxOutputBytes: 1048576 });
    f.admin.update("lab-01", 1, { limits: { timeoutMs: 3, maxOutputBytes: 17, maxConcurrency: 1 } });
    expect(f.resolver.resolveConnection("lab-01", 2).limits).toEqual({ timeoutMs: 3, maxOutputBytes: 17 });
  });

  test("refuses target-model usernames not supported by the current Runtime transport", () => {
    const f = fixture(); f.admin.create(profile({ user: "machine$" }));
    expect(() => f.resolver.resolveConnection("lab-01", 1)).toThrow("runtime_connection_unsupported");
    expect(existsSync(join(f.paths.root, "ssh-target-credentials"))).toBe(false);
  });

  test("disabled targets and stale/invalid versions never materialize", () => {
    const f = fixture(); f.admin.create(profile({ enabled: false }));
    expect(f.admin.detail("lab-01")?.credentialStatus).toBe("inactive");
    for (const version of [0, 1, 9, NaN]) expect(() => f.resolver.resolveConnection("lab-01", version)).toThrow();
    expect(existsSync(join(f.paths.root, "ssh-target-credentials"))).toBe(false);
  });

  test("implementation has no process, network, environment-key or user-file escape hatches", () => {
    for (const filename of ["target-admin.ts", "target-credentials.ts"]) {
      const source = readFileSync(new URL(`../src/ops/${filename}`, import.meta.url), "utf8");
      expect(source).not.toMatch(/(?:node:child_process|Bun\.(?:spawn|spawnSync)|\bfetch\s*\(|node:(?:http|https|net|tls)|process\.env|homedir\s*\(|ssh-keyscan|ssh-keygen)/u);
    }
  });
});
