import { expect, test } from "bun:test";

import {
  fallbackKnowledgeObservation,
  knowledgeSignalKind,
  parseKnowledgeObservation,
} from "../src/knowledge/conversation-observer.ts";

test("strong team signals are classified without treating advice questions as suggestions", () => {
  expect(knowledgeSignalKind("我建议加入代码能力，并绑定受控工作区")).toBe("suggestion");
  expect(knowledgeSignalKind("UI 会把 mirror 放到默认目录，导致后续 review 找不到内容")).toBe(
    "issue",
  );
  expect(knowledgeSignalKind("最终决定：所有发布都先走灰度环境")).toBe("decision");
  expect(knowledgeSignalKind("问题解决了，原因是服务进程没有继承环境变量")).toBe(
    "solution",
  );
  expect(knowledgeSignalKind("你有什么升级建议吗？")).toBeNull();
  expect(knowledgeSignalKind("大家下午好")).toBeNull();
});

test("runtime observations accept bounded JSON and reject low-confidence or malformed output", () => {
  expect(
    parseKnowledgeObservation(
      '```json\n{"action":"propose","kind":"suggestion","title":"支持旁听沉淀","content":"建议从普通群消息生成待确认候选。","confidence":0.91}\n```',
    ),
  ).toEqual({
    kind: "suggestion",
    title: "支持旁听沉淀",
    content: "建议从普通群消息生成待确认候选。",
    confidence: 0.91,
  });
  expect(
    parseKnowledgeObservation(
      '{"action":"propose","kind":"issue","title":"不确定","content":"可能有问题","confidence":0.4}',
    ),
  ).toBeNull();
  expect(parseKnowledgeObservation("not json")).toBeNull();
});

test("fallback observations preserve a readable bounded conversation window", () => {
  const observation = fallbackKnowledgeObservation("suggestion", [
    {
      messageId: "m1",
      direction: "inbound",
      actorDisplayName: "毛钧",
      text: "我建议机器人可以记下普通群聊",
    },
    {
      messageId: "m2",
      direction: "assistant",
      actorDisplayName: "天才小强",
      text: "收到",
    },
  ]);

  expect(observation.title).toBe("我建议机器人可以记下普通群聊");
  expect(observation.content).toContain("毛钧：我建议机器人可以记下普通群聊");
  expect(observation.content).toContain("天才小强：收到");
  expect(observation.sourceMessageIds).toEqual(["m1", "m2"]);
});
