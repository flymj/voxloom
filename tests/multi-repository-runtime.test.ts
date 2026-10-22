import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import type { CodingRuntimeTaskInput } from "../src/runtime/coding-task-runtime.ts";

function tool(name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const argumentsText = JSON.stringify(args);
  return [
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: argumentsText } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: argumentsText } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}
const done: llmGateway.ModelStreamEvent[] = [
  { kind: "model.content.delta", payload: { delta: "Both repositories inspected and checks recorded." } },
  { kind: "model.stop", payload: { reason: "stop" } },
];

async function fixture(writable: boolean, actions: (a: string, b: string) => llmGateway.ModelStreamEvent[][]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-multi-runtime-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const repos = ["alpha", "bravo"].map(name => {
    const rootPath = join(root, "repos", name); mkdirSync(rootPath, { recursive: true });
    execFileSync("git", ["init", "--quiet", rootPath]);
    writeFileSync(join(rootPath, "value.json"), JSON.stringify({ value: name }));
    execFileSync("git", ["-C", rootPath, "add", "value.json"]);
    execFileSync("git", ["-C", rootPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture"]);
    return { repositoryId: name, rootPath, accessMode: writable ? "controlled_write" as const : "read_only" as const };
  });
  const providerIds = repos.map(item => "repo_" + createHash("sha256").update(item.rootPath).digest("hex").slice(0, 20));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const scripted = new llmGateway.ScriptedCorpusGateway([...actions(providerIds[0]!, providerIds[1]!), done]);
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) { requests.push(request); yield* scripted.astream(request); } };
  let host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input: CodingRuntimeTaskInput = {
    taskId: "multi", correlationId: "multi", sessionScopeId: "multi", workspaceId: "multi", instructionRevision: 1,
    repositoryRoot: repos[0]!.rootPath, repositories: repos, defaultRepositoryId: "alpha", instructions: ["Perform the requested checks in the selected repositories."],
    modelId: "fixture:model", message: writable ? "Change both value.json files and check the sibling consumer." : "Read value.json in both selected repositories.",
    requiresWrite: writable, limits: { max_effects: 32, max_wall_seconds: 20 },
  };
  return { root, paths, registry, repos, providerIds, requests, input, get host() { return host; },
    async restart() { await host.close(); host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: { async *astream() { throw new Error("terminal replay must not call the model"); } } }); },
    async close() { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("VoxLoom consumer reads two actual Runtime repositories and replays the one parent after restart", async () => {
  const f = await fixture(false, (a, b) => [
    tool("read_file", { repository_id: a, path: "value.json" }, "read-alpha"),
    tool("read_file", { repository_id: b, path: "value.json" }, "read-bravo"),
  ]);
  try {
    expect(f.host.capabilities.repositoryScopeV1?.maxRepositories).toBe(16);
    const result = await f.host.runCodingTask(f.input);
    expect(result.status).toBe("completed");
    expect(result.repositoryResults?.map(item => [item.repositoryId, item.status])).toEqual([["alpha", "completed"], ["bravo", "completed"]]);
    const toolResults = f.requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(toolResults.map(item => item.status)).toEqual(["completed", "completed"]);
    expect(JSON.stringify(toolResults[0].output)).toContain("alpha");
    expect(JSON.stringify(toolResults[1].output)).toContain("bravo");
    const prompt = JSON.stringify(f.requests[0]!.messages);
    for (const id of f.providerIds) expect(prompt).toContain(id);
    expect(new Set(f.requests.map(item => item.run_id)).size).toBe(1);
    await f.restart();
    const replayed = await f.host.runCodingTask({ ...f.input, repositories: [...f.input.repositories!].reverse() });
    expect(replayed.runtimeRunId).toBe(result.runtimeRunId);
    expect(replayed.repositoryResults?.map(item => item.receipt).reverse()).toEqual(result.repositoryResults?.map(item => item.receipt));
    await expect(f.host.runCodingTask({ ...f.input, repositories: f.input.repositories!.map(item => ({ ...item, accessMode: "controlled_write" })) })).rejects.toThrow("scope differs");
    await expect(f.host.runCodingTask({ ...f.input, defaultRepositoryId: "unselected" })).rejects.toThrow("default");
    await expect(f.host.runCodingTask({ ...f.input, repositories: [f.repos[0]!, f.repos[0]!] })).rejects.toThrow("selection");
    await expect(f.host.runCodingTask({ ...f.input, repositoryRoot: f.repos[1]!.rootPath })).rejects.toThrow("default");
  } finally { await f.close(); }
}, 30_000);

test("a read-only scope settles completed when governance denials accompany a final answer", async () => {
  // run 9cb2b60b shape: under a read-only member the Runtime refuses process
  // and write effects by design (repository_scope_process_denied), yet the
  // model still converges on a substantive answer. The refusal must not
  // downgrade the completed run or discard that answer.
  const f = await fixture(false, (a, b) => [
    tool("bash", {
      repository_id: a,
      argv: [process.execPath, "-e", "console.log('never runs')"],
      purpose: "Attempt to validate the repository with a command",
    }, "bash-denied-alpha"),
    tool("read_file", { repository_id: b, path: "value.json" }, "read-bravo"),
  ]);
  try {
    const result = await f.host.runCodingTask(f.input);

    expect(result.status).toBe("completed");
    expect(result.resultText).toContain("Both repositories inspected");
    const alpha = result.repositoryResults?.find(item => item.repositoryId === "alpha");
    const bravo = result.repositoryResults?.find(item => item.repositoryId === "bravo");
    // The Runtime keeps its raw per-repository evidence: the refused bash is
    // attributed to alpha as a denied tool call.
    expect(((alpha?.receipt as Record<string, unknown>)["tool_receipts"] as { status?: unknown }[])
      ?.map(receipt => receipt.status)).toEqual(["denied"]);
    expect(bravo?.status).toBe("completed");
    expect(((bravo?.receipt as Record<string, unknown>)["tool_receipts"] as { status?: unknown }[])
      ?.map(receipt => receipt.status)).toEqual(["succeeded"]);
  } finally { await f.close(); }
}, 30_000);

test("one selected Agent Skill and two repositories execute in the same parent Run", async () => {
  const f = await fixture(false, (a, b) => [
    tool("host_skills.info", {}, "skill-own-info"),
    tool("skill.load", { skill_id: "private-repository-check" }, "skill-load"),
    tool("skill.read_resource", {
      resource_ref: "private-repository-check:guide.md",
    }, "skill-resource"),
    tool("read_file", { repository_id: a, path: "value.json" }, "skill-read-alpha"),
    tool("read_file", { repository_id: b, path: "value.json" }, "skill-read-bravo"),
  ]);
  const agent = f.registry.createAgent({
    displayName: "Private repository checker",
    modelId: "fixture:model",
  });
  const source = join(f.root, "skill-source", "private-repository-check");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "SKILL.md"),
    "---\nname: private-repository-check\ndescription: Check selected repositories\n---\nPRIVATE_MULTI_REPO instructions\n",
  );
  writeFileSync(join(source, "guide.md"), "PRIVATE_MULTI_REPO resource\n");
  const installed = new AgentSkillStore(f.paths.root).install(agent.agentId, source);
  const selectedAgent = f.registry.updateAgent(agent.agentId, agent.revision, {
    skills: [{ name: installed.name, digest: installed.digest }],
  });
  try {
    const result = await f.host.runCodingTask({
      ...f.input,
      hostGrant: { source: "coding_task", sourceId: "task-1", installationId: "installation-1", senderId: "owner", senderDisplayName: "Owner", requestText: "inspect" },
      agentId: agent.agentId,
      skills: [{ name: installed.name, digest: installed.digest }],
      instructionRevision: selectedAgent.revision,
      message: "Use the private repository check skill, then inspect both repositories.",
    });

    expect(result.status).toBe("completed");
    expect(result.childRuns).toEqual([]);
    expect(new Set(f.requests.map(item => item.run_id)).size).toBe(1);
    const messages = JSON.stringify(f.requests.map(request => request.messages));
    expect(messages).toContain("PRIVATE_MULTI_REPO instructions");
    expect(messages).toContain("PRIVATE_MULTI_REPO resource");
    const toolResults = f.requests.findLast(request => request.purpose !== "completion_confirmation")!.messages
      .filter(item => item.role === "tool")
      .map(item => JSON.parse(String(item.content)));
    expect(toolResults.map(item => item.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
      "completed",
    ]);
    expect(JSON.stringify(toolResults[0]!.output)).toContain(join(f.paths.root, "agents", agent.agentId, "skills"));
    expect(toolResults[0]!.output.run_selected).toEqual(selectedAgent.skills);
    expect(JSON.stringify(toolResults[3]!.output)).toContain("alpha");
    expect(JSON.stringify(toolResults[4]!.output)).toContain("bravo");
    expect(result.repositoryResults?.map(item => ({
      repositoryId: item.repositoryId,
      status: item.status,
      toolCallCount: item.receipt.tool_call_count,
      completedCount: item.receipt.completed_count,
    }))).toEqual([
      { repositoryId: "alpha", status: "completed", toolCallCount: 1, completedCount: 1 },
      { repositoryId: "bravo", status: "completed", toolCallCount: 1, completedCount: 1 },
    ]);
  } finally { await f.close(); }
}, 30_000);

test("one parent changes both repositories and validates the real sibling mapping", async () => {
  const f = await fixture(true, (a, b) => [
    tool("write_file", { repository_id: a, path: "value.json", content: '{"value":"compatible"}' }, "write-alpha"),
    tool("write_file", { repository_id: b, path: "value.json", content: '{"value":"compatible"}' }, "write-bravo"),
    tool("bash", { repository_id: a, argv: [process.execPath, "run", "check.ts"], purpose: "Validate both selected sibling values" }, "check-siblings"),
  ]);
  writeFileSync(join(f.repos[0]!.rootPath, "check.ts"), 'import a from "./value.json"; import b from "../bravo/value.json"; if(a.value !== "compatible" || b.value !== a.value) throw Error("incompatible"); console.log("SIBLING_CONSUMER_PASS");');
  try {
    const result = await f.host.runCodingTask(f.input);
    expect({ status: result.status, error: result.errorText }).toEqual({ status: "completed", error: "" });
    expect(result.repositoryResults?.every(item => item.status === "completed")).toBe(true);
    for (const repo of f.repos) expect(JSON.parse(readFileSync(join(repo.rootPath, "value.json"), "utf8"))).toEqual({ value: "compatible" });
    const toolResults = f.requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(toolResults.map(item => item.status)).toEqual(["completed", "completed", "completed"]);
    expect(JSON.stringify(toolResults[2].output)).toContain("SIBLING_CONSUMER_PASS");
    expect(new Set(f.requests.map(item => item.run_id)).size).toBe(1);
  } finally { await f.close(); }
}, 30_000);

test("scoped coding questions preserve waiting and continue the same parent with the durable reply", async () => {
  const f = await fixture(false, (a, b) => [
    tool("read_file", { repository_id: a, path: "value.json" }, "question-read-alpha"),
    tool("ask_user_question", { prompt: "应按哪个接口版本核对？" }, "ask-version"),
    tool("read_file", { repository_id: b, path: "value.json" }, "question-read-bravo"),
  ]);
  try {
    const waiting = await f.host.runCodingTask(f.input);
    expect({ status: waiting.status, text: waiting.resultText, error: waiting.errorText,
      tools: f.requests.findLast(request => request.purpose !== "completion_confirmation")?.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content))),
    }).toMatchObject({ status: "waiting" });
    expect(waiting.resultText).toContain("哪个接口版本");
    expect(waiting.repositoryResults?.find(item => item.repositoryId === "bravo")?.status).toBe("partial");
    const replyInput = { ...f.input, existingRunId: waiting.runtimeRunId, existingSessionId: waiting.runtimeSessionId,
      attemptInputs: [{ attemptId: "attempt", ordinal: 2, kind: "waiting_reply" as const, waitingPromptId: "prompt", sourceInboxId: "reply-message",
        content: "请按 v2 核对", contentDigest: "fixture", createdAt: Date.now() }],
    };
    const resumed = await f.host.runCodingTask(replyInput);
    expect(resumed.status).toBe("completed");
    expect(resumed.runtimeRunId).toBe(waiting.runtimeRunId);
    const calls = f.requests.length;
    expect((await f.host.runCodingTask(replyInput)).runtimeRunId).toBe(waiting.runtimeRunId);
    expect(f.requests).toHaveLength(calls);
    await expect(f.host.runCodingTask({
      ...replyInput,
      repositories: replyInput.repositories!.map(item => ({
        ...item,
        accessMode: "controlled_write" as const,
      })),
    })).rejects.toThrow("scope differs");
    expect(f.requests).toHaveLength(calls);
  } finally { await f.close(); }
}, 30_000);
