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
  expect(layout).toContain(".page, .feature-page { max-width: 1760px; margin: auto; padding: 20px 24px; }");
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

test("list-level actions stay on one row inside the shared page head", async () => {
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
  expect(row?.className).toBe("vl-page-actions");
  expect(row?.parentNode?.className).toBe("vl-page-head");
  expect(row?.children.map(child => child.textContent).slice(-2)).toEqual(["⟳", "添加群机器人"]);
  h.dispose();
});

test("the sidebar keeps every destination inside one viewport", () => {
  // Seventeen nav rows once overflowed a 781px window and pushed the sidebar
  // foot offscreen. Rows stay tight and the nav scrolls internally on short
  // windows instead of clipping its last destinations. The v2 shell aliases
  // .nav with .primary-nav, so the contract pins the combined rules.
  expect(layout).toContain(".nav, .primary-nav { display: flex; flex-direction: column; gap: 2px; min-height: 0; overflow-y: auto; }");
  expect(layout).toContain(".nav a, .nav button, .primary-nav a, .primary-nav button { display: flex; align-items: center; gap: 9px; width: 100%; padding: 7px 9px; border: 0; border-radius: 5px; background: none; text-align: left; font-size: 12px; font-weight: 500; color: #526574; }");
  expect(layout).toContain(".brand { display: flex; align-items: center; gap: 8px; font: 600 20px/1.1 var(--display); letter-spacing: -.8px; padding: 0 9px 15px; }");
  expect(layout).toContain(".sidebar-foot { margin-top: auto; padding: 12px 10px 0; font-size: var(--text-caption);");
  expect(layout).toContain(".sidebar { position: sticky; top: 0; height: 100%; min-height: 0; padding: 16px 12px 12px;");
});
