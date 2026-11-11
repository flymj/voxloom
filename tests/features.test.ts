import { afterEach, describe, expect, test } from "bun:test";

import {
  ALL,
  FEATURES,
  MAIN_LINE,
  describeFeatures,
  enabledFeatures,
  featureEnabled,
  parseFeatures,
  providerEnabled,
  withFeatures,
} from "../src/config/features.ts";

const original = process.env["VOXLOOM_FEATURES"];
const originalNodeEnv = process.env["NODE_ENV"];
afterEach(() => {
  if (original === undefined) delete process.env["VOXLOOM_FEATURES"];
  else process.env["VOXLOOM_FEATURES"] = original;
  if (originalNodeEnv === undefined) delete process.env["NODE_ENV"];
  else process.env["NODE_ENV"] = originalNodeEnv;
});

describe("feature registry", () => {
  test("lists the sixteen optional features and the personal-memory main line", () => {
    expect(FEATURES).toHaveLength(17);
    expect(FEATURES).toContain("coding-pipeline");
    expect(FEATURES).toContain("group-memory");
    expect(FEATURES).toContain("personal-memory");
    expect(FEATURES).toContain("outcome-memory");
    expect(FEATURES).toContain("task-connector");
    expect(FEATURES).toContain("group-memory-basic");
    expect(MAIN_LINE).toEqual(["personal-memory", "outcome-memory", "group-memory-basic"]);
    expect([...ALL].sort()).toEqual([...FEATURES].sort());
  });

  test("parses all, empty, lists and rejects unknown names", () => {
    expect(parseFeatures("all")).toEqual([...ALL]);
    expect(parseFeatures("")).toEqual([]);
    expect(parseFeatures(" a2a , qca,a2a ")).toEqual(["a2a", "qca"]);
    expect(parseFeatures("teams,all")).toEqual([...ALL]);
    expect(() => parseFeatures("a2a,nope")).toThrow("unknown feature");
  });

  test("bun test defaults to every feature", () => {
    delete process.env["VOXLOOM_FEATURES"];
    expect(process.env["NODE_ENV"]).toBe("test");
    expect(enabledFeatures()).toEqual([...ALL].sort());
    expect(describeFeatures()).toContain("test-default");
  });

  test("outside a test run the default is the main line, personal memory included", () => {
    delete process.env["VOXLOOM_FEATURES"];
    process.env["NODE_ENV"] = "production";
    expect(enabledFeatures()).toEqual(["group-memory-basic", "outcome-memory", "personal-memory"]);
    expect(featureEnabled("personal-memory")).toBe(true);
    expect(featureEnabled("group-memory")).toBe(false);
    expect(featureEnabled("a2a")).toBe(false);
    expect(describeFeatures()).toBe("group-memory-basic, outcome-memory, personal-memory (source: default)");
  });

  test("full group-memory implies group-memory-basic", () => {
    withFeatures(["group-memory"], () => {
      expect(featureEnabled("group-memory-basic")).toBe(true);
      expect(enabledFeatures()).toContain("group-memory-basic");
    });
    withFeatures(["group-memory-basic"], () => expect(featureEnabled("group-memory")).toBe(false));
  });

  test("the environment overrides the default, and an empty value means none", () => {
    process.env["VOXLOOM_FEATURES"] = "qca,routines";
    expect(enabledFeatures()).toEqual(["qca", "routines"]);
    expect(describeFeatures()).toBe("qca, routines (source: env)");
    process.env["VOXLOOM_FEATURES"] = "";
    expect(enabledFeatures()).toEqual([]);
    process.env["VOXLOOM_FEATURES"] = "all";
    expect(featureEnabled("channel:board")).toBe(true);
  });

  test("withFeatures wins over the environment and restores afterwards, sync and async", async () => {
    process.env["VOXLOOM_FEATURES"] = "all";
    withFeatures([], () => expect(enabledFeatures()).toEqual([]));
    expect(featureEnabled("a2a")).toBe(true);
    await withFeatures(["teams"], async () => {
      await Promise.resolve();
      expect(enabledFeatures()).toEqual(["teams"]);
    });
    expect(featureEnabled("a2a")).toBe(true);
  });

  test("providers map onto channel features; dingtalk and workbench are always on", () => {
    withFeatures([], () => {
      expect(providerEnabled("dingtalk")).toBe(true);
      expect(providerEnabled("workbench")).toBe(true);
      for (const provider of ["feishu", "pzone", "chat", "board"]) expect(providerEnabled(provider)).toBe(false);
    });
    withFeatures(["channel:feishu"], () => expect(providerEnabled("feishu")).toBe(true));
  });
});
