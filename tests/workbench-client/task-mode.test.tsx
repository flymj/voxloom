import { describe, expect, test } from "bun:test";

import { directAgent, roomEntry } from "../helpers/workbench-client-fixtures.ts";
import { openPanels } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";
import { taskModeVisible } from "../../src/channels/workbench/client/panels/TaskModeToggle.tsx";

const app = useClientDom();
const toggle = (o: Awaited<ReturnType<typeof openPanels>>) => o.$('[data-action-key="task-mode"]');

describe("unified conversation facade (legacy task-mode toggle retired)", () => {
  test("a signed-in owner 1:1 conversation never renders the retired private-task toggle", async () => {
    const o = await openPanels(app);
    expect(toggle(o)).toBeNull();
    expect(taskModeVisible(o.store.getState())).toBe(false);
  });

  test("not shown for operator token", async () => {
    const operator = await openPanels(app, { session: { operator: true, user: null }, url: "http://127.0.0.1/#token=root" });
    expect(toggle(operator)).toBeNull();
  });

  test("not shown for shared Agent", async () => {
    const shared = { ...directAgent("s", "共享"), shared: true, ownerDisplayName: "他", sourceAgentId: "s", ownerAccountId: "o", capabilityPacks: [] } as never;
    const oShared = await openPanels(app, { agents: [shared] });
    expect(oShared.$("main h1")!.textContent).toBe("共享");
    expect(toggle(oShared)).toBeNull();
  });

  test("not shown for room", async () => {
    const oRoom = await openPanels(app, { agents: [roomEntry("room:r", "周会", null)] });
    expect(toggle(oRoom)).toBeNull();
  });

  test("not shown for uninstalled conversation", async () => {
    const oUninstalled = await openPanels(app, { thread: { installationId: null } });
    expect(toggle(oUninstalled)).toBeNull();
  });
});
