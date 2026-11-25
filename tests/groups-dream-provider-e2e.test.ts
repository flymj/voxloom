// Group chat G4 / F2: the group Dream on a NORMALLY configured engine. `voxloom up` starts with no model; the owner adds a provider only through the normal
// path (add_model_provider with its secret field, as the app does) and nobody writes `runtime/runtime-models.json` by hand. The console's in-process Runtime
// (which answers the Dream's judge) must then know the model, and a judge that cannot be reached must be said in the report (`skipped: judge_unavailable`),
// never turned into silent holds. Run alone (it spawns an executor).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, run, supportsChangeFields, type AgentRef, type DreamReport } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { modelReady, runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(300_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const until = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 120_000): Promise<void> => { const end = Date.now() + ms; while (!(await predicate()) && Date.now() < end) await Bun.sleep(50); if (!(await predicate())) throw new Error(`timed out: ${what}`); };

const PIN = "发布窗口固定在周三下午";
const NOTE = "团队约定：构建用 bun，不用 npm";
/** What the memory keeps: NFKC-normalised. */
const STORED = NOTE.normalize("NFKC");
interface ModelLog { requests: string[]; notes: number; judgeDown: boolean; judgeCalls: number }

function scriptedModel(log: ModelLog) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      log.requests.push(joined);
      const names = (body.tools ?? []).map(tool => String(tool.function?.name ?? ""));
      const toolResults = body.messages.filter(message => message.role === "tool").length;
      const noteTool = names.find(name => /agent.?self.*memory.?note/u.test(name));
      const groupTurn = /a member of the group chat/u.test(joined);
      const seq = /Answer message #(\d+) as one message/u.exec(joined)?.[1];
      let message: Record<string, unknown>; let finish = "stop";
      const delivered = checkedDeliveryAnswer(body.messages as never, body.tools ?? []);
      if (delivered !== null) {
        // The final-delivery pass restates the checked answer (a Dream's verdict JSON included).
        message = { role: "assistant", content: delivered };
      } else if (groupTurn && noteTool !== undefined && toolResults === 0 && seq !== undefined) {
        const pin = new RegExp(`^#${seq} [^:\\n]+: PIN-PLEASE`, "mu").test(joined.replace(/\\n/g, "\n"));
        if (!pin) log.notes += 1;
        message = { role: "assistant", tool_calls: [{ id: `call-${seq}`, type: "function", function: { name: noteTool, arguments: JSON.stringify(pin
          ? { text: PIN, idempotency_key: `e2e-pin-${seq}`, seqs: [Number(seq)], pin: true }
          : { text: NOTE, idempotency_key: `e2e-note-${seq}`, seqs: [Number(seq)] }) } }] };
        finish = "tool_calls";
      } else if (joined.includes("群聊记忆") && log.judgeDown) {
        log.judgeCalls += 1;
        return new Response("upstream down", { status: 500 });
      } else if (joined.includes("群聊记忆")) {
        log.judgeCalls += 1;

        // The Dream judging the notes of a group (ids c1, c2 ...): the structured verdict.
        const ids = [...joined.matchAll(/(?:\\n|^|")(c\d+): /gu)].map(match => match[1]!);
        message = { role: "assistant", content: JSON.stringify({ verdicts: [...new Set(ids)].map(id => ({ id, kind: "project_fact", general: true, about_other_person_private: false })) }) };
      } else if (joined.includes("每日自省")) {
        message = { role: "assistant", content: JSON.stringify({ summary: "没有需要提炼的内容。", entries: [] }) };
      } else {
        const text = groupTurn ? "已记下。" : "Scripted answer: pong";
        message = { role: "assistant", content: text };
      }
      const chunk = (delta: Record<string, unknown>, reason: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message, finish_reason: finish }] });
      return new Response([chunk(message, null), chunk({}, finish)].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

const CANARY = "sk-live-CANARY-dream-provider-7f3a9c1e5b2d4a60";
async function boot(modelUrl: string) {
  const root = mkdtempSync(join(tmpdir(), "vlg4dream-"));
  cleanups.push(() => removeAccountTestRoot(root));
  seedDefaultProviderSkills(root);
  const paths = resolvePaths(root);
  let stop!: () => void;
  const shutdown = new Promise<void>(resolve => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: text => err.push(text), env: { ...process.env }, onReady: value => ready.resolve(value) });
  finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  expect(report.model).toBe("missing");
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  expect(supportsChangeFields(await client.meta())).toBe(true);
  let stopped = false;
  cleanups.push(async () => { if (stopped) return; stopped = true; stop(); expect((await finished).code).toBe(UP_EXIT.ok); });
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; payload: any }> => {
    const response = await fetch(`${report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${printed.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    return { isError: result.isError === true, payload: JSON.parse(result.content[0]!.text) };
  };
  // The owner adds the provider the normal way: a Change whose key is a secret field.
  const { change } = await client.createChange!({ tool: "add_model_provider", args: { providerId: "scripted", label: "Scripted", baseUrl: modelUrl, models: ["model"] } });
  const applied = await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest, fields: { apiKey: CANARY } });
  expect(applied.state).toBe("applied");
  const started = Date.now();
  while (!modelReady(paths, report.owner.accountId) && Date.now() - started < 90_000) await Bun.sleep(250);
  expect(modelReady(paths, report.owner.accountId)).toBe(true);
  return { root, report, client, owner: report.owner.accountId, token: printed.token, tool, paths };
}

test("a provider added the normal way reaches the Dream's judge; a judge that cannot be reached is said in the report, not held silently", async () => {
  const log: ModelLog = { requests: [], notes: 0, judgeDown: true, judgeCalls: 0 };
  const e = await boot(scriptedModel(log));
  // Nobody wrote the console Runtime's catalog: the projection of the provisions did, and it names the owner's provider.
  const runtimeModels = JSON.parse(readFileSync(join(e.paths.runtimeDataDir, "runtime-models.json"), "utf8")) as { providers: Record<string, { base_url?: string }>; catalog: Record<string, { provider: string }> };
  expect(Object.values(runtimeModels.catalog).map(row => row.provider)).toContain("scripted");
  const created = await e.tool("create_agent", { idempotencyKey: randomUUID(), name: "Builder" });
  expect(created.isError).toBe(false);
  const agent: AgentRef = { ownerAccountId: e.owner, agentId: created.payload.agentId as string };
  const groupId = (await e.client.createGroup!({ name: "Release crew", agents: [agent] })).groupId;
  const endedTurns = async (): Promise<number> => {
    const abort = new AbortController(); let ended = 0;
    const head = (await e.client.getGroup!(groupId)).headSeq;
    for await (const frame of e.client.groupEvents!(groupId, { signal: abort.signal })) {
      const logged = frame as { eventId?: string; seq?: number; type: string };
      if (typeof logged.eventId === "string") { if (logged.type === "turn.ended") ended += 1; if ((logged.seq ?? 0) >= head) break; }
    }
    abort.abort();
    return ended;
  };
  for (const [index, text] of ["我们的构建工具有什么约定？", "再确认一下构建约定"].entries()) {
    await e.client.postGroupMessage!(groupId, { eventId: `evt-f2-note-000${index}`, text });
    await until(async () => await endedTurns() >= index + 1, `turn ${index + 1} ended`);
  }
  expect(log.notes).toBe(2);
  const events: string[] = [];
  const stopEvents = new AbortController();
  void (async () => { try { for await (const message of e.client.accountEvents!({ signal: stopEvents.signal })) events.push(message.type); } catch { /* closed */ } })();

  // 1. The judge is down: the report says so and holds nothing as if it had been judged; no dream.report claims candidates.
  expect((await e.tool("dream_now", { agentId: agent.agentId })).payload.state).toBe("started");
  let report!: DreamReport;
  await until(async () => { report = await e.client.dreamReport!(agent); return (report.groups?.skipped ?? []).some(item => item.reason === "judge_unavailable"); }, "the report says the judge was unavailable");
  const skipped = report.groups!.skipped.find(item => item.reason === "judge_unavailable")!;
  expect(skipped).toMatchObject({ groupId, groupName: "Release crew" });
  expect(skipped.detail).toBeTruthy();
  expect(report.groups!.sections.flatMap(section => section.candidates)).toEqual([]);
  expect(report.groups!.sections.every(section => section.held.count === 0)).toBe(true);
  expect(events).not.toContain("dream.report");
  expect(log.judgeCalls).toBeGreaterThan(0);
  expect(JSON.stringify(report)).not.toContain(CANARY);

  // 2. The judge answers again: the same notes (still in the notebook) become a candidate on the next pass.
  log.judgeDown = false;
  expect((await e.tool("dream_now", { agentId: agent.agentId })).payload.state).toBe("started");
  await until(async () => { report = await e.client.dreamReport!(agent); return report.groups?.sections.some(section => section.candidates.length > 0) === true; }, "the next pass proposes the candidate");
  expect(report.groups!.sections[0]!.candidates).toHaveLength(1);
  expect(report.groups!.sections[0]!.candidates[0]).toMatchObject({ text: STORED, state: "proposed" });
  await until(async () => events.includes("dream.report"), "the event follows the candidate");
  stopEvents.abort();
});
