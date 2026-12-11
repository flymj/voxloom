import { featureEnabled } from "../src/config/features.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// S6: the reference team flow end to end (design section 12). Real RuntimeHost, PersonalToolsService, control store and a real git repo;
// only the model is scripted, and the issue tracker / repository are stub host capability providers registered by this test.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { inProcess, llmGateway } from "@aerie/agent-core";
import { narrowCallables } from "../src/accounts/agent-teams.ts";
import { PersonalControlError, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AGENT_CALL_NAMESPACE } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AGENT_ARTIFACT_NAMESPACE } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { IMAGEGEN_NAMESPACE } from "../src/accounts/personal-tools/imagegen-protocol.ts";
import { buildTeamSnapshot } from "../src/accounts/personal-tools/team-snapshot.ts";
import type { AgentTeam } from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const NAMES = ["LEAD", "ANALYST", "FIXER"] as const;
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
const text = (delta: string): llmGateway.ModelStreamEvent[] => [{ kind: "model.content.delta", payload: { delta } }, { kind: "model.stop", payload: { reason: "stop" } }];
const git = (repo: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-C", repo, ...args]);
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
};

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-issue-flow-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "fixer@example.test");
  git(repo, "config", "user.name", "Fixer");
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

  // Stub host capabilities: the "issue tracker" and the "repository". Both record what the model asked for.
  const trackerCalls: Array<{ operation: string; args: Record<string, unknown> }> = [];
  const tracker: inProcess.HostCapabilityProvider = {
    provider_id: "test.tracker", revision: "1", namespace: "tracker",
    operations: {
      create_issue: { description: "创建问题单。", parameters: { type: "object", additionalProperties: false, required: ["title", "body"], properties: { title: { type: "string" }, body: { type: "string" } } } },
      comment: { description: "在问题单下评论。", parameters: { type: "object", additionalProperties: false, required: ["issue_id", "body"], properties: { issue_id: { type: "string" }, body: { type: "string" } } } },
    },
    async invoke(_context, operation, args) {
      trackerCalls.push({ operation, args: args as Record<string, unknown> });
      return operation === "create_issue" ? { issue_id: "ISS-1", url: "https://tracker.example/issues/ISS-1" } : { comment_id: `C-${trackerCalls.length}` };
    },
  };
  const repoProvider: inProcess.HostCapabilityProvider = {
    provider_id: "test.repo", revision: "1", namespace: "repo",
    operations: { commit: { description: "提交修复。", parameters: { type: "object", additionalProperties: false, required: ["message"], properties: { message: { type: "string" } } } } },
    async invoke(_context, _operation, args) {
      git(repo, "commit", "--allow-empty", "-m", String((args as { message: string }).message));
      const n = git(repo, "rev-list", "--count", "HEAD");
      return { sha: git(repo, "rev-parse", "HEAD"), mr_url: `https://git.example/mr/${n}` };
    },
  };

  const requests = new Map<Name, llmGateway.ModelRequest[]>();
  let analystRuns = 0;
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) { yield* text(delivery); return; }
      const haystack = JSON.stringify(request.messages);
      const name = NAMES.find(n => haystack.includes(marker(n)));
      if (name === undefined) { yield* text("Done."); return; }
      requests.set(name, [...(requests.get(name) ?? []), request]);
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const names = request.tool_schemas.map(schemaName);
      const pick = (flatName: string) => { const found = names.find(n => flat(n) === flatName); expect(found).toBeDefined(); return found!; };
      const id = `call-${name}-${results.length}`;
      const target = (who: Name) => ({ agent_id: agents[who].agentId, owner_account_id: USER });
      const last = results.at(-1) ?? "";
      if (name === "LEAD") {
        const issueUrl = /https:\/\/tracker\.example\/issues\/ISS-1/.exec(results[0] ?? "")?.[0] ?? "";
        const mrUrl = /https:\/\/git\.example\/mr\/\d+/.exec(results[5] ?? "")?.[0] ?? "";
        const collab = /本次协作记录：(\S+)/.exec(haystack)?.[1]?.replace(/\\.*$/, "") ?? "";
        switch (results.length) {
          case 0: yield* toolCall(pick("trackercreateissue"), { title: "登录失败", body: "用户反馈无法登录" }, id); return;
          case 1: yield* toolCall(pick("agentcallcall"), { target: target("ANALYST"), message: "请分析问题单 ISS-1 的原因" }, id); return;
          case 2: yield* toolCall(pick("trackercomment"), { issue_id: "ISS-1", body: `分析结论：${/分析：[^"\\]*/.exec(last)?.[0] ?? ""}` }, id); return;
          case 3: yield* toolCall(pick("agentcallcall"), { target: target("FIXER"), message: "请修复并提交", data: { issue_id: "ISS-1" } }, id); return;
          case 4: yield* toolCall(pick("agentcallcall"), { target: target("ANALYST"), message: "请评审这次修复" }, id); return;
          case 5: yield* toolCall(pick("agentcallcall"), { target: target("FIXER"), message: "评审要求返工，请修改后重新提交" }, id); return;
          case 6: yield* toolCall(pick("trackercomment"), { issue_id: "ISS-1", body: `MR：${mrUrl}；协作记录：${collab}` }, id); return;
          default: yield* text(`已处理，问题单：${issueUrl}`); return;
        }
      }
      if (name === "ANALYST") {
        if (results.length === 0) analystRuns += 1;
        yield* text(analystRuns === 1 ? "分析：登录令牌过期未刷新" : "评审：需返工");
        return;
      }
      // FIXER: a member's agent_call.list must be empty (member-to-member off), then commit and report the MR link in the text.
      if (results.length === 0) { yield* toolCall(pick("agentcalllist"), {}, id); return; }
      if (results.length === 1) { yield* toolCall(pick("repocommit"), { message: `fix: refresh token ${requests.get("FIXER")!.length}` }, id); return; }
      yield* text(`已提交，MR：${/https:\/\/git\.example\/mr\/\d+/.exec(last)?.[0] ?? ""}`);
    },
  };

  let host: RuntimeHost | null = null;
  const snapshotOf = (team: AgentTeam) => buildTeamSnapshot(team, ref => {
    const name = NAMES.find(n => agents[n].agentId === ref.agentId);
    return name === undefined ? null : { agentRevision: agents[name].revision, name, capability: `${name} agent` };
  });
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, callLimits: () => ({ maxChildrenPerTask: 6, maxDepth: 2 }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    resolveTeam: (_userId, agent, ref) => {
      if (ref !== undefined) {
        const team = registry.getTeam(ref.teamId);
        if (team === null || !team.enabled || team.revision !== ref.revision || team.coordinator.agentId !== agent.agentId) throw new PersonalControlError("team_unavailable");
        return snapshotOf(team);
      }
      return null;
    },
    collaborationLink: id => `https://vox.example/#tasks/${id}/collab`,
    agentCalls: { callableAgents: (_userId, parent) => narrowCallables(NAMES.map(n => ({
      ownerAccountId: USER, agentId: agents[n].agentId, revision: agents[n].revision, name: n, summary: `${n} agent`, maxTaskRuntimeSeconds: 300 })),
      { ref: parent.agent, team: parent.team, role: parent.role }) },
    hostCapabilityExtensions: [
      { provider: tracker, operations: ["create_issue", "comment"] },
      { provider: repoProvider, operations: ["commit"] },
    ],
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
    AGENT_CALL_NAMESPACE, AGENT_ARTIFACT_NAMESPACE, IMAGEGEN_NAMESPACE, ...(featureEnabled("a2a") ? ["a2a_inbox"] : []), tracker.namespace, repoProvider.namespace,
  ]);
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const team = registry.createTeam({
    name: "修复小队", coordinator: { ownerAccountId: USER, agentId: agents.LEAD.agentId }, policy: { allowMemberToMember: false },
    members: [
      { ref: { ownerAccountId: USER, agentId: agents.ANALYST.agentId }, role: "分析师", brief: "定位原因并评审修复", whenToCall: "需要分析或评审时", expectedOutputs: "分析或评审结论" },
      { ref: { ownerAccountId: USER, agentId: agents.FIXER.agentId }, role: "修复工程师", brief: "修改代码并提交", whenToCall: "需要修复时", expectedOutputs: "提交与 MR 链接" },
    ],
  } as never);
  const until = async (id: string, done: (status: string) => boolean) => {
    for (let i = 0; i < 1200; i += 1) { const view = await service.task(USER, id); if (done(view.status)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(USER, id)).status);
  };
  return { service, side, agents, team, repo, trackerCalls, requests, until };
}

test("reference flow: Lead files an issue, analyst analyzes, fixer fixes, analyst reviews, fixer reworks, Lead comments MR and collaboration link", async () => {
  const f = await fixture();
  const started = await f.service.createTask(USER, { agent: { ownerAccountId: USER, agentId: f.agents.LEAD.agentId, revision: f.agents.LEAD.revision },
    input: "登录失败，请处理", idempotencyKey: randomUUID(), team: { teamId: f.team.teamId, revision: f.team.revision } });
  const rootId = started.request.requestId;
  // The task view names the team the run was admitted under.
  expect(started.request.team).toMatchObject({ teamId: f.team.teamId, revision: f.team.revision, name: "修复小队" });
  const done = await f.until(rootId, s => s === "completed" || s === "failed");
  expect(done.status).toBe("completed");
  expect(done.result?.text).toContain("https://tracker.example/issues/ISS-1");

  // Four child calls, alternating targets, all completed (the alternation keeps the Runtime no-progress guard out of the way).
  const calls = f.side.collaboration().listByParent(USER, rootId);
  expect(calls).toHaveLength(4);
  expect(calls.map(c => c.state)).toEqual(["completed", "completed", "completed", "completed"]);
  expect(calls.map(c => c.targetAgentId)).toEqual([f.agents.ANALYST.agentId, f.agents.FIXER.agentId, f.agents.ANALYST.agentId, f.agents.FIXER.agentId]);

  // Stub tracker: one issue, two comments; the second carries the MR link and the collaboration link.
  expect(f.trackerCalls.map(c => c.operation)).toEqual(["create_issue", "comment", "comment"]);
  const second = String(f.trackerCalls[2]!.args.body);
  expect(second).toContain("https://git.example/mr/2");
  expect(second).toContain(`https://vox.example/#tasks/${rootId}/collab`);
  expect(String(f.trackerCalls[1]!.args.body)).toContain("分析：");
  // Stub repository: the fixer committed twice (first fix and rework).
  expect(git(f.repo, "rev-list", "--count", "HEAD")).toBe("2");

  // The model requests: the Lead sees the roster and the collaboration link; every member sees the full roster and its own role.
  const lead = JSON.stringify(f.requests.get("LEAD")![0]!.messages);
  expect(lead).toContain("团队工作流：修复小队");
  expect(lead).toContain("角色「分析师」");
  expect(lead).toContain("角色「修复工程师」");
  expect(lead).toContain(`本次协作记录：https://vox.example/#tasks/${rootId}/collab`);
  for (const [name, role] of [["ANALYST", "分析师"], ["FIXER", "修复工程师"]] as const) {
    const member = JSON.stringify(f.requests.get(name)![0]!.messages);
    expect(member).toContain(`你在团队「修复小队」中担任「${role}」`);
    expect(member).toContain("分析师");
    expect(member).toContain("修复工程师");
  }
  // Member-to-member is off: the fixer's agent_call.list came back empty on both of its runs.
  const fixerRequests = f.requests.get("FIXER")!;
  const lists = fixerRequests.filter(r => r.messages.filter(m => m.role === "tool").length === 1)
    .map(r => JSON.parse(String(r.messages.filter(m => m.role === "tool")[0]!.content)).output.targets);
  expect(lists).toEqual([[], []]);

  // The team-scoped list shows the root only; the four children are agent-sourced rows of their own.
  const listed = await f.service.tasks(USER, 10, "all", f.team.teamId);
  expect(listed.map(v => v.request.requestId)).toEqual([rootId]);
}, 120_000);
