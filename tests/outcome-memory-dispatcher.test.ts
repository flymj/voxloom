import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withFeatures, type Feature } from "../src/config/features.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { outcomeTargetKey } from "../src/knowledge/outcome-observer.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { disposeDispatchFixtures(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const TARGET_KEY = outcomeTargetKey({ kind: "mcp", id: "docs:search" });
const call = { type: "model.tool.request.completed", data: { call_id: "c1", name: "docs__search", arguments: { query: "x" } } };
const failed = { type: "tool.failed", data: { request_id: "c1", tool_id: "docs__search", status: "failed", error_code: "mcp_tool_failed", summary: "HTTP 503 upstream unavailable", output: "" } };
const succeeded = { type: "tool.completed", data: { request_id: "c1", tool_id: "docs__search", status: "completed", summary: "ok" } };

function setup() {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-outcome-dispatch-")));
  roots.push(root);
  const installation = f.bind("conv", "Agent", "协助群成员。", { conversationKind: "group" });
  const traces = new PersonalTraceStore(root);
  const dispatcher = new Dispatcher({ ...f.dependencies, paths: resolvePaths(root), trace: traces });
  const store = f.workspaceManager.open(installation);
  let n = 0;
  const send = async (text: string, events: Array<Record<string, unknown>>) => {
    f.runtime.runtimeEvents = events;
    const inbox = f.acceptMention("conv", `evt-${++n}`, text);
    await dispatcher.tick(Date.now());
    return inbox;
  };
  const instructions = (index: number) => f.runtime.calls[index]!.instructions.join("\n");
  const trace = (inbox: string, kind: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inbox }).steps.find(step => step.kind === kind)?.detail;
  return { f, store, send, instructions, trace };
}

const ON: Feature[] = ["outcome-memory"];

test("group, group-memory off: failure is remembered, reminded, never blocks, and recovers on success", async () => {
  await withFeatures(ON, async () => {
    const h = setup();
    const inbox1 = await send1(h);
    const entries = () => h.store.memory().listVisible(Date.now(), ["active"]).filter(entry => entry.kind === "outcome");
    expect(entries()).toHaveLength(1);
    expect(h.store.outcomeIndex().get(TARGET_KEY)).toMatchObject({ failures: 1, lastCode: "unreachable", targetLabel: "MCP docs:search" });
    expect(h.trace(inbox1, "memory.outcomes.recorded")).toEqual({ recorded: 1, retired: 0, suppressed: 0 });
    // Run 1 itself saw no outcome block.
    expect(h.instructions(0)).not.toContain("MEMORY_OUTCOMES");

    await h.send("再来一次", [call, failed]);
    // The host did not block anything: the second run reached the Runtime, and it saw the reminder.
    expect(h.f.runtime.calls).toHaveLength(2);
    const second = h.instructions(1);
    expect(second).toContain("MEMORY_OUTCOMES");
    expect(second).toContain("docs:search");
    expect(second).toContain("unreachable");
    expect(second).toContain("可以再试");
    expect(second).toContain("不是禁止");
    // Group-memory is off: no profile/retrieval sections, only outcomes.
    expect(second).not.toContain("MEMORY_PROFILE");
    expect(second).not.toContain("MEMORY_RETRIEVAL");
    expect(h.store.outcomeIndex().get(TARGET_KEY)?.failures).toBe(2);
    expect(entries()).toHaveLength(1);

    await h.send("好了吗", [call, succeeded]);
    expect(h.f.runtime.calls).toHaveLength(3);
    expect(entries()).toHaveLength(0);
    const row = h.store.outcomeIndex().get(TARGET_KEY)!;
    expect(row.candidateId).toBeNull();
    expect(row.lastSucceededAt).not.toBeNull();

    await h.send("现在呢", []);
    expect(h.instructions(3)).not.toContain("MEMORY_OUTCOMES");
    expect(h.instructions(3)).not.toContain("MEMORY_PROFILE");
  });
}, 60_000);

async function send1(h: ReturnType<typeof setup>): Promise<string> {
  return await h.send("查一下文档", [call, failed]);
}

test("outcome-memory off: a failing run records nothing and injects nothing", async () => {
  await withFeatures([], async () => {
    const h = setup();
    await h.send("查一下文档", [call, failed]);
    await h.send("再来一次", [call, failed]);
    expect(h.store.outcomeIndex().count()).toBe(0);
    expect(h.store.memory().listVisible(Date.now(), ["active"]).filter(entry => entry.kind === "outcome")).toHaveLength(0);
    expect(h.f.runtime.calls).toHaveLength(2);
    expect(h.instructions(1)).not.toContain("MEMORY_OUTCOMES");
    expect(h.instructions(1)).not.toContain("MEMORY_PROFILE");
  });
}, 60_000);

test("a failed run still records its tool outcomes", async () => {
  await withFeatures(ON, async () => {
    const h = setup();
    h.f.runtime.runStatus = "failed";
    await h.send("查一下文档", [call, failed]);
    expect(h.store.outcomeIndex().get(TARGET_KEY)?.failures).toBe(1);
  });
}, 60_000);
