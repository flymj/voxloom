import { describe, expect, test } from "bun:test";

import { workspaceLine } from "../../src/channels/workbench/client/panels/WorkspaceLine.tsx";
import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import type { WorkbenchWorkspaceView } from "../../src/channels/workbench/client/transport/types.ts";
import { act } from "react";
import { mockFetch, useClientDom } from "../helpers/workbench-client-app.tsx";
import { directAgent, roomEntry, sessionOf, threadOf } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();

const view = (over: Partial<WorkbenchWorkspaceView>): WorkbenchWorkspaceView => ({ source: "agent", writeAllowed: true, sandbox: "active", reason: "沙箱已启用：工作目录可写", directories: [], ...over });
const agentWith = (workspace: WorkbenchWorkspaceView | undefined, extra: Record<string, unknown> = {}) => directAgent("a", "A", null, { workspace, ...extra });

describe("the line under the rail", () => {
  test("lists each directory with its access and the default mark", () => {
    const line = workspaceLine(agentWith(view({ directories: [
      { label: "默认工作目录", path: "/x", access: "read_write", isDefault: true },
      { label: "repo-a", path: "/y", access: "read_only", isDefault: false },
    ] })));
    expect(line).toBe("工作目录 · 默认工作目录（读写，默认） · repo-a（只读）");
  });

  test("an Agent that cannot write says why, and the reason stays text", () => {
    const line = workspaceLine(agentWith(view({ writeAllowed: false, sandbox: "off", reason: "未启用沙箱 <b>", directories: [{ label: "默认工作目录", path: "/x", access: "read_only", isDefault: true }] })));
    expect(line).toBe("工作目录 · 默认工作目录（只读，默认） · 未启用沙箱 <b>");
  });

  test("no directories, a writable one, nothing known and shared Agents", () => {
    expect(workspaceLine(agentWith(view({ source: "none", writeAllowed: false, sandbox: "", reason: "" })))).toBe("工作目录 · 无");
    expect(workspaceLine(agentWith(view({ sandbox: "", reason: "", directories: [{ label: "repo-b", path: "/z", access: "read_write", isDefault: true }] })))).toBe("工作目录 · repo-b（读写，默认）");
    expect(workspaceLine(agentWith(undefined))).toBe("");
    expect(workspaceLine(agentWith(view({}), { shared: true }))).toBe("");
    expect(workspaceLine(null)).toBe("");
  });

  test("the rail foot draws the line of the open conversation as text, and the room line for a room", async () => {
    const agent = agentWith(view({ writeAllowed: false, reason: "未启用沙箱 <b>x</b>", directories: [{ label: "默认工作目录", path: "/x", access: "read_only", isDefault: true }] }));
    const room = roomEntry("room:r", "周会", 1);
    const recorded = mockFetch((call) => {
      if (call.path.includes("/conversations/") && call.method === "GET") return new Promise<Response>(() => {});
      if (call.path.endsWith("/session")) return Response.json(sessionOf([agent, room]));
      if (call.path.endsWith("/threads")) return Response.json(threadOf("a", { workspace: agent.workspace }));
      return Response.json({}, { status: 404 });
    });
    const runtime = await app.mount(recorded.fetch);
    await act(async () => { await openAgent(runtime.context, "a", null); });
    await app.settle();
    const line = app.dom().document.querySelector("[data-workspace-line]")!;
    expect(line.textContent).toBe("工作目录 · 默认工作目录（只读，默认） · 未启用沙箱 <b>x</b>");
    expect(line.querySelector("b")).toBeNull();
  });
});
