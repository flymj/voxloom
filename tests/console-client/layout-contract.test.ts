import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { featureHarness, flush } from "./support/feature-harness.ts";

// The 2026-09-29 console pass moved record lists onto .object-list but left the
// pages rooted at .feature-page without any page padding, so 知识与经验 / 工作区
// / 技能 ran edge to edge while .page pages kept their inset. These assertions
// lock the layout contract at the source level; the rendered toolbar row is
// checked against the real robots page below.
const styles = resolve(import.meta.dir, "../../src/admin/console/client/styles");
const layout = readFileSync(join(styles, "layout.css"), "utf8");
const components = readFileSync(join(styles, "components.css"), "utf8");

test("every page root keeps the same inset regardless of feature family", () => {
  expect(layout).toContain(".page, .feature-page { max-width: 1800px; margin: auto; padding: 22px 24px; }");
  expect(layout).toContain(".page, .feature-page { padding: 18px 16px; }");
  expect(layout).toContain(".page, .feature-page { padding: 16px 11px; }");
  // A bare .feature-page rule would silently reintroduce the flush pages.
  expect(layout).not.toMatch(/^\.feature-page \{/mu);
});

test("section panels that wrap an object list keep internal breathing room", () => {
  expect(components).toContain(".feature-page > .panel { padding: 14px 18px 16px; }");
  expect(components).toContain(".feature-page > .panel > .object-list { margin-top: 12px; }");
  expect(components).toContain(".object-list > .panel { padding: 14px 18px 16px; overflow-x: auto; }");
});

test("list-level toolbars stay on one row instead of stacking per action", async () => {
  expect(components).toContain(".object-list > .button-row { display: flex; flex-wrap: wrap; gap: 8px; }");
  const robot = { robotId: "r1", provider: "dingtalk_robot", createdAt: 0, updatedAt: 0, lastError: "", sendsLastMinute: 0, displayName: "Local label", aliases: [], enabled: true, revision: 5, securityMode: "sign", credentialStatus: "ok", credentialGeneration: 2, ratePerMinute: 15, health: "unknown", blockedUntil: 0, bindingCount: 0 };
  const h = await featureHarness("./features/robots/index.ts", "createRobotsPage", async path => {
    if (path === "/robots") return [robot];
    if (path === "/robot-bindings") return [];
    if (path === "/agents") return [];
    throw Error("unexpected route " + path);
  });
  await h.page.refresh(); await flush();
  const add = h.button("添加群机器人");
  const row = add.parentNode;
  expect(row?.className).toBe("button-row");
  expect(row?.parentNode?.className).toBe("object-list");
  expect(row?.children.map(child => child.textContent)).toEqual(["添加群机器人", "添加推送目标"]);
  h.dispose();
});

test("the sidebar keeps every destination inside one viewport", () => {
  // Seventeen nav rows at 39.5px plus a 52px brand overflowed a 781px window and
  // pushed the sidebar foot offscreen. Rows stay tight and the nav scrolls
  // internally on short windows instead of clipping its last destinations.
  expect(layout).toContain(".primary-nav { display: flex; flex-direction: column; gap: 3px; min-height: 0; overflow-y: auto; }");
  expect(layout).toContain(".primary-nav button { border: 0; border-radius: 5px; padding: 7px 10px; text-align: left; background: none; }");
  expect(layout).toContain(".brand { font: 600 20px/1.1 var(--display); letter-spacing: -.8px; padding: 0 9px 14px; }");
  expect(layout).toContain(".sidebar-foot { margin-top: auto; padding: 12px 10px 0; font-size: 10px; }");
  expect(layout).toContain(".sidebar { position: sticky; top: 0; height: 100vh; padding: 14px 12px 14px;");
});
