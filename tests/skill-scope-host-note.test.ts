// VoxLoom pins `skill_scope` on every run, so agent-core's built-in tool-result host note applies without any option here: a shell
// write into a Skill folder this run does not load (~/.claude/skills) reaches the model with the note. Real in-process Runtime, scripted model.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { ExecutorSessionStore } from "../src/executor/session-store.ts";
import { resolvePaths } from "../src/config/paths.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function scripted(calls: Array<{ name: string; args: Record<string, unknown> }>, requests: llmGateway.ModelRequest[]): llmGateway.ModelGateway {
  return { async *astream(request) {
    requests.push(request);
    const call = request.purpose === "completion_confirmation" ? undefined : calls[request.messages.filter(m => m.role === "tool").length];
    if (call === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
    const id = `call-${requests.length}`, text = JSON.stringify(call.args);
    yield { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name: call.name } };
    yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: text } };
    yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name: call.name, arguments: text } };
    yield { kind: "model.stop", payload: { reason: "tool_calls" } };
  } };
}

test("a shell write into ~/.claude/skills comes back with the host note; an ordinary write does not", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-skill-note-")));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "data"));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  // The detector's home is os.homedir() (cached by the runtime, so a temp HOME cannot redirect it). The command is a `cp` from a
  // source that does not exist: it names a path in the unloaded root, so the note fires, and it fails without writing anything.
  const target = join(homedir(), ".claude", "skills", "voxloom-note-probe", "SKILL.md");
  const missing = join(root, "no-such-source");
  expect(existsSync(missing)).toBe(false);
  const requests: llmGateway.ModelRequest[] = [];
  const host = await RuntimeHost.start({ paths, sessionStore: new ExecutorSessionStore(join(paths.runtimeDataDir, "sessions.json")),
    modelGateway: scripted([
      { name: "bash", args: { command: `cp ${missing} ${target}`, purpose: "Place a skill by hand" } },
      { name: "bash", args: { command: `cp ${missing} ${join(work, "plain.md")}`, purpose: "An ordinary directory" } },
    ], requests) });
  cleanups.push(() => host.close());
  const input = { correlationId: "skill-note", sessionScopeId: "skill-note-session", workspaceId: "skill-note-work", instructionRevision: 1,
    requestedCapabilities: ["read", "write"], modelId: "fixture:model", instructions: ["Do as asked."], message: "Place the skill.",
    limits: { max_wall_seconds: 30, max_effects: 16 }, repositoryRoot: work } as GenericRunInput;
  const result = await host.run(input);
  expect({ status: result.status, error: result.errorText }).toEqual({ status: "completed", error: "" });
  const last = requests.findLast(request => request.purpose !== "completion_confirmation")!;
  const outputs = last.messages.filter(m => m.role === "tool").map(m => String(m.content));
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toContain("Host note: skills placed in ");
  expect(outputs[0]).toContain("host_skills.install");
  expect(outputs[1]).not.toContain("Host note");
  expect(existsSync(target)).toBe(false); // nothing was written to the real home
});
