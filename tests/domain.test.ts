import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { parseKbRef } from "../src/knowledge/kb-ref.ts";

import {
  agentCreateSchema,
  channelEventSchema,
  DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
  DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID,
  effectiveCodingCardTemplateId,
  effectiveStreamingCardTemplateId,
  externalConversationKey,
  inboundAttachmentMarkers,
} from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";

describe("a2a agent kind", () => {
  const base = { displayName: "R", modelId: "a2a:remote", capabilityPacks: ["assistant"], kind: "a2a" };
  test("requires an https (or loopback http) card URL and refuses other identities", () => {
    const ok = (extra: object) => agentCreateSchema.safeParse({ ...base, ...extra }).success;
    expect(ok({ a2aCardUrl: "https://a.example.com/card.json" })).toBe(true);
    expect(ok({ a2aCardUrl: "http://localhost:8080/card.json" })).toBe(true);
    expect(ok({ a2aCardUrl: "http://127.0.0.1/card.json" })).toBe(true);
    expect(ok({ a2aCardUrl: "http://a.example.com/card.json" })).toBe(false);
    expect(ok({ a2aCardUrl: "ftp://a.example.com/x" })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ a2aCardUrl: "https://a.example.com/c", qcaAgentId: "agent_x" })).toBe(false);
    expect(ok({ a2aCardUrl: "https://a.example.com/c", thinkingEffort: "high" })).toBe(false);
    expect(ok({ a2aCardUrl: "https://a.example.com/c", skills: [{ name: "x", digest: "a".repeat(64) }] })).toBe(false);
    expect(ok({ a2aCardUrl: "https://a.example.com/c", a2aAuth: "basic" })).toBe(false);
  });
  test("an a2a Agent must carry the a2a:remote model sentinel", () => {
    const card = { a2aCardUrl: "https://a.example.com/card.json" };
    expect(agentCreateSchema.safeParse({ ...base, ...card, modelId: "fixture:model" }).success).toBe(false);
    expect(agentCreateSchema.safeParse({ ...base, ...card, modelId: "qca:remote" }).success).toBe(false);
    const issue = agentCreateSchema.safeParse({ ...base, ...card, modelId: "x" });
    expect(!issue.success && issue.error.issues.some(item => item.path[0] === "modelId")).toBe(true);
  });
  test("only a local Agent may be published over A2A", () => {
    expect(agentCreateSchema.safeParse({ displayName: "L", modelId: "m", a2aPublished: true }).success).toBe(true);
    expect(agentCreateSchema.parse({ displayName: "L", modelId: "m" }).a2aPublished).toBe(false);
    expect(agentCreateSchema.safeParse({ ...base, a2aCardUrl: "https://a.example.com/c", a2aPublished: true }).success).toBe(false);
    expect(agentCreateSchema.safeParse({ displayName: "Q", modelId: "m", kind: "qca", qcaAgentId: "agent_x", qcaEnvironmentId: "env_x", a2aPublished: true }).success).toBe(false);
  });
  test("local and qca agents must not carry A2A settings", () => {
    expect(agentCreateSchema.safeParse({ displayName: "L", modelId: "m", a2aCardUrl: "https://a.example.com/c" }).success).toBe(false);
    expect(agentCreateSchema.safeParse({ displayName: "L", modelId: "m", a2aAuth: "bearer" }).success).toBe(false);
    expect(agentCreateSchema.safeParse({ displayName: "L", modelId: "m", a2aSkills: ["s"] }).success).toBe(false);
    expect(agentCreateSchema.safeParse({ displayName: "L", modelId: "m" }).success).toBe(true);
  });
});

describe("domain boundary", () => {
  test("resolves every persistent path below the selected data directory", () => {
    const paths = resolvePaths("/tmp/voxloom-domain-test");

    expect(paths.registryDb).toBe(join(paths.root, "registry.sqlite"));
    expect(paths.credentialsFile).toBe(join(paths.root, "credentials.json"));
    expect(paths.runtimeDataDir).toBe(join(paths.root, "runtime"));
    expect(paths.workspacesDir).toBe(join(paths.root, "workspaces"));
  });

  test("defaults a new Agent to assistant-only with unbounded limits", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Helper",
        instructions: "Answer briefly.",
        modelId: "openai:gpt-5",
      }),
    ).toMatchObject({
      capabilityPacks: ["assistant"],
      skills: [],
      codingExecutionMode: "background",
      limits: {
        maxConcurrentTasks: null,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: null,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: null,
      },
    });
  });

  test("defaults Agent thinking effort and accepts only supported local overrides", () => {
    const base = { displayName: "Helper", modelId: "openai:gpt-5" };
    expect(agentCreateSchema.parse(base).thinkingEffort).toBeNull();
    for (const thinkingEffort of ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const) {
      expect(agentCreateSchema.parse({ ...base, thinkingEffort }).thinkingEffort).toBe(thinkingEffort);
    }
    for (const thinkingEffort of ["default", "extreme", "HIGH", "", 1]) {
      expect(() => agentCreateSchema.parse({ ...base, thinkingEffort })).toThrow();
    }
    expect(() => agentCreateSchema.parse({
      ...base,
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      thinkingEffort: "high",
    })).toThrow(/thinking/i);
  });

  test("accepts canonical immutable Skill references and rejects ambiguous references", () => {
    const base = {
      displayName: "Helper",
      instructions: "Answer briefly.",
      modelId: "openai:gpt-5",
    };
    const digest = "a".repeat(64);
    expect(agentCreateSchema.parse({
      ...base,
      skills: [{ name: "release-notes", digest }],
    }).skills).toEqual([{ name: "release-notes", digest }]);

    for (const skills of [
      [{ name: "Release-Notes", digest }],
      [{ name: "../release-notes", digest }],
      [{ name: "release-notes", digest: "A".repeat(64) }],
      [{ name: "release-notes", digest }, { name: "release-notes", digest }],
    ]) {
      expect(() => agentCreateSchema.parse({ ...base, skills })).toThrow();
    }

    const maximumSelection = Array.from({ length: 64 }, (_, index) => ({
      name: `skill-${index}`,
      digest,
    }));
    expect(agentCreateSchema.parse({ ...base, skills: maximumSelection }).skills).toHaveLength(64);
    expect(() => agentCreateSchema.parse({
      ...base,
      skills: [...maximumSelection, { name: "skill-64", digest }],
    })).toThrow(/64|too_big/i);
  });

  test("accepts foreground as an explicit Agent coding execution mode", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Attached builder",
        modelId: "openai:gpt-5",
        capabilityPacks: ["assistant", "coding"],
        codingExecutionMode: "foreground",
      }),
    ).toMatchObject({ codingExecutionMode: "foreground" });

    expect(() =>
      agentCreateSchema.parse({
        displayName: "Invalid builder",
        modelId: "openai:gpt-5",
        codingExecutionMode: "sometimes",
      }),
    ).toThrow();
  });

  test("defaults per-Agent path disclosure to closed and rejects a non-boolean", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Helper",
        modelId: "openai:gpt-5",
      }),
    ).toMatchObject({ discloseKnowledgeSources: false, discloseCodePaths: false });

    expect(
      agentCreateSchema.parse({
        displayName: "Open book",
        modelId: "openai:gpt-5",
        capabilityPacks: ["assistant", "coding"],
        discloseKnowledgeSources: true,
        discloseCodePaths: true,
      }),
    ).toMatchObject({ discloseKnowledgeSources: true, discloseCodePaths: true });

    expect(() =>
      agentCreateSchema.parse({
        displayName: "Helper",
        modelId: "openai:gpt-5",
        discloseCodePaths: "yes",
      }),
    ).toThrow();
  });

  test("defaults new Agent behavior while preserving an explicit override", () => {
    const defaulted = agentCreateSchema.parse({
      displayName: "Helper",
      modelId: "openai:gpt-5",
    });
    expect(defaulted.instructions).toContain("直接、自然地回答用户的问题");
    expect(defaulted.instructions).toContain("不要提及知识库");
    expect(defaulted.knowloomKbs).toEqual([]);
    expect(
      agentCreateSchema.parse({
        displayName: "Helper",
        modelId: "openai:gpt-5",
        knowloomKb: "kb_cuda",
      }).knowloomKbs,
    ).toEqual(["kb_cuda"]);
    expect(
      agentCreateSchema.parse({
        displayName: "Helper",
        modelId: "openai:gpt-5",
        knowloomKbs: ["kb_cuda", "kb_semi"],
      }).knowloomKbs,
    ).toEqual(["kb_cuda", "kb_semi"]);

    const customized = agentCreateSchema.parse({
      displayName: "Specialist",
      modelId: "openai:gpt-5",
      instructions: "只回答 Rivet 相关问题。",
    });
    expect(customized.instructions).toBe("只回答 Rivet 相关问题。");
  });

  test("accepts assistant and coding as an explicit unique capability set", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Builder",
        instructions: "Help the group.",
        modelId: "openai:gpt-5",
        capabilityPacks: ["assistant", "coding"],
        limits: {
          maxConcurrentTasks: 4,
          maxChildAgentsPerTask: null,
          maxTaskRuntimeSeconds: 900,
          maxChildRuntimeSeconds: null,
          maxToolCallsPerTask: 200,
        },
      }),
    ).toMatchObject({
      capabilityPacks: ["assistant", "coding"],
      limits: {
        maxConcurrentTasks: 4,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: 900,
        maxChildRuntimeSeconds: null,
        maxToolCallsPerTask: 200,
      },
    });
  });

  test("defaults coding execution to background and validates foreground mode", () => {
    const base = {
      displayName: "Builder",
      instructions: "Help the group.",
      modelId: "openai:gpt-5",
      capabilityPacks: ["assistant", "coding"],
    } as const;

    expect(agentCreateSchema.parse(base).codingExecutionMode).toBe("background");
    expect(
      agentCreateSchema.parse({
        ...base,
        codingExecutionMode: "foreground",
      }).codingExecutionMode,
    ).toBe("foreground");
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        codingExecutionMode: "later",
      }),
    ).toThrow();
  });

  test("rejects empty, duplicate, unknown, and invalid Agent authority", () => {
    const base = {
      displayName: "Builder",
      instructions: "Help the group.",
      modelId: "openai:gpt-5",
    };
    expect(() => agentCreateSchema.parse({ ...base, capabilityPacks: [] })).toThrow();
    expect(() =>
      agentCreateSchema.parse({ ...base, capabilityPacks: ["coding", "coding"] }),
    ).toThrow();
    expect(() =>
      agentCreateSchema.parse({ ...base, capabilityPacks: ["assistant", "deploy"] }),
    ).toThrow();
    for (const invalid of [0, -1, 1.5]) {
      expect(() =>
        agentCreateSchema.parse({
          ...base,
          limits: { maxConcurrentTasks: invalid },
        }),
      ).toThrow();
    }
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        limits: { unreviewedLimit: 1 },
      }),
    ).toThrow();
  });

  test("defaults an Agent to local kind with no remote identity", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Helper",
        instructions: "Answer briefly.",
        modelId: "openai:gpt-5",
      }),
    ).toMatchObject({ kind: "local", qcaAgentId: "", qcaEnvironmentId: "" });
  });

  test("accepts a qca Agent carrying well-formed platform identifiers", () => {
    expect(
      agentCreateSchema.parse({
        displayName: "Remote specialist",
        instructions: "Displayed on the roster only.",
        modelId: "qca:remote",
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      }),
    ).toMatchObject({
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });
  });

  test("rejects local Skill selection on a remote qca Agent", () => {
    expect(() => agentCreateSchema.parse({
      displayName: "Remote specialist",
      instructions: "Displayed on the roster only.",
      modelId: "qca:remote",
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      skills: [{ name: "release-notes", digest: "a".repeat(64) }],
    })).toThrow(/qca.*Skill/i);
  });

  test("rejects a qca Agent with missing or malformed platform identifiers", () => {
    const base = {
      displayName: "Remote specialist",
      instructions: "Displayed on the roster only.",
      modelId: "qca:remote",
      kind: "qca",
    };
    expect(() => agentCreateSchema.parse(base)).toThrow();
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        qcaAgentId: "bogus",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      }),
    ).toThrow();
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "environment",
      }),
    ).toThrow();
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        qcaAgentId: `agent_${"a".repeat(121)}`,
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      }),
    ).toThrow();
  });

  test("rejects remote identifiers on a local Agent", () => {
    const base = {
      displayName: "Helper",
      instructions: "Answer briefly.",
      modelId: "openai:gpt-5",
    };
    expect(() =>
      agentCreateSchema.parse({ ...base, qcaAgentId: "agent_00o8tennlspa8gg24bn9" }),
    ).toThrow();
    expect(() =>
      agentCreateSchema.parse({
        ...base,
        kind: "local",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      }),
    ).toThrow();
  });

  test("requires a verified boolean mention", () => {
    expect(() =>
      channelEventSchema.parse({
        provider: "dingtalk",
        connectionId: crypto.randomUUID(),
        transportEventId: "msg-1",
        conversationId: "cid-1",
        conversationKind: "group",
        senderId: "user-1",
        mentioned: "true",
        messageType: "text",
        text: "hello",
        occurredAt: 1,
        receivedAt: 2,
      }),
    ).toThrow();
  });

  test("builds an unambiguous external key", () => {
    expect(externalConversationKey("dingtalk", "conn-1", "cid-1")).toBe(
      "dingtalk\u0000conn-1\u0000cid-1",
    );
  });
});

describe("card template resolution", () => {
  test("falls back to the built-in DingTalk templates for empty or blank config", () => {
    expect(
      effectiveStreamingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: null,
      }),
    ).toBe(DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID);
    expect(
      effectiveStreamingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: "   ",
      }),
    ).toBe(DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID);
    expect(
      effectiveCodingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: null,
        codingCardTemplateId: null,
      }),
    ).toBe(DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID);
  });

  test("prefers configured templates and trims them", () => {
    expect(
      effectiveStreamingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: " qa.schema ",
      }),
    ).toBe("qa.schema");
    expect(
      effectiveCodingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: "qa.schema",
        codingCardTemplateId: " coding.schema ",
      }),
    ).toBe("coding.schema");
    expect(
      effectiveCodingCardTemplateId({
        provider: "dingtalk",
        streamingCardTemplateId: "qa.schema",
        codingCardTemplateId: null,
      }),
    ).toBe("qa.schema");
  });

  test("treats blank templates as missing for other providers", () => {
    expect(
      effectiveStreamingCardTemplateId({
        provider: "feishu",
        streamingCardTemplateId: "  ",
      }),
    ).toBe(null);
    expect(
      effectiveCodingCardTemplateId({
        provider: "feishu",
        streamingCardTemplateId: "cardkit",
        codingCardTemplateId: " ",
      }),
    ).toBe("cardkit");
    expect(
      effectiveStreamingCardTemplateId({
        provider: "feishu",
        streamingCardTemplateId: " feishu.tpl ",
      }),
    ).toBe("feishu.tpl");
    expect(
      effectiveCodingCardTemplateId({
        provider: "feishu",
        streamingCardTemplateId: null,
        codingCardTemplateId: null,
      }),
    ).toBe(null);
  });
});

test("inbound attachment markers number images and files separately", () => {
  expect(inboundAttachmentMarkers([
    { kind: "image", filename: "" },
    { kind: "file", filename: "report.pdf" },
    { kind: "image", filename: "" },
    { kind: "file", filename: "a\nb.pdf" },
  ])).toBe("[图片 1]\n[文件 1] report.pdf\n[图片 2]\n[文件 2] a b.pdf");
  expect(inboundAttachmentMarkers([{ kind: "file", filename: "  " }])).toBe("[文件 1]");
});

describe("KnowLoom KB reference grammar", () => {
  const parse = (knowloomKbs: string[]) => agentCreateSchema.safeParse({ displayName: "H", modelId: "m:x", knowloomKbs });
  test("accepts bare ids and p:/u: source refs", () => {
    expect(parse(["kb_1", "p:eng-docs/kb_0123", "u:mine/KB-2"]).success).toBe(true);
  });
  test("rejects anything else", () => {
    // Legacy names/paths remain accepted (stored Agents must keep loading); only malformed p:/u: refs are rejected.
    expect(parse(["团队资料/服务 A", "./configured/知识", "x:eng/kb", "self/kb"]).success).toBe(true);
    for (const bad of ["", "p:eng-docs", "p:Eng/kb", "p:eng/", "p:/kb", "p:eng/kb/extra", "p:eng/-kb", "u:a_b/kb", `p:${"a".repeat(65)}/kb`]) {
      expect(parse([bad]).success).toBe(false);
    }
  });
  test("parseKbRef returns source and bare id", () => {
    expect(parseKbRef("kb_a")).toEqual({ sourceId: "self", kbId: "kb_a" });
    expect(parseKbRef("p:eng/kb_a")).toEqual({ sourceId: "p:eng", kbId: "kb_a" });
    expect(parseKbRef("u:mine/kb_a")).toEqual({ sourceId: "u:mine", kbId: "kb_a" });
    expect(parseKbRef("x/kb_a")).toBeNull();
  });
});
