// `voxloom ask` and `voxloom endpoint`: logic with injected streams and a fake AgentBackend, plus end-to-end cases
// against the real Agent API fixture.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentApiError, createAgentClient,
  type AgentBackend, type AgentInfo, type LoggedRunEvent, type RunEvent, type RunView,
} from "../sdk/agent-client/src/index.ts";
import { ASK_EXIT, AskError, parseAskArgs, runAsk, selectAgent, type AskIo } from "../src/cli/ask.ts";
import type { McpApprovalInfo } from "../sdk/agent-client/src/index.ts";
import { resolveAskBackend } from "../src/cli/ask-command.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { writeEndpointFile } from "../src/admin/endpoint-file.ts";
import { writeMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(60_000);
const dirs: string[] = [];
afterEach(async () => { await runFixtureCleanups(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const row = (name: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({
  ref: `own/${name}-id`, ownerAccountId: "own", agentId: `${name}-id`, revision: 1, name, access: "private", serviceProfile: "general", kind: "local", enabled: true,
  callable: { submitTask: true, getTask: true, update: true }, ...extra,
});
const view = (extra: Partial<RunView> = {}): RunView => ({
  taskId: "run-1", status: "running", revision: 2, title: "t", input: "x", agent: { ref: "own/a-id", ownerAccountId: "own", agentId: "a-id", revision: 1 }, createdAt: 1, revokedAt: null,
  question: null, result: null, attention: null, attentionSource: null, team: null, collaboration: null, approvals: [], selfApprovals: [], mcpApprovals: [], cancellationRequested: false, conversation: null, ...extra,
});
const terminal = (code = "completed", extra: Record<string, unknown> = {}): RunEvent => ({ kind: "terminal", code, ...extra }) as RunEvent;

interface Options {
  events: RunEvent[] | ((signal: AbortSignal | undefined) => AsyncIterable<LoggedRunEvent>);
  agents?: AgentInfo[];
  state?: Partial<RunView>;
  stdin?: string | null; // null = a TTY
  stdoutTTY?: boolean; stderrTTY?: boolean;
  lines?: Array<string | null>;
  approveError?: AgentApiError;
  startError?: AgentApiError;
  interrupt?: AbortSignal;
}

function harness(options: Options) {
  const out: string[] = [], err: string[] = [];
  const calls = { started: [] as any[], replies: [] as any[], approvals: [] as any[], cancelled: 0 };
  let current = view(options.state);
  const lines = [...(options.lines ?? [])];
  const backend: AgentBackend = {
    meta: async () => ({ product: "voxloom", version: "t", api: { agent: { major: 1, revision: 1 } }, capabilities: {} }),
    agents: async () => options.agents ?? [row("helper")],
    startRun: async (input) => { calls.started.push(input); return current; },
    getRun: async () => current,
    events: (_id, opts) => {
      const scripted = options.events;
      if (typeof scripted === "function") return scripted(opts?.signal);
      return (async function* () { for (const [index, event] of scripted.entries()) yield { readSeq: index + 1, at: index, event }; })();
    },
    reply: async (_id, input) => { calls.replies.push(input); current = { ...current, status: "running", revision: current.revision + 1 }; return current; },
    approve: async (_id, approvalId, input) => {
      if (options.approveError !== undefined) throw options.approveError;
      calls.approvals.push({ approvalId, ...input });
      current = { ...current, status: "running", revision: current.revision + 1, approvals: [] };
      return current;
    },
    cancel: async () => { calls.cancelled += 1; return current; },
    conversations: async () => [],
    conversationRuns: async (id) => ({ conversation: { id, agent: { ownerAccountId: "own", agentId: "helper-id" } }, runs: [] }),
    ...(options.startError === undefined ? {} : { startRun: async () => { throw options.startError; } }),
  };
  const io: AskIo = {
    env: {}, stdout: text => out.push(text), stderr: text => err.push(text),
    stdoutIsTTY: options.stdoutTTY ?? false, stderrIsTTY: options.stderrTTY ?? false, stdinIsTTY: options.stdin === null,
    readStdin: async () => options.stdin ?? "", readLine: async () => lines.shift() ?? null, readFile: path => { if (path === "ctx.txt") return "file text"; if (path === "empty.txt") return ""; throw new Error("ENOENT"); },
    ...(options.interrupt === undefined ? {} : { interrupt: options.interrupt }),
    connect: async () => backend,
  };
  return { io, backend, calls, out: () => out.join(""), err: () => err.join("") };
}
const delta = (delta: string, outputId = "o1"): RunEvent => ({ kind: "body.delta", outputId, delta });
const commit = (text: string, outputId = "o1", purpose?: "progress"): RunEvent => ({ kind: "body.commit", outputId, text, ...(purpose === undefined ? {} : { purpose }) });

// ---- agent selection ----------------------------------------------------------------------------------------------

test("agent selection: id, exact name, owner/name, the only callable Agent, and the failures", () => {
  const rows = [row("alpha"), row("beta", { ownerAccountId: "other", ownerLabel: "bob", ref: "other/beta-id" }), row("gamma", { callable: { submitTask: false, getTask: true, update: false, reason: "not_granted" } })];
  expect(selectAgent(rows, "alpha-id").name).toBe("alpha");
  expect(selectAgent(rows, "own/alpha-id").name).toBe("alpha");
  expect(selectAgent(rows, "beta").agentId).toBe("beta-id");
  expect(selectAgent(rows, "bob/beta").agentId).toBe("beta-id");
  expect(selectAgent(rows, "other/beta").agentId).toBe("beta-id");
  expect(() => selectAgent(rows, "gamma")).toThrow(AskError); // not callable
  expect(() => selectAgent(rows, "nobody")).toThrow(/No callable Agent matches/);
  expect(selectAgent([row("solo"), rows[2]!], undefined).name).toBe("solo");
  expect(() => selectAgent(rows, undefined)).toThrow(/alpha[\s\S]*beta/);
  expect(() => selectAgent([], undefined)).toThrow(/No Agent/);
  const twins = [row("same", { agentId: "a1", ref: "own/a1" }), row("same", { agentId: "a2", ref: "own/a2" })];
  expect(() => selectAgent(twins, "same")).toThrow(/several Agents[\s\S]*own\/a1[\s\S]*own\/a2/);
  try { selectAgent(rows, undefined); } catch (error) { expect((error as AskError).code).toBe(ASK_EXIT.usage); }
});

test("argument parsing: repeatable options, words, -- and usage errors", () => {
  expect(parseAskArgs(["--agent", "a", "--context-file", "x", "--context-file=y", "--note", "n", "--json", "--no-input", "do", "it"])).toMatchObject({
    agent: "a", contextFiles: ["x", "y"], notes: ["n"], json: true, noInput: true, words: ["do", "it"] });
  expect(parseAskArgs(["--", "--json", "x"]).words).toEqual(["--json", "x"]);
  for (const bad of [["--wat"], ["--agent"], ["--agent", "a", "--agent", "b"], ["--json=1"]]) expect(() => parseAskArgs(bad)).toThrow(AskError);
});

// ---- prompt, stdin and context --------------------------------------------------------------------------------------

test("piped stdin is the prompt when no words are given, else a stdin context item; files and notes become context", async () => {
  const a = harness({ events: [terminal()], stdin: "summarise this\n" });
  expect(await runAsk([], a.io)).toBe(0);
  expect(a.calls.started[0]).toMatchObject({ input: "summarise this", agent: { ownerAccountId: "own", agentId: "helper-id" } });
  expect(a.calls.started[0].context).toBeUndefined();

  const b = harness({ events: [terminal()], stdin: "selected text\n" });
  expect(await runAsk(["--context-file", "ctx.txt", "--note", "cwd=/w", "explain", "this"], b.io)).toBe(0);
  expect(b.calls.started[0].input).toBe("explain this");
  expect(b.calls.started[0].context).toEqual([
    { kind: "file", label: "ctx.txt", text: "file text" }, { kind: "note", label: "note", text: "cwd=/w" }, { kind: "selection", label: "stdin", text: "selected text\n" }]);

  const tty = harness({ events: [terminal()], stdin: null });
  expect(await runAsk(["hello"], tty.io)).toBe(0); // a TTY stdin is never read
});

test("--conversation is validated and passed to the run; a busy conversation exits 1 with a clear message", async () => {
  expect(parseAskArgs(["--conversation", "chat-1", "hi"]).conversation).toBe("chat-1");
  for (const bad of [["--conversation", "bad id"], ["--conversation", "a".repeat(65)], ["--conversation", "a", "--conversation", "b"], ["--conversation"]]) expect(() => parseAskArgs(bad)).toThrow(AskError);
  const ok = harness({ events: [terminal()] });
  expect(await runAsk(["--conversation", "chat-1", "hi"], ok.io)).toBe(0);
  expect(ok.calls.started[0]).toMatchObject({ input: "hi", conversation: "chat-1" });
  const plain = harness({ events: [terminal()] });
  await runAsk(["hi"], plain.io);
  expect(plain.calls.started[0].conversation).toBeUndefined();
  const busy = harness({ events: [terminal()], startError: new AgentApiError("conversation_busy", "busy", 409) });
  expect(await runAsk(["--conversation", "chat-1", "again"], busy.io)).toBe(ASK_EXIT.failed);
  expect(busy.err()).toContain("still has a run in progress");
  expect(busy.err()).toContain("conversation_busy");
  expect(busy.out()).toBe("");
});

test("usage errors exit 2 before anything is run", async () => {
  for (const [argv, stdin, text] of [[[], null, /Nothing to ask/], [["--context-file", "missing", "x"], null, /Cannot read/], [["--context-file", "empty.txt", "x"], null, /empty/], [["--bogus"], null, /unknown option/], [[], "   \n", /Nothing to ask/]] as const) {
    const h = harness({ events: [terminal()], stdin });
    expect(await runAsk(argv, h.io)).toBe(2);
    expect(h.err()).toMatch(text);
    expect(h.calls.started).toEqual([]);
  }
  const many = harness({ events: [terminal()], agents: [row("a"), row("b")] });
  expect(await runAsk(["hi"], many.io)).toBe(2);
  expect(many.err()).toContain("--agent");
  expect(parseAskArgs(["--help"]).help).toBe(true);
});

// ---- output -------------------------------------------------------------------------------------------------------

test("non-TTY stdout carries only committed non-progress bodies, never retracted text", async () => {
  const h = harness({ events: [{ kind: "status", code: "running" }, delta("retr"), { kind: "body.reset", outputId: "o1", reasonCode: "x" }, commit("narration", "p", "progress"),
    delta("wrong", "o2"), commit("final answer", "o2"), terminal("completed", { resultOutputId: "o2" })], stderrTTY: false });
  expect(await runAsk(["q"], h.io)).toBe(0);
  expect(h.out()).toBe("final answer\n");
  expect(h.err()).toBe("");
});

test("TTY stdout streams deltas, restarts after a reset and completes from the committed text; status goes to a TTY stderr", async () => {
  const h = harness({ stdoutTTY: true, stderrTTY: true, events: [{ kind: "status", code: "running" }, delta("Hel"), delta("lo"), { kind: "body.reset", outputId: "o1", reasonCode: "x" }, delta("Hi"), commit("Hi there"), terminal()] });
  expect(await runAsk(["q"], h.io)).toBe(0);
  expect(h.out()).toBe("Hello\nHi there\n");
  expect(h.err()).toContain("running");
  const quiet = harness({ stdoutTTY: true, stderrTTY: false, events: [{ kind: "status", code: "running" }, commit("ok"), terminal()] });
  await runAsk(["q"], quiet.io);
  expect(quiet.err()).toBe("");
  expect(quiet.out()).toBe("ok\n");
});

test("a completed run with no committed body prints the run result text", async () => {
  const h = harness({ events: [terminal()], state: { result: { text: "from result", completedAt: 1 } } });
  expect(await runAsk(["q"], h.io)).toBe(0);
  expect(h.out()).toBe("from result\n");
});

test("--json writes one object per logged event and a final result line, and nothing else on stdout", async () => {
  const h = harness({ stdoutTTY: true, events: [{ kind: "status", code: "running" }, delta("a"), commit("a"), terminal()], state: { status: "completed" } });
  expect(await runAsk(["--json", "q"], h.io)).toBe(0);
  const lines = h.out().trimEnd().split("\n").map(line => JSON.parse(line));
  expect(lines).toHaveLength(5);
  expect(lines.slice(0, 4).map(line => Object.keys(line).sort())).toEqual(Array(4).fill(["at", "event", "readSeq"]));
  expect(lines.slice(0, 4).map(line => line.event.kind)).toEqual(["status", "body.delta", "body.commit", "terminal"]);
  expect(lines[4]).toMatchObject({ kind: "result", run: { taskId: "run-1", status: "completed" } });
});

test("exit codes follow the terminal event: failed 1, cancelled 130", async () => {
  const failed = harness({ events: [terminal("failed", { reasonCode: "model_error", modelFailureLine: "boom" })] });
  expect(await runAsk(["q"], failed.io)).toBe(1);
  expect(failed.err()).toContain("failed (model_error): boom");
  expect(await runAsk(["q"], harness({ events: [terminal("cancelled")] }).io)).toBe(130);
  expect(await runAsk(["q"], harness({ events: [terminal("stream_lost")] }).io)).toBe(1);
});

test("connection and authorization failures exit 5; other API errors exit 1", async () => {
  const h = harness({ events: [] });
  h.io.connect = async () => { throw new AskError(ASK_EXIT.notConnected, "Not logged in"); };
  expect(await runAsk(["q"], h.io)).toBe(5);
  const unauthorized = harness({ events: [] });
  unauthorized.backend.agents = async () => { throw new AgentApiError("unauthorized", "no", 401); };
  expect(await runAsk(["q"], unauthorized.io)).toBe(5);
  const down = harness({ events: [] });
  down.backend.startRun = async () => { throw new AgentApiError("unavailable", "down", 0); };
  expect(await runAsk(["q"], down.io)).toBe(5);
  const refused = harness({ events: [] });
  refused.backend.startRun = async () => { throw new AgentApiError("not_granted", "nope", 403); };
  expect(await runAsk(["q"], refused.io)).toBe(1);
  expect(refused.err()).toContain("not_granted");
});

// ---- questions and approvals ------------------------------------------------------------------------------------

const asking = (extra: Partial<Options> = {}): Options => ({ events: [{ kind: "status", code: "waiting_input" }, { kind: "question", text: "Which one?", interaction: { token: "t", choices: ["red", "blue"] } },
  { kind: "body.commit", outputId: "o", text: "done" } as RunEvent, terminal()], state: { status: "waiting_for_input", revision: 3, question: "Which one?" }, ...extra });

test("a question without a TTY (or with --no-input) exits 3 with the run id and the question on stderr", async () => {
  const piped = harness(asking({ stdin: "go" }));
  expect(await runAsk(["q"], piped.io)).toBe(3);
  expect(piped.err()).toContain("run-1");
  expect(piped.err()).toContain("Which one?");
  expect(piped.calls.replies).toEqual([]);
  const noInput = harness(asking({ stdin: null, lines: ["red"] }));
  expect(await runAsk(["--no-input", "q"], noInput.io)).toBe(3);
  expect(noInput.calls.replies).toEqual([]);
  const eof = harness(asking({ stdin: null, lines: [] }));
  expect(await runAsk(["q"], eof.io)).toBe(3);
});

test("an interactive question is answered with the run's current revision and streaming continues", async () => {
  const h = harness(asking({ stdin: null, lines: ["", "2"] }));
  expect(await runAsk(["q"], h.io)).toBe(0);
  expect(h.calls.replies).toEqual([{ expectedRevision: 3, message: "blue" }]);
  expect(h.err()).toMatch(/1\. red[\s\S]*2\. blue/);
  expect(h.out()).toBe("done\n");
  const free = harness(asking({ stdin: null, lines: ["something else"] }));
  await runAsk(["q"], free.io);
  expect(free.calls.replies[0].message).toBe("something else");
});

test("a question that was already answered is not asked again", async () => {
  const h = harness({ ...asking({ stdin: null }), state: { status: "running" } });
  expect(await runAsk(["q"], h.io)).toBe(0);
  expect(h.calls.replies).toEqual([]);
});

const approving = (extra: Partial<Options> = {}): Options => ({
  events: [{ kind: "status", code: "waiting_approval" }, commit("after"), terminal()],
  state: { status: "waiting_for_approval", revision: 5, approvals: [{ approvalId: "ap-1", state: "pending", targetSummary: "Send mail", effectSummary: "to bob" }] }, ...extra });

test("approvals: interactive y approves, anything else rejects; non-interactive exits 4 with the run id", async () => {
  const yes = harness(approving({ stdin: null, lines: ["y"] }));
  expect(await runAsk(["q"], yes.io)).toBe(0);
  expect(yes.calls.approvals).toEqual([{ approvalId: "ap-1", expectedRevision: 5, decision: "approve" }]);
  expect(yes.err()).toContain("Send mail");
  const no = harness(approving({ stdin: null, lines: ["maybe"] }));
  await runAsk(["q"], no.io);
  expect(no.calls.approvals[0].decision).toBe("reject");
  const piped = harness(approving({ stdin: "x" }));
  expect(await runAsk(["q"], piped.io)).toBe(4);
  expect(piped.err()).toContain("run-1");
  expect(piped.err()).toContain("ap-1");
  expect(piped.calls.approvals).toEqual([]);
  const none = harness(approving({ stdin: null, lines: ["y"] }));
  expect(await runAsk(["--no-input", "q"], none.io)).toBe(4);
});

test("host-only approvals and confirmation_required exit 4", async () => {
  const hostOnly = harness({ ...approving({ stdin: null, lines: ["y"] }), state: { status: "waiting_for_approval", approvals: [], mcpApprovals: [{ approvalId: "m1" } as McpApprovalInfo] } });
  expect(await runAsk(["q"], hostOnly.io)).toBe(4);
  expect(hostOnly.err()).toContain("Console");
  const refused = harness(approving({ stdin: null, lines: ["y"], approveError: new AgentApiError("confirmation_required", "host only", 409) }));
  expect(await runAsk(["q"], refused.io)).toBe(4);
  expect(refused.err()).toContain("Console");
});

test("an interrupt cancels the run and exits 130", async () => {
  const controller = new AbortController();
  const h = harness({ interrupt: controller.signal, events: signal => (async function* (): AsyncGenerator<LoggedRunEvent> {
    yield { readSeq: 1, at: 1, event: { kind: "status", code: "running" } };
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    const error = new Error("aborted"); error.name = "AbortError"; void signal;
    throw error;
  })() });
  expect(await runAsk(["q"], h.io)).toBe(130);
  expect(h.calls.cancelled).toBe(1);
});

// ---- end to end against the real server --------------------------------------------------------------------------

// The fixture's in-process Runtime completes only one run per fixture (a second one fails with unexpected_error), so
// each end-to-end case builds its own.
async function realIo(out: string[], err: string[]) {
  const f = await setup();
  const io: AskIo = {
    env: {}, stdout: text => out.push(text), stderr: text => err.push(text), stdoutIsTTY: false, stderrIsTTY: false, stdinIsTTY: true,
    readStdin: async () => "", readLine: async () => null, readFile: () => "", connect: async () => createAgentClient({ origin: f.parent.origin, token: f.token }),
  };
  return { f, io };
}

test("end to end: ask streams the committed answer from the real server and discovers it through endpoint.json", async () => {
  const out: string[] = [], err: string[] = [];
  const { f, io } = await realIo(out, err);
  expect(await runAsk(["--agent", "接口助手", "STREAM", "now"], io)).toBe(0);
  expect(err.join("")).toBe("");
  expect(out.join("")).toBe("Hello world.\n");
  // The server wrote endpoint.json under its data dir; the CLI resolves it and the env token.
  const backend = resolveAskBackend(f.paths, { VOXLOOM_TOKEN: f.token }, undefined);
  expect((await backend.agents()).some(item => item.agentId === f.agent.agentId)).toBe(true);
  expect(() => resolveAskBackend(f.paths, {}, undefined)).toThrow(/Not logged in/);
  const endpoint = runEndpoint(["--json"], { paths: f.paths, json: true });
  expect(endpoint.code).toBe(0);
  expect(JSON.parse(endpoint.stdout)).toEqual({ origin: f.parent.origin, audience: f.parent.origin, api: { agent: { major: 1, revision: 4 } }, account: null });
  expect(runEndpoint(["--with-token"], { paths: f.paths, json: false }).code).toBe(5);
});

test("end to end: --json prints the logged events and ends with the run", async () => {
  const out: string[] = [], err: string[] = [];
  const { f, io } = await realIo(out, err);
  expect(await runAsk(["--json", "--agent", f.agent.agentId, "MARK-OK"], io)).toBe(0);
  const lines = out.join("").trimEnd().split("\n").map(line => JSON.parse(line));
  expect(lines[lines.length - 1]).toMatchObject({ kind: "result", run: { status: "completed" } });
  expect(lines.some(line => line.event?.kind === "terminal")).toBe(true);
});

// ---- voxloom endpoint ---------------------------------------------------------------------------------------------

test("endpoint finds the saved login by the canonical (public) origin and prints the key only with --with-token", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-endpoint-cli-")));
  dirs.push(root);
  const paths = resolvePaths(root);
  expect(runEndpoint([], { paths, json: false })).toMatchObject({ code: 5 });
  writeEndpointFile(root, { origin: "http://127.0.0.1:47821", audience: "https://vox.example", pid: process.pid });
  const token = `vlu_${"k".repeat(43)}`;
  expect(JSON.parse(runEndpoint(["--json"], { paths, json: true }).stdout).account).toBeNull();
  expect(runEndpoint(["--with-token", "--json"], { paths, json: true })).toMatchObject({ code: 5 });
  writeMcpSession(paths, "https://vox.example", { token, accountId: "acct-1", expiresAt: Date.now() + 60_000 });
  const plain = runEndpoint(["--json"], { paths, json: true });
  expect(plain.stdout).not.toContain(token);
  expect(JSON.parse(plain.stdout)).toEqual({ origin: "http://127.0.0.1:47821", audience: "https://vox.example", api: { agent: { major: 1, revision: 4 } }, account: { accountId: "acct-1", username: null } });
  const full = JSON.parse(runEndpoint(["--with-token", "--json"], { paths, json: true }).stdout);
  expect(full).toMatchObject({ token, tokenExpiresAt: expect.any(Number), account: { accountId: "acct-1" } });
  expect(runEndpoint([], { paths, json: false }).stdout).not.toContain(token);
  expect(runEndpoint(["--with-token"], { paths, json: false }).stdout).toContain(`token: ${token}`);
  // The ask backend uses the same profile and connects to the loopback address, not to the public origin.
  const seen: string[] = [];
  const backend = resolveAskBackend(paths, {}, undefined, (async (url: string, init: RequestInit) => { seen.push(`${url} ${(init.headers as Record<string, string>).authorization}`); return Response.json({ agents: [] }); }) as never);
  return backend.agents().then(() => expect(seen).toEqual([`http://127.0.0.1:47821/api/agent/v1/agents Bearer ${token}`]));
});
