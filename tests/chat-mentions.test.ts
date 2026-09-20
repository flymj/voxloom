import { expect, test } from "bun:test";
import * as mentions from "../src/chat/mentions.ts";
import type { ChatActor } from "../src/chat/model.ts";
const members: ChatActor[] = [
  { id: "agent:owner:one", kind: "agent", handle: "a1", displayName: "One" },
  { id: "agent:owner:ten", kind: "agent", handle: "a10", displayName: "Ten" },
  { id: "human:person", kind: "human", handle: "person", displayName: "Human" },
  { id: "agent:owner:full", kind: "agent", handle: "agent:owner:full", displayName: "Direct" },
];
test("mentions target only exact room-local Agent handles once and keep mention order", () => {
  expect(mentions.mentionedAgents("@a10 please ask @a1; @a1, @person email@a1 foo@a1 @a10suffix @agent:owner:full！", members).map(a => a.id))
    .toEqual(["agent:owner:ten", "agent:owner:one", "agent:owner:full"]);
});
test("quoted code, escaped mentions and handle prefixes cannot trigger another Agent", () => {
  expect(mentions.mentionedAgents("`@a1` ```text\n@a10\n``` \\@a1 @a1_extra @a1-test @agent:owner:fuller", members)).toEqual([]);
});
test("ordinary punctuation and Chinese prose preserve exact mentions", () => {
  expect(mentions.mentionedAgents("请@a1分析，(@a10) 来复核", members).map(a => a.handle)).toEqual(["a1", "a10"]);
});
