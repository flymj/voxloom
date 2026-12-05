import { expect, test } from "bun:test";
import { studioSections } from "../../src/admin/console/client/features/agents/studio.ts";

test("studio sections: operator gets three groups with platform and intro, no record or attention by default", () => {
  const sections = studioSections({ operator: true, record: false, attention: false });
  expect(sections.map(section => section.id)).toEqual(["basic", "model", "platform", "instructions", "capabilities", "workspaces", "intro", "limits"]);
  expect(sections.map(section => section.group)).toEqual(["身份与模型", "身份与模型", "身份与模型", "行为与资源", "行为与资源", "行为与资源", "对外与限制", "对外与限制"]);
  expect(sections.find(section => section.id === "capabilities")!.parts).toEqual(["skills", "mcp", "knowledge"]);
  expect(sections.find(section => section.id === "intro")!.parts).toEqual(["intro", "card"]);
  expect(sections.every(section => section.title && section.description && section.footer)).toBe(true);
});

test("studio sections: participants keep their own sections and never see platform or intro", () => {
  expect(studioSections({ operator: false, record: false, attention: false }).map(section => section.id))
    .toEqual(["basic", "model", "instructions", "capabilities", "workspaces", "limits"]);
  const withOwner = studioSections({ operator: false, record: true, attention: true });
  expect(withOwner.map(section => section.id)).toEqual(["basic", "model", "instructions", "capabilities", "workspaces", "record", "attention", "limits"]);
  expect(withOwner.some(section => section.id === "platform")).toBe(false);
  expect(withOwner.some(section => section.id === "intro")).toBe(false);
});
