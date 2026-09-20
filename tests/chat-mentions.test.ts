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

const named: ChatActor[] = [
  { id: "agent:owner:cn", kind: "agent", handle: "研究助手", displayName: "研究助手" },
  { id: "agent:owner:code", kind: "agent", handle: "Code", displayName: "Code" },
  { id: "agent:owner:review", kind: "agent", handle: "Code Reviewer", displayName: "Code Reviewer" },
  { id: "agent:owner:cpp", kind: "agent", handle: "C++", displayName: "C++" },
  { id: "agent:owner:qualified", kind: "agent", handle: "研究助手 (Alice) #2", displayName: "研究助手" },
  { id: "human:reviewer", kind: "human", handle: "Code Researcher", displayName: "Code Researcher" },
];
test("original names support Chinese, spaces, punctuation and qualified duplicates literally", () => {
  expect(mentions.mentionedAgents("请@研究助手 看一下；@Code Reviewer，请复核。@C++: @研究助手 (Alice) #2 再确认", named).map(a => a.id))
    .toEqual([named[0]!.id, named[2]!.id, named[3]!.id, named[4]!.id]);
});
test("longer or ambiguous names never fall back to a shorter Agent name", () => {
  for (const text of ["@研究助手甲", "@Code ReviewerX", "@Code Researcher", "@C+++", "@C++#3", "@研究助手 (Alice) #2suffix"])
    expect(mentions.mentionedAgents(text, named)).toEqual([]);
  expect(mentions.mentionedAgents("@Code review please", named).map(a => a.id)).toEqual([named[1]!.id]);
  expect(mentions.mentionedAgents("@Code", [named[1]!, { ...named[2]!, handle: "Code" }])).toEqual([]);
});
test("original-name mentions do not route quoted code, email addresses or escaped text", () => {
  expect(mentions.mentionedAgents("`@研究助手` ```text\n@Code Reviewer\n``` mail@C++ \\@研究助手", named)).toEqual([]);
});

test("Chinese quotation marks and brackets delimit an original-name mention", () => {
  for (const text of ["（@研究助手）请复核", "【@研究助手】请复核", "「@研究助手」", "《@研究助手》", "『@研究助手』"])
    expect(mentions.mentionedAgents(text, named).map(actor => actor.id)).toEqual([named[0]!.id]);
  expect(mentions.mentionedAgents("name+@Code name%@Code", named)).toEqual([]);
});
