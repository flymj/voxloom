import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkspaceKnowledgeContext } from "../src/knowledge/context.ts";
import {
  decideKnowledgeUse,
  isKnowledgeQuestion,
} from "../src/knowledge/intent.ts";
import { tokenize } from "../src/knowledge/tokenizer.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("classifies greetings as non-questions and factual asks as questions", () => {
  expect(isKnowledgeQuestion("你好啊")).toBe(false);
  expect(isKnowledgeQuestion("在吗？")).toBe(false);
  expect(isKnowledgeQuestion("谢谢")).toBe(false);
  expect(isKnowledgeQuestion("hello")).toBe(false);
  expect(isKnowledgeQuestion("专属颜色是什么")).toBe(true);
  expect(isKnowledgeQuestion("PPU hang 怎么查")).toBe(true);
  expect(isKnowledgeQuestion("介绍一下 LLC 的结构")).toBe(true);
  expect(isKnowledgeQuestion("What is the harvest mask?")).toBe(true);
  expect(isKnowledgeQuestion("你好，专属颜色是什么")).toBe(true);
});

test("searches knowledge only for questions against an installation that has it", () => {
  expect(decideKnowledgeUse({ message: "专属颜色是什么", hasActiveKnowledge: true })).toBe(
    "search",
  );
  expect(decideKnowledgeUse({ message: "专属颜色是什么", hasActiveKnowledge: false })).toBe(
    "skip",
  );
  expect(decideKnowledgeUse({ message: "你好啊", hasActiveKnowledge: true })).toBe("skip");
});

test("workspace context skips retrieval until a question meets active knowledge", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowledge-intent-"));
  roots.push(root);
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
  let searches = 0;
  const context = new WorkspaceKnowledgeContext(() => ({
    search: (query) => {
      searches += 1;
      return {
        queryId: "q1",
        hits: [
          {
            citation: "[K1]",
            sourceKind: "static",
            bundleId: "bundle",
            bundleLabel: "手册",
            buildId: "build",
            bundleRevision: 1,
            segmentId: "seg",
            docId: "doc",
            sectionId: "s",
            sourceLocator: {},
            text: "VoxLoom 当前工作区的专属颜色是琥珀色。",
            score: 1,
          },
        ],
      };
    },
  }));
  try {
    expect(context.build(store, "专属颜色是什么")).toBeNull();
    expect(searches).toBe(0);

    const text = "VoxLoom 当前工作区的专属颜色是琥珀色。";
    store.importStaticBundle(
      {
        bundleId: crypto.randomUUID(),
        label: "手册",
        buildId: "build",
        releaseDigest: "a".repeat(64),
        status: "active",
        revision: 1,
        segmentCount: 1,
        importedAt: 1,
        active: true,
      },
      [
        {
          segmentId: "seg",
          docId: "doc",
          sectionId: "s",
          segmentSet: "section",
          text,
          sourceLocatorJson: "{}",
          contentDigest: "b".repeat(64),
        },
      ],
      tokenize(text).map((term) => ({
        term,
        segmentId: "seg",
        documentFrequency: 1,
      })),
    );

    expect(context.build(store, "你好啊")).toBeNull();
    expect(searches).toBe(0);
    const instruction = context.build(store, "专属颜色是什么");
    expect(instruction).toContain("VoxLoom 当前工作区的专属颜色是琥珀色。");
    expect(instruction).not.toContain("[K1]");
    expect(instruction).not.toContain('"bundle"');
    expect(instruction).not.toContain('"build"');
    expect(searches).toBe(1);
  } finally {
    store.close();
  }
});
