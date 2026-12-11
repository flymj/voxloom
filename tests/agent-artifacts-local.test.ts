import { featureEnabled } from "../src/config/features.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// S4-F: agent_artifacts end to end (parent side) on the agent_call fixture. Real in-process RuntimeHost + PersonalToolsService + real control store; only the model is scripted.
// The fake model picks the agent_call.* tool from request.tool_schemas, one scripted step per tool result seen so far.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AGENT_CALL_NAMESPACE } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AGENT_ARTIFACT_NAMESPACE } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { IMAGEGEN_NAMESPACE } from "../src/accounts/personal-tools/imagegen-protocol.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { randomUUID } from "node:crypto";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Args = Record<string, unknown> | ((toolResults: string[]) => Record<string, unknown>);
type Step = { tool: "call" | "submit" | "wait" | "send_input" | "cancel" | "list" | "ask" | "art.publish" | "art.list" | "art.describe" | "art.read" | "art.handoff"; args: Args; id?: string };
const NAMES = ["ALPHA", "BETA", "GAMMA", "DELTA"] as const;
type Name = (typeof NAMES)[number];
const marker = (name: Name) => `AGENT-${name}-MARK`;

const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };
const flat = (name: string) => name.replace(/[._-]/g, "");
const toolCall = (name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};
const callIdOf = (results: string[]): string => {
  const found = /"call_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "");
  if (!found) throw new Error("no call_id in the last tool result");
  return found[1]!;
};

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-local-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agents = {} as Record<Name, { agentId: string; revision: number }>;
  for (const name of NAMES) {
    const created = registry.createAgent({ displayName: name[0] + name.slice(1).toLowerCase(), modelId: "fixture:model", instructions: `Be brief. ${marker(name)}` });
    agents[name] = { agentId: created.agentId, revision: created.revision };
  }
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const scripts: Partial<Record<Name, Step[]>> = {};
  const finals: Partial<Record<Name, string>> = {};
  /** Per agent: model latency in ms, or "block" until released/aborted. */
  const hold: Partial<Record<Name, number | "block">> = {};
  const released = new Set<Name>();
  const requests = new Map<Name, llmGateway.ModelRequest[]>();
  const callable = { excluded: new Set<Name>() };
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const text = JSON.stringify(request.messages);
      const name = NAMES.find(n => text.includes(marker(n)));
      if (name === undefined) {
        yield { kind: "model.content.delta", payload: { delta: "Done." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      requests.set(name, [...(requests.get(name) ?? []), request]);
      const wait = hold[name];
      if (wait === "block") { for (let i = 0; i < 400 && !released.has(name) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25); }
      else if (typeof wait === "number") await Bun.sleep(wait);
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const step = scripts[name]?.[results.length];
      if (!step) {
        yield { kind: "model.content.delta", payload: { delta: finals[name] ?? "Done." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const names = request.tool_schemas.map(schemaName);
      const wanted = step.tool === "ask" ? "ask_user_question" : step.tool.startsWith("art.") ? names.find(n => flat(n) === `agentartifacts${step.tool.slice(4)}`)
        : names.find(n => flat(n) === `agentcall${step.tool.replace(/_/g, "")}`);
      expect(wanted).toBeDefined();
      const args = typeof step.args === "function" ? step.args(results) : step.args;
      yield* toolCall(wanted!, args, step.id ?? `call-${name}-${results.length}`);
    },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: { callableAgents: () => NAMES.filter(n => !callable.excluded.has(n)).map(n => ({
      ownerAccountId: USER, agentId: agents[n].agentId, revision: agents[n].revision, name: n, summary: `${n} agent`, maxTaskRuntimeSeconds: 300 })) },
    execution: {
      paths,
      inProcessForTests: { runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  expect(inner.hostCapabilities?.map((provider) => provider.namespace)).toEqual([
    AGENT_CALL_NAMESPACE, AGENT_ARTIFACT_NAMESPACE, IMAGEGEN_NAMESPACE, ...(featureEnabled("a2a") ? ["a2a_inbox"] : []),
  ]);
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => { for (const n of NAMES) released.add(n); }, () => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const start = (name: Name) => service.createTask(USER, { agent: { ownerAccountId: USER, agentId: agents[name].agentId, revision: agents[name].revision },
    input: `Task for ${name.toLowerCase()}`, idempotencyKey: randomUUID() });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 1200; i += 1) { const view = await service.task(USER, id); if (pick(view)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(USER, id)).status);
  };
  const untilCall = async (parentId: string, pick: (state: string) => boolean) => {
    for (let i = 0; i < 1200; i += 1) {
      const calls = side.collaboration().listByParent(USER, parentId);
      if (calls.length > 0 && pick(calls[0]!.state)) return calls;
      await Bun.sleep(25);
    }
    throw new Error("call timeout");
  };
  const results = (name: Name): string[] => (requests.get(name) ?? []).at(-1)?.messages.filter(m => m.role === "tool").map(m => String(m.content)) ?? [];
  const calls = (parentId: string) => side.collaboration().listByParent(USER, parentId);
  return { service, side, agents, scripts, finals, hold, released, callable, requests, start, until, untilCall, results, calls };
}

const target = (f: Awaited<ReturnType<typeof fixture>>, name: Name) => ({ agent_id: f.agents[name].agentId, owner_account_id: USER });
const REQ = "Please answer with your result.";

const compact = (value: string) => value.replace(/"\s*:\s*/g, '":').replace(/,\s+"/g, ',"');
const NOT_FOUND = /agent_artifact_not_found|找不到该产物版本/;
/** The i-th revision_id mentioned in a tool result (the artifact of a publish, the first listed one, ...). */
const revisionIn = (result: string | undefined, nth = 0): string => {
  const all = [...(result ?? "").matchAll(/"revision_id"\s*:\s*"([0-9a-f-]{36})"/g)].map(m => m[1]!);
  if (all[nth] === undefined) throw new Error("no revision_id in tool result");
  return all[nth]!;
};

test("a: a task publishes json and text, lists, describes and reads them", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "art.publish", args: { kind: "json", name: "measurements", data: { cpu: 7 }, source: { machine: "m1" } } },
    { tool: "art.publish", args: { kind: "text", name: "report", text: "ALPHA-REPORT-BODY" } },
    { tool: "art.list", args: {} },
    { tool: "art.describe", args: results => ({ revision_id: revisionIn(results[0]) }) },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[0]) }) },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[1]) }) },
  ];
  f.finals.ALPHA = "A-DONE";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const r = f.results("ALPHA").map(compact);
  expect(r).toHaveLength(6);
  expect(r[0]).toContain('"origin":"self"');
  expect(r[2]).toContain("measurements");
  expect(r[2]).toContain("report");
  expect(r[3]).toContain('"kind":"json"');
  expect(r[4]).toContain('"cpu":7');
  expect(r[5]).toContain("ALPHA-REPORT-BODY");
  expect(r.join("")).not.toContain(USER); // no user id, no storage path in anything the model saw
  expect(r.join("")).not.toContain("artifacts/");
}, 60_000);

test("b+e: A hands a revision to B, B can read it (origin parent), a third task cannot; the task view lists it", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "art.publish", args: { kind: "text", name: "evidence", text: "EVIDENCE-TEXT" } },
    { tool: "call", args: results => ({ target: target(f, "BETA"), message: REQ, artifacts: [revisionIn(results[0])] }) },
  ];
  f.scripts.BETA = [
    { tool: "art.list", args: {} },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[0]) }) },
  ];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-DONE";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const rev = revisionIn(f.results("ALPHA")[0]);
  const beta = f.results("BETA").map(compact);
  expect(beta[0]).toContain(rev);
  expect(beta[0]).toContain('"origin":"parent"');
  expect(beta[1]).toContain("EVIDENCE-TEXT");
  // B's input named the revision.
  expect(JSON.stringify(f.requests.get("BETA")![0]!.messages)).toContain(`revision_id=${rev}`);
  // A third, unrelated task has no grant: indistinguishable from a missing revision.
  f.scripts.GAMMA = [{ tool: "art.describe", args: { revision_id: rev } }, { tool: "art.read", args: { revision_id: rev } }];
  const g = await f.start("GAMMA");
  await f.until(g.request.requestId, v => v.status === "completed");
  for (const out of f.results("GAMMA")) expect(out).toMatch(NOT_FOUND);
  // e: the task view lists the readable set with provenance, and B's view shows it as handed in.
  const aView = await f.service.task(USER, aId);
  expect(aView.collaboration?.artifacts).toEqual([{ artifactId: expect.any(String), revisionId: rev, kind: "text", name: "evidence", mediaType: "text/plain", sizeBytes: 13, state: "available", origin: "self" }]);
  const bId = f.calls(aId)[0]!.childRequestId!;
  const bView = await f.service.task(USER, bId);
  expect(bView.collaboration?.artifacts?.map(a => [a.revisionId, a.origin])).toEqual([[rev, "parent"]]);
  const gView = await f.service.task(USER, g.request.requestId);
  expect(gView.collaboration?.artifacts).toEqual([]);
}, 60_000);

test("a call refuses a revision the caller cannot read", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "art.publish", args: { kind: "text", name: "mine", text: "x" } }];
  const one = await f.start("ALPHA");
  await f.until(one.request.requestId, v => v.status === "completed");
  const rev = revisionIn(f.results("ALPHA")[0]);
  f.scripts.GAMMA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ, artifacts: [rev] } }];
  const g = await f.start("GAMMA");
  await f.until(g.request.requestId, v => v.status === "completed");
  expect(f.results("GAMMA").join("")).toMatch(/agent_call_not_permitted|没有权限调用/);
  expect(f.calls(g.request.requestId)).toEqual([]);
  expect(f.requests.get("BETA")).toBeUndefined();
}, 60_000);

test("c: B publishes a report, A's call status lists it and A reads it (origin child)", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "call", args: { target: target(f, "BETA"), message: REQ } },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[0]) }) },
    { tool: "art.list", args: {} },
  ];
  f.scripts.BETA = [{ tool: "art.publish", args: { kind: "json", name: "findings", data: { ok: true } } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const r = f.results("ALPHA").map(compact);
  expect(r[0]).toContain('"artifacts"');
  expect(r[0]).toContain("findings");
  expect(r[1]).toContain('"ok":true');
  expect(r[1]).toContain('"origin":"child"');
  expect(r[2]).toContain('"origin":"child"');
  const aView = await f.service.task(USER, aId);
  expect(aView.collaboration?.artifacts?.map(a => [a.name, a.origin])).toEqual([["findings", "child"]]);
}, 60_000);

test("d: B supersedes its own revision: same artifact id, new revision id, both readable", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.scripts.BETA = [
    { tool: "art.publish", args: { kind: "text", name: "plan", text: "v1" } },
    { tool: "art.publish", args: results => ({ kind: "text", name: "plan", text: "v2", supersedes_revision_id: revisionIn(results[0]) }) },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[0]) }) },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[1]) }) },
  ];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const b = f.results("BETA").map(compact);
  const artifactId = (out: string) => /"artifact_id"\s*:\s*"([0-9a-f-]{36})"/.exec(out)![1];
  expect(artifactId(b[1]!)).toBe(artifactId(b[0]!));
  expect(revisionIn(b[1])).not.toBe(revisionIn(b[0]));
  expect(b[2]).toContain("v1");
  expect(b[3]).toContain("v2");
  // The caller sees both revisions as the child's results.
  const aView = await f.service.task(USER, aId);
  expect(aView.collaboration?.artifacts).toHaveLength(2);
}, 60_000);

test("f: structured data renders into the callee's input as a JSON block", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ, data: { ticket: "T-42", nested: { n: 1 } } } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  const seen = JSON.stringify(f.requests.get("BETA")![0]!.messages);
  expect(seen).toContain("结构化数据（JSON）");
  expect(seen).toContain("```json");
  expect(seen).toContain('\\"ticket\\": \\"T-42\\"');
}, 60_000);

test("g: request and result messages carry structured parts; the collaboration detail resolves evidence and serves downloads", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "art.publish", args: { kind: "text", name: "evidence", text: "EVIDENCE-TEXT" } },
    { tool: "call", args: results => ({ target: target(f, "BETA"), message: REQ, data: { ticket: "T-42" }, artifacts: [revisionIn(results[0])] }) },
  ];
  f.scripts.BETA = [{ tool: "art.publish", args: { kind: "json", name: "findings", data: { ok: true } } }];
  f.finals.BETA = "B-RESULT";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  // The report cites the handed-over revision and one nobody can read.
  const ghost = "99999999-9999-4999-8999-999999999999";
  await f.until(aId, v => v.status === "completed");
  const evidenceRev = revisionIn(f.results("ALPHA")[0]);
  const call = f.calls(aId)[0]!;
  const messages = f.side.collaboration().listMessages(USER, call.callId, 10);
  const request = messages.find(m => m.purpose === "request")!;
  expect(request.parts).toEqual([
    { kind: "text", text: REQ }, { kind: "data", data: { ticket: "T-42" } },
    { kind: "artifact_ref", revision_id: evidenceRev, artifact_id: expect.any(String), name: "evidence", artifact_kind: "text" },
  ]);
  expect(request.text).toContain("结构化数据（JSON）"); // the rendered model input is kept
  const result = messages.find(m => m.purpose === "result")!;
  expect(result.parts[0]).toEqual({ kind: "text", text: "B-RESULT" });
  expect(result.parts[1]).toMatchObject({ kind: "artifact_ref", name: "findings", artifact_kind: "json" });

  const detail = await f.service.collaboration(USER, aId);
  expect(detail.calls).toMatchObject([{ callId: call.callId, direction: "child", counterpartRequestId: call.childRequestId, state: "completed", depth: 1, childKind: "personal", externalRefs: [] }]);
  expect(detail.messages.map(m => m.purpose)).toEqual(["request", "result"]);
  expect(detail.artifacts.map(a => [a.name, a.origin]).sort()).toEqual([["evidence", "self"], ["findings", "child"]]);
  const childDetail = await f.service.collaboration(USER, call.childRequestId!);
  expect(childDetail.calls).toMatchObject([{ direction: "parent", counterpartRequestId: aId }]);
  // Evidence is scanned from readable text revisions (the report text is not stored here, so publish one that cites both ids).
  const store = f.service.artifactStore()!;
  store.publish({ userId: USER, producerRequestId: aId, kind: "text", name: "cites", mediaType: "text/plain",
    content: { text: `see revision_id=${evidenceRev} and revision_id=${ghost}` }, now: Date.now() });
  const withEvidence = await f.service.collaboration(USER, aId);
  expect(withEvidence.evidence).toEqual([{ revisionId: evidenceRev, available: true, name: "evidence" }, { revisionId: ghost, available: false }]);

  const file = await f.service.artifactDownload(USER, aId, evidenceRev);
  expect(new TextDecoder().decode(file.bytes)).toBe("EVIDENCE-TEXT");
  expect(file).toMatchObject({ name: "evidence", mediaType: "text/plain" });
  // Not readable by the task, or not the owner's task: the same NOT_FOUND.
  await expect(f.service.artifactDownload(USER, call.childRequestId!, ghost)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.artifactDownload("22222222-2222-4222-8222-222222222222", aId, evidenceRev)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.collaboration("22222222-2222-4222-8222-222222222222", aId)).rejects.toMatchObject({ code: "NOT_FOUND" });
}, 60_000);

const NOT_PERMITTED = /agent_artifact_not_permitted|你没有权限访问该产物/;

test("h: handoff passes a grandchild's evidence up; the caller reads it directly (origin child, via handoff); repeating is a no-op", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "call", args: { target: target(f, "BETA"), message: REQ } },
    { tool: "art.describe", args: results => ({ revision_id: revisionIn(results[0]) }) },
    { tool: "art.read", args: results => ({ revision_id: revisionIn(results[0]) }) },
  ];
  f.scripts.BETA = [
    { tool: "call", args: { target: target(f, "GAMMA"), message: REQ } },
    { tool: "art.handoff", args: results => ({ revision_ids: [revisionIn(results[0])] }) },
    { tool: "art.handoff", args: results => ({ revision_ids: [revisionIn(results[0]), revisionIn(results[0])] }) },
  ];
  f.scripts.GAMMA = [{ tool: "art.publish", args: { kind: "text", name: "raw-sample", text: "RAW-SAMPLE-BYTES" } }];
  f.finals.ALPHA = "A-DONE"; f.finals.BETA = "B-DONE"; f.finals.GAMMA = "G-DONE";
  const created = await f.start("ALPHA");
  const aId = created.request.requestId;
  await f.until(aId, v => v.status === "completed");
  const a = f.results("ALPHA").map(compact);
  const b = f.results("BETA").map(compact);
  const raw = revisionIn(a[0]);
  // The grandchild's revision shows up in the caller's call status, marked as handed up.
  expect(a[0]).toContain('"via":"handoff"');
  expect(a[0]).toContain("raw-sample");
  expect(a[1]).toContain('"origin":"child"');
  expect(a[2]).toContain("RAW-SAMPLE-BYTES");
  // BETA's result is the view as ALPHA sees it, and a second handoff of the same revision succeeds without effect.
  expect(b[1]).toContain('"handed"');
  expect(b[1]).toContain('"origin":"child"');
  expect(b[2]).toContain(raw);
  const aView = await f.service.task(USER, aId);
  expect(aView.collaboration?.artifacts?.map(x => [x.revisionId, x.origin])).toEqual([[raw, "child"]]);
}, 60_000);

test("i: a root task cannot hand off; an unreadable revision is refused as not found", async () => {
  const f = await fixture();
  f.scripts.ALPHA = [
    { tool: "art.publish", args: { kind: "text", name: "mine", text: "x" } },
    { tool: "art.handoff", args: results => ({ revision_ids: [revisionIn(results[0])] }) },
  ];
  const one = await f.start("ALPHA");
  await f.until(one.request.requestId, v => v.status === "completed");
  expect(f.results("ALPHA")[1]).toMatch(NOT_PERMITTED);
  const rev = revisionIn(f.results("ALPHA")[0]);
  // A callee holding one readable and one unreadable revision: nothing is handed.
  f.scripts.GAMMA = [{ tool: "call", args: { target: target(f, "BETA"), message: REQ } }];
  f.scripts.BETA = [
    { tool: "art.publish", args: { kind: "text", name: "beta-own", text: "y" } },
    { tool: "art.handoff", args: results => ({ revision_ids: [revisionIn(results[0]), rev] }) },
    { tool: "art.handoff", args: { revision_ids: ["not-a-uuid"] } },
  ];
  const g = await f.start("GAMMA");
  await f.until(g.request.requestId, v => v.status === "completed");
  const b = f.results("BETA");
  expect(b[1]).toMatch(NOT_FOUND);
  expect(b[2]).toMatch(/invalid_arguments|agent_artifact_invalid_input/);
  // All-or-nothing: the caller received nothing, not even BETA's own revision.
  const aView = await f.service.task(USER, g.request.requestId);
  expect(aView.collaboration?.artifacts?.map(x => x.name)).toEqual(["beta-own"]); // via the normal call_result grant at the end
  const status = f.results("GAMMA")[0]!;
  expect(status).not.toContain('"via"');
}, 60_000);

test("j: the callee's first turn reads a handed revision (grants exist before the child is admitted)", async () => {
  const f = await fixture();
  // The child model answers as slowly as it likes; what matters is that its FIRST tool call already sees the grant.
  f.hold.BETA = 150;
  f.scripts.ALPHA = [
    { tool: "art.publish", args: { kind: "text", name: "evidence", text: "FIRST-TURN-EVIDENCE" } },
    { tool: "call", args: results => ({ target: target(f, "BETA"), message: REQ, artifacts: [revisionIn(results[0])] }) },
  ];
  f.scripts.BETA = [{ tool: "art.read", args: () => ({ revision_id: revisionIn(JSON.stringify(f.requests.get("BETA")![0]!.messages).replace(/\\"/g, '"').replace(/revision_id=([0-9a-f-]{36})/, '"revision_id":"$1"')) }) }];
  const created = await f.start("ALPHA");
  await f.until(created.request.requestId, v => v.status === "completed");
  expect(f.results("BETA")[0]).toContain("FIRST-TURN-EVIDENCE");
  expect(f.results("BETA")[0]).not.toMatch(NOT_FOUND);
}, 60_000);
