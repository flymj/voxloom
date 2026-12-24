import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess } from "@aerie/agent-core";
import { LinkError } from "../src/executor/link-protocol.ts";
import {
  AGENT_ARTIFACT_ERROR_CODES, AGENT_ARTIFACT_LIMITS, AGENT_ARTIFACT_OPERATIONS, AGENT_ARTIFACT_PROVIDER_ID, AgentArtifactError,
} from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import {
  agentArtifactBindingForDispatch, agentArtifactRefusalMessage, createAgentArtifactCapabilityProvider, type AgentArtifactCapabilityRun,
} from "../src/executor/agent-artifacts-capability.ts";

const clientId = "voxloom:agent-artifact-request";
const REV = "33333333-3333-4333-8333-333333333333";
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${clientId}`, subject_revision: 3,
  grants: [{ provider_id: AGENT_ARTIFACT_PROVIDER_ID, operations: [...AGENT_ARTIFACT_OPERATIONS] }],
};
const context = (extra: Partial<inProcess.HostCapabilityInvocationContext> = {}): inProcess.HostCapabilityInvocationContext => ({
  provider_id: AGENT_ARTIFACT_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 3,
  session_id: "session", run_id: "runtime-run", client_request_id: clientId, origin_client_request_id: clientId,
  call_id: "tool-call-1", signal: new AbortController().signal, ...extra,
});
const run = (extra: Partial<AgentArtifactCapabilityRun> = {}): AgentArtifactCapabilityRun => ({
  runRef: "opaque-run-ref", personal: {}, artifactsEnabled: true, deadlineAt: Date.now() + 30_000,
  final: false, cancelled: false, artifactsBinding: binding, ...extra,
});
const view = (extra: Record<string, unknown> = {}) => ({
  artifact_id: REV, revision_id: REV, kind: "text", name: "n", media_type: "text/plain", size_bytes: 2, sha256: sha("hi"),
  origin: "self", state: "available", created_at: 1, ...extra,
});

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function workspace(): string { const d = mkdtempSync(join(tmpdir(), "artifact-cap-")); dirs.push(d); return d; }

function setup(ws: string | null, handler: (op: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>) {
  const calls: { op: string; args: Record<string, unknown>; toolCallId: string }[] = [];
  const record = run();
  const provider = createAgentArtifactCapabilityProvider({
    runForClientRequestId: id => id === clientId ? record : undefined,
    workspaceDirFor: () => ws,
    async invoke(_ref, op, args, ctx) { calls.push({ op, args, toolCallId: ctx.toolCallId }); return await handler(op, args); },
  });
  return { provider, calls, record };
}

test("binding is granted only to a trusted personal dispatch and shares the personal subject", () => {
  expect(agentArtifactBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3 })).toEqual(binding);
  for (const changed of [{ enabled: false }, { personal: null }, { instructionRevision: 0 }, { instructionRevision: 1.5 }]) {
    expect(agentArtifactBindingForDispatch({ enabled: true, personal: {}, clientRequestId: clientId, instructionRevision: 3, ...changed })).toBeNull();
  }
});

test("provider exposes the five operations; text/json/list/describe pass through validated", async () => {
  const { provider, calls } = setup(null, op => op === "list" ? { artifacts: [view()] } : { artifact: view() });
  expect(provider.namespace).toBe("agent_artifacts");
  expect(Object.keys(provider.operations)).toEqual([...AGENT_ARTIFACT_OPERATIONS]);
  // A text or JSON publish also says how to show it: only a link the Agent writes into its reply.
  const published = { artifact: view(), link: `artifact://${view().revision_id}`, note: expect.stringContaining("引用") };
  expect(await provider.invoke(context(), "publish", { kind: "text", name: "n", text: "hi" })).toEqual(published);
  expect(await provider.invoke(context(), "publish", { kind: "json", name: "n", data: { a: 1 } })).toEqual(published);
  expect(await provider.invoke(context(), "list", {})).toEqual({ artifacts: [view()] });
  expect(await provider.invoke(context(), "describe", { revision_id: REV })).toEqual({ artifact: view() });
  expect(calls[0]).toEqual({ op: "publish", args: { kind: "text", name: "n", media_type: "text/plain", text: "hi" }, toolCallId: "tool-call-1" });
  expect(calls).toHaveLength(4);
});

test("handoff validates its ids and returns the views the caller will see", async () => {
  const { provider, calls } = setup(null, () => ({ handed: [view({ origin: "child" })] }));
  expect(await provider.invoke(context(), "handoff", { revision_ids: [REV] })).toEqual({ handed: [view({ origin: "child" })] });
  expect(calls[0]).toEqual({ op: "handoff", args: { revision_ids: [REV] }, toolCallId: "tool-call-1" });
  for (const bad of [{}, { revision_ids: [] }, { revision_ids: ["nope"] }, { revision_ids: Array(33).fill(REV) }, { revision_ids: [REV], extra: 1 }]) {
    await expect(provider.invoke(context(), "handoff", bad)).rejects.toMatchObject({ code: "agent_artifact_invalid_input" });
  }
  await expect(setup(null, () => ({ handed: [] })).provider.invoke(context(), "handoff", { revision_ids: [REV] })).rejects.toMatchObject({ code: "agent_artifact_failed" });
  expect(calls).toHaveLength(1);
});

test("refusals are fixed codes and never reach the host", async () => {
  const { provider, calls, record } = setup(null, () => ({ artifact: view() }));
  const aborted = new AbortController(); aborted.abort();
  await expect(provider.invoke(context({ signal: aborted.signal }), "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_cancelled" });
  for (const c of [context({ client_request_id: "x", origin_client_request_id: "x" }), context({ subject_id: "forged" }), context({ subject_revision: 9 }), context({ provider_id: "other" })]) {
    await expect(provider.invoke(c, "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_unavailable" });
  }
  for (const changed of [{ artifactsEnabled: false }, { personal: null }, { final: true }, { artifactsBinding: null }]) {
    Object.assign(record, changed);
    await expect(provider.invoke(context(), "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_unavailable" });
    Object.assign(record, run());
  }
  record.cancelled = true;
  await expect(provider.invoke(context(), "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_cancelled" });
  record.cancelled = false; record.deadlineAt = Date.now() - 1;
  await expect(provider.invoke(context(), "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_timed_out" });
  record.deadlineAt = Date.now() + 30_000;
  for (const [op, bad] of [["describe", { revision_id: "nope" }], ["publish", { kind: "text", name: "n" }], ["list", { x: 1 }], ["delete", {}], ["read", { revision_id: REV, extra: 1 }]] as const) {
    await expect(provider.invoke(context(), op, bad)).rejects.toMatchObject({ code: "agent_artifact_invalid_input" });
  }
  expect(calls).toHaveLength(0);
});

test("host failures map to fixed model-safe errors and bad results are rejected", async () => {
  const mk = (fn: () => Promise<Record<string, unknown>>) => setup(null, fn).provider;
  await expect(mk(async () => ({ artifact: view(), path: "/private" })).invoke(context(), "describe", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_failed" });
  for (const code of AGENT_ARTIFACT_ERROR_CODES) {
    expect(agentArtifactRefusalMessage(code)).not.toBe("");
    await expect(mk(async () => { throw new AgentArtifactError(code); }).invoke(context(), "describe", { revision_id: REV })).rejects.toMatchObject({ code });
  }
  for (const [error, expected] of [
    [new LinkError("link_closed"), "agent_artifact_unavailable"], [new LinkError("link_deadline_exceeded"), "agent_artifact_timed_out"],
    [new LinkError("link_aborted"), "agent_artifact_cancelled"], [new Error("/private/key secret"), "agent_artifact_failed"],
  ] as const) {
    try { await mk(async () => { throw error; }).invoke(context(), "describe", { revision_id: REV }); throw new Error("expected refusal"); }
    catch (caught) { expect(caught).toBeInstanceOf(inProcess.HostCapabilityError); expect(caught).toMatchObject({ code: expected }); expect(String(caught)).not.toContain("secret"); }
  }
});

test("publish file reads inside the workspace and sends bytes with their hash", async () => {
  const ws = workspace();
  mkdirSync(join(ws, "out"));
  const bytes = Buffer.from([0, 1, 2, 250, 255]);
  writeFileSync(join(ws, "out", "f.bin"), bytes);
  const { provider, calls } = setup(ws, () => ({ artifact: view({ kind: "file", media_type: "application/octet-stream", size_bytes: 5, sha256: sha(bytes) }) }));
  const result = await provider.invoke(context(), "publish", { kind: "file", name: "f", path: "out/f.bin" });
  expect((result as { artifact: { kind: string } }).artifact.kind).toBe("file");
  expect(calls[0]!.args).toMatchObject({ kind: "file", path: "out/f.bin", bytes_base64: bytes.toString("base64"), sha256: sha(bytes) });
});

test("publish file refuses escapes, symlinks, directories, missing and oversized files", async () => {
  const outer = workspace();
  const ws = join(outer, "ws");
  mkdirSync(ws);
  writeFileSync(join(outer, "secret"), "secret");
  symlinkSync(join(outer, "secret"), join(ws, "link"));
  symlinkSync(outer, join(ws, "dirlink"));
  mkdirSync(join(ws, "d"));
  writeFileSync(join(ws, "big"), Buffer.alloc(AGENT_ARTIFACT_LIMITS.fileMaxBytes + 1));
  const { provider, calls } = setup(ws, () => ({ artifact: view() }));
  for (const path of ["../secret", "/etc/hostname", "link", "dirlink/secret", "d", "missing", "a/../../secret"]) {
    const error = await provider.invoke(context(), "publish", { kind: "file", name: "f", path }).catch(e => e);
    expect(error).toMatchObject({ code: "agent_artifact_path_invalid" });
    expect(String(error)).not.toContain(outer);
  }
  await expect(provider.invoke(context(), "publish", { kind: "file", name: "f", path: "big" })).rejects.toMatchObject({ code: "agent_artifact_too_large" });
  const none = setup(null, () => ({ artifact: view() }));
  await expect(none.provider.invoke(context(), "publish", { kind: "file", name: "f", path: "x" })).rejects.toMatchObject({ code: "agent_artifact_path_invalid" });
  expect(calls).toHaveLength(0);
});

test("read materializes a verified file into the workspace and returns a relative path", async () => {
  const ws = workspace();
  const bytes = Buffer.from("hello file");
  const meta = view({ kind: "file", name: "my report?.txt", media_type: "text/plain", size_bytes: bytes.length, sha256: sha(bytes) });
  const { provider } = setup(ws, () => ({ artifact: meta, bytes_base64: bytes.toString("base64") }));
  const expected = `artifacts/${REV}-my_report_.txt`;
  expect(await provider.invoke(context(), "read", { revision_id: REV })).toEqual({ artifact: meta, path: expected });
  expect(readFileSync(join(ws, expected))).toEqual(bytes);
  expect(statSync(join(ws, expected)).mode & 0o777).toBe(0o600);
  expect(statSync(join(ws, "artifacts")).mode & 0o777).toBe(0o700);
  // Same path and same hash is idempotent.
  expect(await provider.invoke(context(), "read", { revision_id: REV, materialize: true })).toEqual({ artifact: meta, path: expected });
  // A different file already at the path is never replaced.
  writeFileSync(join(ws, expected), "tampered");
  await expect(provider.invoke(context(), "read", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_failed" });
  expect(readFileSync(join(ws, expected), "utf8")).toBe("tampered");
});

test("read refuses bytes that do not match the metadata and writes nothing", async () => {
  const ws = workspace();
  const bytes = Buffer.from("hello file");
  const base = { kind: "file", media_type: "text/plain", size_bytes: bytes.length, sha256: sha(bytes) };
  for (const [meta, b64] of [
    [view({ ...base, sha256: "0".repeat(64) }), bytes.toString("base64")],
    [view({ ...base, size_bytes: 3 }), bytes.toString("base64")],
    [view(base), undefined],
  ] as const) {
    const { provider } = setup(ws, () => ({ artifact: meta, ...(b64 === undefined ? {} : { bytes_base64: b64 }) }));
    await expect(provider.invoke(context(), "read", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_failed" });
  }
  expect(existsSync(join(ws, "artifacts"))).toBe(false);
});

test("read returns text and JSON inline", async () => {
  const text = setup(null, () => ({ artifact: view(), text: "hi" }));
  expect(await text.provider.invoke(context(), "read", { revision_id: REV })).toEqual({ artifact: view(), text: "hi" });
  const jsonMeta = view({ kind: "json", media_type: "application/json" });
  const json = setup(null, () => ({ artifact: jsonMeta, data: { a: 1 } }));
  expect(await json.provider.invoke(context(), "read", { revision_id: REV })).toEqual({ artifact: jsonMeta, data: { a: 1 } });
});

test("without a workspace a small text attachment is returned inline and any other file is refused", async () => {
  const bytes = Buffer.from("host,open\na,2\n");
  const file = (media_type: string, content: Buffer) => setup(null, () => ({ artifact: view({ kind: "file", name: "samples.csv", media_type, size_bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") }), bytes_base64: content.toString("base64") })).provider;
  expect(await file("text/csv", bytes).invoke(context(), "read", { revision_id: REV })).toMatchObject({ text: bytes.toString() });
  for (const [type, content] of [["application/octet-stream", bytes], ["text/plain", Buffer.from([0xff, 0xfe, 0x00])], ["text/plain", Buffer.alloc(256 * 1024 + 1, 65)]] as const) {
    await expect(file(type, content).invoke(context(), "read", { revision_id: REV })).rejects.toMatchObject({ code: "agent_artifact_failed" });
  }
  await expect(setup(null, () => ({ artifact: view() })).provider.invoke(context(), "publish", { kind: "file", name: "x", path: "out/x" })).rejects.toMatchObject({ code: "agent_artifact_path_invalid" });
});
