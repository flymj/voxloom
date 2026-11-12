import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { WORKBENCH_APP_CSS } from "../../src/channels/workbench/client/generated.ts";
import { ancestorViolations, ancestorsOf } from "../helpers/workbench-client-css.ts";
import { openPanels } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const SOURCE = readFileSync(join(import.meta.dir, "../../src/channels/workbench/client/app.css"), "utf8");
const OPTIONS = { groups: [{ groupId: "g1", name: "产研组", members: [{ userId: "alice", displayName: "Alice" }], agents: [] }] };
const routes = [(call: { path: string }) => (call.path.endsWith("/rooms/options") ? Response.json(OPTIONS) : call.path.endsWith("/conversations/agent%3Aa/loops") ? Response.json({ loops: [], enabled: true }) : undefined)];

describe("no ancestor of a text field in a dialog or panel can move the IME panel's coordinate space", () => {
  test("the room dialog's title field", async () => {
    const o = await openPanels(app, { session: { sharingAvailable: true }, routes });
    await o.click(o.$("[data-room-create]"));
    const input = o.$('[role="dialog"] input')!;
    const chain = ancestorsOf(input);
    expect(chain.some((node) => node.getAttribute("role") === "dialog")).toBe(true);
    expect(chain.at(-1)!.tagName).toBe("HTML");
    expect(ancestorViolations(chain, [WORKBENCH_APP_CSS, SOURCE])).toEqual([]);
  });

  test("the continuous-task goal field", async () => {
    const o = await openPanels(app, { routes });
    await o.click(o.$('[data-action-key="loops"]'));
    const chain = ancestorsOf(o.$('textarea[name="loop-goal"]')!);
    expect(chain.some((node) => node.hasAttribute("data-loop-panel"))).toBe(true);
    expect(ancestorViolations(chain, [WORKBENCH_APP_CSS, SOURCE])).toEqual([]);
  });

  test("the composer's textarea stays clean while a dialog is open, and the audit does flag an offender", async () => {
    const o = await openPanels(app, { routes });
    await o.click(o.$('[data-action-key="loops"]'));
    expect(ancestorViolations(ancestorsOf(o.$("form[data-web-ime-anchor] textarea")!), [WORKBENCH_APP_CSS, SOURCE])).toEqual([]);
    const host = app.dom().document.createElement("div");
    host.className = "backdrop-blur-sm";
    const inner = app.dom().document.createElement("input");
    host.append(inner);
    app.dom().document.body.append(host);
    expect(ancestorViolations(ancestorsOf(inner), [])).toEqual(["DIV.backdrop-blur-sm"]);
  });

  test("the dialog's own classes carry no transform, filter or blur: the dimming is a plain fill", async () => {
    const o = await openPanels(app, { session: { sharingAvailable: true }, routes });
    await o.click(o.$("[data-room-create]"));
    const scrim = o.$('[role="dialog"]')!.parentElement!;
    expect(scrim.getAttribute("class")).toContain("ui-scrim");
    expect(scrim.getAttribute("class")).not.toMatch(/blur|backdrop/);
    expect(o.$('[role="dialog"]')!.getAttribute("class")).not.toMatch(/blur|backdrop|translate|scale|transform/);
  });
});
