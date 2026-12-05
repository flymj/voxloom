import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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
  test("the README feature table covers the registry and identifies the default features", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.split(/^## Optional features\b.*$/m)[1]?.split(/^## /m)[0] ?? "";
    const documented: string[] = [];
    const defaultOn: string[] = [];
    for (const line of section.split("\n")) {
      const featureCell = /^\| (.+?) \|/.exec(line)?.[1];
      if (featureCell === undefined) continue;
      const names = [...featureCell.matchAll(/`([^`]+)`/g)].map(match => match[1]!);
      documented.push(...names);
      if (featureCell.includes("(default on)")) defaultOn.push(...names);
    }
    expect(documented.sort()).toEqual([...FEATURES].sort());
    expect(defaultOn.sort()).toEqual([...MAIN_LINE].sort());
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

  test("outside a test run the default is the main line: personal memory plus a2a and qca", () => {
    delete process.env["VOXLOOM_FEATURES"];
    process.env["NODE_ENV"] = "production";
    expect(enabledFeatures()).toEqual(["a2a", "group-memory-basic", "outcome-memory", "personal-memory", "qca"]);
    expect(featureEnabled("personal-memory")).toBe(true);
    expect(featureEnabled("group-memory")).toBe(false);
    expect(featureEnabled("a2a")).toBe(true);
    expect(featureEnabled("qca")).toBe(true);
    expect(describeFeatures()).toBe("a2a, group-memory-basic, outcome-memory, personal-memory, qca (source: default)");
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
