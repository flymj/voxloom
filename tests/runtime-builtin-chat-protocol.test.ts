import { expect, test } from "bun:test";
import { completeBuiltinChat } from "../src/runtime/builtin-chat.ts";

const skills = [{ name: "voxloom-product-guide", description: "Product documentation" }];
const request = (path = "SKILL.md") => JSON.stringify({ voxloom_builtin_read: [{ skill: skills[0]!.name, path }] });

test("an empty document list does not advertise the builtin read protocol", async () => {
  let prompt = "";
  const answer = await completeBuiltinChat({
    systemPrompt: "只根据资料回答", skills: [], cancelled: () => false, onDelta: () => {},
    read: () => { throw new Error("ordinary answers have no documents"); },
    complete: async ({ systemPrompt, onDelta }) => { prompt = systemPrompt; onDelta("答案"); return "答案"; },
  });
  expect(answer).toBe("答案");
  expect(prompt).toBe("只根据资料回答");
  expect(prompt).not.toContain("voxloom_builtin_read");
});

test("ordinary Chat answers stream immediately in a single completion", async () => {
  const deltas: string[] = [];
  let calls = 0;
  const answer = await completeBuiltinChat({ systemPrompt: "Agent", skills,
    read: () => { throw new Error("ordinary answers must not read documentation"); },
    cancelled: () => false, onDelta: delta => { deltas.push(delta); },
    complete: async ({ round, onDelta, systemPrompt }) => {
      calls++;
      expect(round).toBe(0);
      expect(systemPrompt).toContain("no tools, MCP, filesystem access");
      onDelta("你好");
      expect(deltas).toEqual(["你好"]);
      onDelta("世界");
      return "你好世界";
    },
  });
  expect(answer).toBe("你好世界");
  expect(deltas).toEqual(["你好", "世界"]);
  expect(calls).toBe(1);
});

test("ordinary JSON preserves the original streamed chunks after its ambiguous prefix", async () => {
  const parts = ["{", '"answer"', ':"ok"}'];
  const deltas: string[] = [];
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, read: () => null, cancelled: () => false,
    onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta }) => {
      for (const part of parts) onDelta(part);
      return parts.join("");
    } })).toBe(parts.join(""));
  expect(deltas).toEqual(parts);
});

test("split document requests are silent and documents appear only in a follow-up completion", async () => {
  const deltas: string[] = [];
  const reads: string[] = [];
  const prompts: string[] = [];
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
    read: (name, path) => { reads.push(`${name}/${path}`); return "immutable embedded content"; },
    onDelta: delta => { deltas.push(delta); }, complete: async ({ round, onDelta, systemPrompt }) => {
      prompts.push(systemPrompt);
      if (round === 0) {
        const text = request();
        for (const character of text) onDelta(character);
        expect(deltas).toEqual([]);
        return text;
      }
      expect(systemPrompt).toContain("immutable embedded content");
      onDelta("读完后的答案");
      return "读完后的答案";
    } })).toBe("读完后的答案");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain("immutable embedded content");
  expect(reads).toEqual(["voxloom-product-guide/SKILL.md"]);
  expect(deltas).toEqual(["读完后的答案"]);
});

for (const fence of ["```json", "```", "```JSON", "~~~json", "````json"]) {
  test(`internal request inside ${fence} fence stays silent and loads its embedded document`, async () => {
    let calls = 0;
    let reads = 0;
    const deltas: string[] = [];
    const closing = fence.startsWith("~") ? "~~~" : fence.match(/^`+/u)![0];
    const text = `${fence}\n${request()}\n${closing}`;
    expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
      read: () => { reads++; return "embedded fenced document"; },
      onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta, systemPrompt }) => {
        calls++;
        if (calls === 1) {
          for (const character of text) onDelta(character);
          expect(deltas).toEqual([]);
          return text;
        }
        expect(systemPrompt).toContain("embedded fenced document");
        onDelta("说明已读取"); return "说明已读取";
      } })).toBe("说明已读取");
    expect(calls).toBe(2);
    expect(reads).toBe(1);
    expect(deltas).toEqual(["说明已读取"]);
  });
}

for (const text of ['{"voxloom_', ' \n{ "voxloom_builtin_re', '```json\n{"voxloom_', '```\n{"voxloom_builtin_read']) {
  test(`truncated reserved protocol prefix stays silent: ${JSON.stringify(text)}`, async () => {
    let calls = 0;
    const deltas: string[] = [];
    expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
      read: () => { throw new Error("truncated request must not read"); },
      onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta, systemPrompt }) => {
        calls++;
        if (calls === 1) { onDelta(text); return text; }
        expect(systemPrompt).toContain("The requested builtin document is unavailable.");
        onDelta("请重新描述问题"); return "请重新描述问题";
      } })).toBe("请重新描述问题");
    expect(calls).toBe(2);
    expect(deltas).toEqual(["请重新描述问题"]);
  });
}

for (const text of ["{", '{"answer', '{"vox', '```json\n{']) {
  test(`short ordinary JSON prefix remains user output: ${JSON.stringify(text)}`, async () => {
    const deltas: string[] = [];
    let calls = 0;
    expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false, read: () => null,
      onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta }) => {
        calls++; onDelta(text); return text;
      } })).toBe(text);
    expect(calls).toBe(1);
    expect(deltas).toEqual([text]);
  });
}

for (const parts of [
  ["`", "``json", "\n", '{"answer":', '"ok"}', "\n```"],
  ["```", "\n", "const answer = 1;", "\n```"],
  ["```typ", "escript", "\nconst answer = 1;\n```"],
]) {
  test(`ordinary fenced code preserves its streamed chunks: ${parts.join("")}`, async () => {
    const deltas: string[] = [];
    let calls = 0;
    expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
      read: () => { throw new Error("ordinary code must not read documents"); },
      onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta }) => {
        calls++;
        for (const part of parts) onDelta(part);
        return parts.join("");
      } })).toBe(parts.join(""));
    expect(calls).toBe(1);
    expect(deltas).toEqual(parts);
  });
}

const invalidRequests = [
  JSON.stringify({ voxloom_builtin_read: [{ skill: "user-private-skill", path: "SKILL.md" }] }),
  request("../settings.json"), request("/private/settings.json"), request("references/../../settings.json"),
  request("references\\settings.json"), request("https://private.invalid/settings"), request("%2e%2e/settings.json"),
  JSON.stringify({ voxloom_builtin_read: [], extra: "ignored?" }),
  JSON.stringify({ voxloom_builtin_read: [{ skill: skills[0]!.name, path: "SKILL.md", command: "touch file" }] }),
  JSON.stringify({ voxloom_builtin_read: [] }),
  JSON.stringify({ voxloom_builtin_read: Array.from({ length: 5 }, () => ({ skill: skills[0]!.name })) }),
  '{"voxloom_builtin_read":',
  `${request()}${" ".repeat(8_192)}`,
  `\`\`\`json\n${request()}`,
  `\`\`\`json\n${request()}\n\`\`\` trailing content`,
  `\`\`\`json\n${request("../settings.json")}\n\`\`\``,
];
for (const [index, text] of invalidRequests.entries()) {
  test(`invalid builtin request ${index + 1} is bounded, silent, and never reaches a reader`, async () => {
    let calls = 0;
    const deltas: string[] = [];
    expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
      read: () => { throw new Error("invalid request reached document reader"); },
      onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta, systemPrompt }) => {
        calls++;
        if (calls === 1) { onDelta(text); return text; }
        expect(systemPrompt).toContain("The requested builtin document is unavailable.");
        expect(systemPrompt).not.toContain("private/settings.json");
        expect(systemPrompt).not.toContain("user-private-skill");
        onDelta("可用信息有限"); return "可用信息有限";
      } })).toBe("可用信息有限");
    expect(calls).toBe(2);
    expect(deltas).toEqual(["可用信息有限"]);
  });
}

test("unlisted embedded resource gets a neutral response without exposing reader details", async () => {
  let calls = 0;
  const deltas: string[] = [];
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
    read: () => null, onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta, systemPrompt }) => {
      calls++;
      if (calls === 1) { onDelta(request("references/not-embedded.md")); return request("references/not-embedded.md"); }
      expect(systemPrompt).toContain("The requested builtin document is unavailable.");
      expect(systemPrompt).not.toContain("not-embedded.md");
      return "没有该说明";
    } })).toBe("没有该说明");
  expect(deltas).toEqual(["没有该说明"]);
});

test("four allowlisted documents can be loaded in one round", async () => {
  const paths: (string | undefined)[] = [];
  let calls = 0;
  const text = JSON.stringify({ voxloom_builtin_read: Array.from({ length: 4 }, (_, i) => ({
    skill: skills[0]!.name, ...(i === 0 ? {} : { path: `references/${i}.md` }),
  })) });
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false, onDelta: () => {},
    read: (_name, path) => { paths.push(path); return `content-${path ?? "SKILL.md"}`; },
    complete: async ({ systemPrompt }) => {
      calls++;
      if (calls === 1) return text;
      for (const path of ["SKILL.md", "references/1.md", "references/2.md", "references/3.md"])
        expect(systemPrompt).toContain(`content-${path}`);
      return "四份说明已读取";
    } })).toBe("四份说明已读取");
  expect(paths).toEqual([undefined, "references/1.md", "references/2.md", "references/3.md"]);
  expect(calls).toBe(2);
});

test("two document load rounds are the limit even when the model keeps requesting", async () => {
  let calls = 0;
  let reads = 0;
  const deltas: string[] = [];
  const answer = await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
    read: () => { reads++; return "embedded content"; }, onDelta: delta => { deltas.push(delta); },
    complete: async ({ onDelta }) => { calls++; onDelta(request()); return request(); },
  });
  expect(calls).toBe(3);
  expect(reads).toBe(2);
  expect(answer).toBeTruthy();
  expect(answer).not.toContain("voxloom_builtin_read");
  expect(deltas).toEqual([answer!]);
});

test("cancellation while a document request completes prevents reads, follow-ups and answer deltas", async () => {
  let cancelled = false;
  let calls = 0;
  const deltas: string[] = [];
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => cancelled,
    read: () => { throw new Error("cancelled request reached document reader"); },
    onDelta: delta => { deltas.push(delta); }, complete: async ({ onDelta }) => {
      calls++; onDelta(request()); cancelled = true; return request();
    } })).toBeNull();
  expect(calls).toBe(1);
  expect(deltas).toEqual([]);
});

test("an overlong ambiguous prefix is suppressed with a bounded failure", async () => {
  let calls = 0;
  const deltas: string[] = [];
  expect(await completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
    read: () => { throw new Error("oversized prefix must not read"); }, onDelta: delta => { deltas.push(delta); },
    complete: async ({ onDelta, systemPrompt }) => {
      calls++;
      if (calls === 1) { const text = " ".repeat(9_000) + request(); onDelta(text); return text; }
      expect(systemPrompt).toContain("The requested builtin document is unavailable.");
      return "请重试";
    } })).toBe("请重试");
  expect(deltas).toEqual(["请重试"]);
});

test.each(["predicate", "signal"] as const)("completion rejection after trusted %s cancellation returns null after settlement", async (kind) => {
  let cancelled = false;
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deltas: string[] = [];
  let settled = false;
  const result = completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => cancelled,
    signal: controller.signal, read: () => null, onDelta: delta => { deltas.push(delta); },
    complete: async ({ onDelta }) => {
      entered.resolve(); await release.promise;
      onDelta("late output"); throw new Error("provider cancelled");
    },
  }).finally(() => { settled = true; });
  await entered.promise;
  if (kind === "predicate") cancelled = true; else controller.abort();
  await Promise.resolve();
  expect(settled).toBe(false);
  release.resolve();
  expect(await result).toBeNull();
  expect(deltas).toEqual([]);
});

test("ordinary provider errors still reject Chat completion", async () => {
  const error = new Error("provider failure");
  await expect(completeBuiltinChat({ systemPrompt: "Agent", skills, cancelled: () => false,
    signal: new AbortController().signal, read: () => null, onDelta: () => {},
    complete: async () => { throw error; },
  })).rejects.toBe(error);
});

test("QA lane: the escalation marker is held back from the stream and handed to the escalate hook", async () => {
  const deltas: string[] = [];
  const reasons: string[] = [];
  const answer = await completeBuiltinChat({
    systemPrompt: "qa", skills: [], cancelled: () => false, onDelta: (delta) => deltas.push(delta), read: () => null,
    complete: async ({ onDelta }) => { for (const part of ['{"voxloom_', 'escalate":"需要', '修改文件"}']) onDelta(part); return '{"voxloom_escalate":"需要修改文件"}'; },
    escalate: (value) => { reasons.push(value); },
  });
  expect(answer).toBeNull();
  expect(reasons).toEqual(["需要修改文件"]);
  expect(deltas).toEqual([]);
  // A fenced marker is still a marker; an ordinary JSON answer is not.
  await completeBuiltinChat({
    systemPrompt: "qa", skills: [], cancelled: () => false, onDelta: () => {}, read: () => null,
    complete: async () => '```json\n{"voxloom_escalate":"要联网"}\n```', escalate: (value) => { reasons.push(value); },
  });
  expect(reasons).toEqual(["需要修改文件", "要联网"]);
  const plain: string[] = [];
  const ordinary = await completeBuiltinChat({
    systemPrompt: "qa", skills: [], cancelled: () => false, onDelta: (delta) => plain.push(delta), read: () => null,
    complete: async ({ onDelta }) => { onDelta('{"total": 3}'); return '{"total": 3}'; }, escalate: () => { throw new Error("must not escalate"); },
  });
  expect(ordinary).toBe('{"total": 3}');
  expect(plain).toEqual(['{"total": 3}']);
});

test("without an escalate hook the marker is an invalid document request and the model is asked again", async () => {
  const prompts: string[] = [];
  let round = 0;
  const answer = await completeBuiltinChat({
    systemPrompt: "chat", skills: [], cancelled: () => false, onDelta: () => {}, read: () => null,
    complete: async ({ systemPrompt }) => { prompts.push(systemPrompt); return round++ === 0 ? '{"voxloom_escalate":"x"}' : "答案"; },
  });
  expect(answer).toBe("答案");
  expect(prompts[1]).toContain("voxloom_builtin_read_result");
});
