import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  listPersonalActions, preparePersonalAction,
  type PersonalActionDescriptor, type PreparedPersonalAction,
} from "../src/accounts/personal-tools/actions.ts";
import type { PersonalActionId } from "../src/accounts/personal-tools/model.ts";

const cases: Array<{
  actionId: PersonalActionId;
  args: Record<string, unknown>;
  provider: PreparedPersonalAction["provider"];
  executable: PreparedPersonalAction["executable"];
  effect: PreparedPersonalAction["effect"];
  argv: string[];
}> = [
  { actionId: "a1.workitem.get", args: { id: "Work_42-Ab" }, provider: "a1", executable: "a1", effect: "read",
    argv: ["project", "workitem", "get", "Work_42-Ab", "-f", "json"] },
  { actionId: "a1.ci.run.get", args: { runId: "Run_42-Ab", repository: "Group/sub_group/Project.git" },
    provider: "a1", executable: "a1", effect: "read",
    argv: ["ci", "run", "get", "Run_42-Ab", "--repo", "Group/sub_group/Project.git", "-f", "json"] },
  { actionId: "acode.project.get", args: { repository: "Group/Project" }, provider: "a1", executable: "acode", effect: "read",
    argv: ["--json", "project", "get", "Group/Project"] },
  { actionId: "dws.doc.search", args: { query: "release notes", limit: 7 }, provider: "dws", executable: "dws", effect: "read",
    argv: ["doc", "+search", "--query=release notes", "--limit", "7", "-f", "json"] },
  { actionId: "dws.doc.fetch", args: { node: "Ab_C-42" }, provider: "dws", executable: "dws", effect: "read",
    argv: ["doc", "+fetch", "--node=Ab_C-42", "-f", "json"] },
  { actionId: "dws.chat.messages", args: { group: "cidAbC42==", start: "2026-10-04T09:00:00+08:00", end: "2026-10-04T10:00:00+08:00", limit: 50 },
    provider: "dws", executable: "dws", effect: "read",
    argv: ["chat", "+chat-messages", "--group", "cidAbC42==", "--start", "2026-10-04T09:00:00+08:00", "--end", "2026-10-04T10:00:00+08:00",
      "--order", "asc", "--page-all", "--page-limit", "3", "--max-items", "50", "--format", "json"] },
  { actionId: "dws.todo.self.create", args: { title: "Review release", dueAt: "2026-10-04T09:30:00+08:00" },
    provider: "dws", executable: "dws", effect: "write",
    argv: ["todo", "+remind", "--task=Review release", "--at=2026-10-04T09:30:00+08:00", "-f", "json"] },
];

function denied(actionId: unknown, args: unknown) {
  expect(() => preparePersonalAction(actionId, args)).toThrow(TypeError);
}
function descriptor(actionId: PersonalActionId): PersonalActionDescriptor {
  const found = listPersonalActions().find((item) => item.actionId === actionId);
  expect(found).toBeDefined();
  return found!;
}
function digest(args: Record<string, unknown>): string {
  const entries = Object.keys(args).sort().map((key) => [key, args[key]]);
  return createHash("sha256").update(JSON.stringify(Object.fromEntries(entries))).digest("hex");
}

describe("personal action catalog and command contracts", () => {
  test("exposes exactly the seven business-only descriptors and required capabilities", () => {
    const catalog = listPersonalActions();
    expect(catalog.map((item) => item.actionId)).toEqual(cases.map((item) => item.actionId));
    for (const item of cases) {
      const found = descriptor(item.actionId);
      expect(Object.keys(found).sort()).toEqual(["actionId", "effect", "inputSchema", "provider", "requiredCapability", "title"]);
      expect(found).toMatchObject({ provider: item.provider, effect: item.effect, requiredCapability: item.executable });
      expect(found.title.trim().length).toBeGreaterThan(0);
      expect(found.inputSchema.type).toBe("object");
      expect(found.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(found.inputSchema.properties).sort()).toEqual(Object.keys(item.args).sort());
      expect(JSON.parse(JSON.stringify(found))).toEqual(found);
    }
    expect(descriptor("a1.workitem.get").inputSchema.required).toEqual(["id"]);
    expect(descriptor("a1.ci.run.get").inputSchema.required).toEqual(["runId", "repository"]);
    expect(descriptor("acode.project.get").inputSchema.required).toEqual(["repository"]);
    expect(descriptor("dws.doc.search").inputSchema.required).toEqual(["query"]);
    expect(descriptor("dws.doc.fetch").inputSchema.required).toEqual(["node"]);
    expect(descriptor("dws.todo.self.create").inputSchema.required).toEqual(["title"]);
  });

  test("publishes business bounds and a deadline, not a reminder rule", () => {
    expect(descriptor("dws.doc.search").inputSchema.properties.query).toMatchObject({ type: "string", minLength: 1, maxLength: 1000 });
    expect(descriptor("dws.doc.search").inputSchema.properties.limit).toEqual({ type: "integer", minimum: 1, maximum: 30, default: 10 });
    expect(descriptor("dws.doc.fetch").inputSchema.properties.node).toMatchObject({ type: "string", maxLength: 2048 });
    expect(descriptor("dws.todo.self.create").inputSchema.properties.title).toMatchObject({ type: "string", maxLength: 500 });
    expect(descriptor("dws.todo.self.create").inputSchema.properties.dueAt).toMatchObject({ type: "string", format: "date-time" });
    expect(descriptor("dws.todo.self.create").inputSchema.properties.dueAt?.description).toMatch(/deadline/i);
  });

  test("published schema patterns reject trailing control characters as well as the builder", () => {
    for (const item of cases) {
      const schema = descriptor(item.actionId).inputSchema;
      for (const [field, value] of Object.entries(item.args)) {
        if (typeof value !== "string") continue;
        const pattern = new RegExp(schema.properties[field]!.pattern!);
        expect(pattern.test(value)).toBe(true);
        for (const control of ["\n", "\r", "\u0000", "\u007f", "\u0085", "\u009f"]) {
          expect(pattern.test(value + control)).toBe(false);
        }
      }
    }
  });

  for (const item of cases) {
    test(`builds exact fixed argv for ${item.actionId}`, () => {
      const prepared: PreparedPersonalAction = preparePersonalAction(item.actionId, item.args);
      expect(prepared).toMatchObject({ actionId: item.actionId, provider: item.provider, executable: item.executable,
        effect: item.effect, argv: item.argv, normalizedArguments: item.args, argumentsDigest: digest(item.args) });
      expect(Object.keys(prepared).sort()).toEqual([
        "actionId", "argumentsDigest", "argv", "effect", "effectSummary", "executable", "normalizedArguments", "provider", "targetSummary",
      ]);
      expect(prepared.argv).not.toContain("--yes");
      expect(prepared.targetSummary.length).toBeGreaterThan(0);
      expect(prepared.effectSummary.length).toBeGreaterThan(0);
      expect(prepared.effectSummary).not.toMatch(/succeeded|completed|verified/i);
    });
  }

  test("requires explicit work item, CI run, and repository instead of ambient defaults", () => {
    denied("a1.workitem.get", {});
    denied("a1.ci.run.get", { runId: "123" });
    denied("a1.ci.run.get", { repository: "group/project" });
    denied("acode.project.get", {});
    denied("dws.doc.search", {});
    denied("dws.doc.fetch", {});
    denied("dws.todo.self.create", {});
  });

  test("normalizes omitted limit to 10 before computing canonical SHA-256", () => {
    const implicit = preparePersonalAction("dws.doc.search", { query: "release" });
    const explicit = preparePersonalAction("dws.doc.search", { limit: 10, query: "release" });
    expect(implicit).toEqual(explicit);
    expect(implicit.normalizedArguments).toEqual({ limit: 10, query: "release" });
    expect(implicit.argv).toEqual(["doc", "+search", "--query=release", "--limit", "10", "-f", "json"]);
    expect(implicit.argumentsDigest).toBe(digest({ limit: 10, query: "release" }));
    expect(implicit.argumentsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(implicit.argumentsDigest).not.toBe(preparePersonalAction("dws.doc.search", { query: "release", limit: 11 }).argumentsDigest);
  });

  test("canonicalizes normalized key order independently of input insertion order", () => {
    for (const item of cases) {
      const reversed = Object.fromEntries(Object.entries(item.args).reverse());
      const first = preparePersonalAction(item.actionId, item.args);
      const second = preparePersonalAction(item.actionId, reversed);
      expect(JSON.stringify(first.normalizedArguments)).toBe(JSON.stringify(second.normalizedArguments));
      expect(Object.keys(first.normalizedArguments)).toEqual(Object.keys(item.args).sort());
      expect(first.argumentsDigest).toBe(second.argumentsDigest);
    }
    const original = preparePersonalAction("a1.workitem.get", { id: "Ab" });
    expect(original.argumentsDigest).not.toBe(preparePersonalAction("a1.workitem.get", { id: "ab" }).argumentsDigest);
  });

  test("omits an absent deadline and never pre-approves the self write", () => {
    const prepared = preparePersonalAction("dws.todo.self.create", { title: "Review" });
    expect(prepared.argv).toEqual(["todo", "+remind", "--task=Review", "-f", "json"]);
    expect(prepared.normalizedArguments).toEqual({ title: "Review" });
    expect(prepared.effect).toBe("write");
    expect(prepared.argv).not.toContain("--yes");
    expect(prepared.targetSummary).toMatch(/self|authenticated.*user/i);
    expect(prepared.effectSummary).toContain("Review");
    const dated = preparePersonalAction("dws.todo.self.create", { title: "Review", dueAt: "2026-10-04T00:00:00Z" });
    expect(dated.effectSummary).toMatch(/deadline/i);
    expect(dated.effectSummary).toContain("2026-10-04T00:00:00Z");
  });

  test("keeps shell metacharacters, leading dashes, and credential-like business text literal", () => {
    const text = "--yes ; $(not-a-command) `literal` | & > < ' \" \\ $HOME token=business-text";
    const search = preparePersonalAction("dws.doc.search", { query: text });
    const todo = preparePersonalAction("dws.todo.self.create", { title: text });
    expect(search.argv).toEqual(["doc", "+search", `--query=${text}`, "--limit", "10", "-f", "json"]);
    expect(todo.argv).toEqual(["todo", "+remind", `--task=${text}`, "-f", "json"]);
    expect(todo.argv).not.toContain("--yes");
    expect(search.normalizedArguments.query).toBe(text);
    expect(todo.normalizedArguments.title).toBe(text);
  });
});

describe("strict personal action inputs", () => {
  test("rejects unknown action IDs without coercion or prototype lookups", () => {
    let calls = 0;
    for (const action of [null, undefined, 0, true, [], {}, "", "toString", "__proto__", "constructor",
      "dws.doc.search ", "a1.workitem.get\n", "a1.login", "/bin/sh", { toString() { calls++; return "dws.doc.search"; } }]) {
      denied(action, { query: "release" });
    }
    expect(calls).toBe(0);
  });

  test("rejects every global override and unreviewed business field on every action", () => {
    for (const item of cases) {
      for (const field of ["userId", "user", "executor", "profile", "config", "token", "credentials", "env", "cwd", "binary", "executable",
        "confirmed", "yes", "output", "bodyFile", "body-file", "markdown", "image", "upload", "reminderRule", "__proto__", "constructor"]) {
        denied(item.actionId, { ...item.args, [field]: "override" });
      }
      denied(item.actionId, { ...item.args, [Symbol("token")]: "override" });
      denied(item.actionId, Object.defineProperty({ ...item.args }, "token", { value: "hidden" }));
    }
  });

  test("rejects nonplain roots, arrays, undefined, accessors, and hidden properties without invoking them", () => {
    let calls = 0;
    class Input { query = "release"; }
    for (const args of [null, undefined, "release", 1, true, [], new Date(), new Map(), new Input(), Object.create({ query: "release" })]) {
      denied("dws.doc.search", args);
    }
    denied("dws.doc.search", { get query() { calls++; return "release"; } });
    denied("dws.doc.search", { query: "release", get limit() { calls++; return 10; } });
    denied("dws.doc.search", { query: "release", get token() { calls++; return "secret"; } });
    denied("dws.doc.search", Object.defineProperty({}, "query", { set() { calls++; }, enumerable: true }));
    denied("dws.doc.search", Object.defineProperty({}, "query", { value: "release", enumerable: false }));
    denied("dws.doc.search", new Proxy({ query: "release" }, { getPrototypeOf() { calls++; return Object.prototype; } }));
    for (const item of cases) {
      for (const field of Object.keys(item.args)) denied(item.actionId, { ...item.args, [field]: undefined });
    }
    expect(calls).toBe(0);
  });

  test("accepts own-data null-prototype records and does not modify frozen inputs", () => {
    const input = Object.assign(Object.create(null), { query: "release" });
    expect(preparePersonalAction("dws.doc.search", input).normalizedArguments).toEqual({ limit: 10, query: "release" });
    const frozen = Object.freeze({ query: "release" });
    preparePersonalAction("dws.doc.search", frozen);
    expect(frozen).toEqual({ query: "release" });
  });

  test("rejects wrong field types and nonfinite values, rather than coercing", () => {
    let calls = 0;
    const coercible = { toString() { calls++; return "123"; }, toJSON() { calls++; return "123"; } };
    for (const item of cases) {
      for (const field of Object.keys(item.args)) {
        for (const value of [null, true, false, [], {}, NaN, Infinity, -Infinity, 1n, Symbol("value"), () => "123", new String("123"), coercible]) {
          denied(item.actionId, { ...item.args, [field]: value });
        }
        if (field !== "limit") denied(item.actionId, { ...item.args, [field]: 123 });
      }
    }
    expect(calls).toBe(0);
    for (const limit of ["10", 0, -1, 31, 1.5, Number.MAX_SAFE_INTEGER]) denied("dws.doc.search", { query: "release", limit });
    for (const limit of [1, 30]) expect(preparePersonalAction("dws.doc.search", { query: "release", limit }).argv).toContain(String(limit));
  });

  test("rejects every C0, DEL and C1 character in every string field", () => {
    const codes = [...Array.from({ length: 32 }, (_, i) => i), ...Array.from({ length: 33 }, (_, i) => i + 127)];
    for (const item of cases) {
      for (const [field, value] of Object.entries(item.args)) {
        if (typeof value !== "string") continue;
        for (const code of codes) denied(item.actionId, { ...item.args, [field]: `${value}${String.fromCharCode(code)}` });
      }
    }
  });

  for (const [actionId, field] of [["dws.doc.search", "query"], ["dws.todo.self.create", "title"]] as const) {
    for (const [name, value] of [
      ["lone high", "\ud800"], ["lone low", "\udc00"],
      ["embedded high", "before\udbffafter"], ["embedded low", "before\udfffafter"],
    ] as const) {
      test(`rejects ${name} unpaired UTF-16 surrogate in ${field}`, () => {
        denied(actionId, { [field]: value });
      });
    }

    test(`preserves valid supplementary Unicode in ${field}, argv and canonical digest`, () => {
      const value = "before \u{20000} \u{1d11e} after";
      const prepared = preparePersonalAction(actionId, { [field]: value });
      const normalizedArguments = actionId === "dws.doc.search" ? { limit: 10, query: value } : { title: value };
      expect(prepared.normalizedArguments).toEqual(normalizedArguments);
      expect(prepared.argumentsDigest).toBe(digest(normalizedArguments));
      expect(prepared.argv).toEqual(actionId === "dws.doc.search"
        ? ["doc", "+search", `--query=${value}`, "--limit", "10", "-f", "json"]
        : ["todo", "+remind", `--task=${value}`, "-f", "json"]);
      expect(actionId === "dws.doc.search" ? prepared.targetSummary : prepared.effectSummary).toContain(value);
    });
  }

  test("bounds all string fields and rejects empty or whitespace-only values", () => {
    const bounds: Array<[PersonalActionId, string, number, Record<string, unknown>]> = [
      ["a1.workitem.get", "id", 256, {}], ["a1.ci.run.get", "runId", 256, { repository: "g/p" }],
      ["a1.ci.run.get", "repository", 512, { runId: "R" }], ["acode.project.get", "repository", 512, {}],
      ["dws.doc.search", "query", 1000, {}], ["dws.doc.fetch", "node", 2048, {}],
      ["dws.todo.self.create", "title", 500, {}], ["dws.todo.self.create", "dueAt", 35, { title: "Review" }],
    ];
    for (const [actionId, field, max, rest] of bounds) {
      for (const value of ["", " ", "\t", "\u00a0", "a".repeat(max + 1)]) denied(actionId, { ...rest, [field]: value });
      if (field === "dueAt") continue;
      const value = field === "repository" ? `g/${"p".repeat(max - 2)}` : "a".repeat(max);
      const prepared = preparePersonalAction(actionId, { ...rest, [field]: value });
      expect(prepared.normalizedArguments[field]).toBe(value);
      expect(prepared.targetSummary.length).toBeLessThanOrEqual(1024);
      expect(prepared.effectSummary.length).toBeLessThanOrEqual(1024);
    }
  });

  test("rejects leading-dash, path, URL and whitespace identifiers without requiring numeric IDs", () => {
    for (const value of ["-123", "--help", "/tmp/id", "../id", "a/b", "a\\b", "a b", " a", "a ", "a.b", "a:b", "a?b", "a#b", "https://example.com/id", "file:///id", "@file", "a;b"]) {
      denied("a1.workitem.get", { id: value });
      denied("a1.ci.run.get", { runId: value, repository: "g/p" });
      denied("dws.doc.fetch", { node: value });
    }
    for (const id of ["1", "ABC", "_Ab-42", "a-b_c"]) {
      expect(preparePersonalAction("a1.workitem.get", { id }).argv[3]).toBe(id);
      expect(preparePersonalAction("a1.ci.run.get", { runId: id, repository: "g/p" }).argv[3]).toBe(id);
      expect(preparePersonalAction("dws.doc.fetch", { node: id }).argv[2]).toBe(`--node=${id}`);
    }
  });

  test("requires bounded explicit repository segments, never paths or URLs", () => {
    for (const repository of [".", "..", "project", "/g/p", "~/g/p", "g/", "/g", "g//p", "g/./p", "g/../p", "./g/p", ".ssh/config",
      "g\\p", "-g/p", "g/-p", "g/--help", "g/p:q", "g/p?q", "g/p#q", "https://example.com/g/p", "git@example.com:g/p", "file:///g/p", "g/p q", "g/p;cmd", "g/%2e%2e/p"]) {
      denied("a1.ci.run.get", { runId: "R", repository });
      denied("acode.project.get", { repository });
    }
    for (const repository of ["g/p", "group/sub-group/P_1.git", "_group/_project"]) {
      expect(preparePersonalAction("acode.project.get", { repository }).argv[3]).toBe(repository);
    }
  });

  test("preserves case for approved document node URLs, allowing only the default HTTPS port", () => {
    for (const node of ["https://alidocs.dingtalk.com/i/nodes/Ab_C-42", "https://alidocs.dingtalk.com:443/i/nodes/Ab_C-42"]) {
      const prepared = preparePersonalAction("dws.doc.fetch", { node });
      expect(prepared.argv).toEqual(["doc", "+fetch", `--node=${node}`, "-f", "json"]);
      expect(prepared.normalizedArguments).toEqual({ node });
      expect(prepared.targetSummary).toContain("Ab_C-42");
    }
  });

  test("rejects unknown document URL forms, endpoint tricks, query strings and fragments", () => {
    for (const node of [
      "http://alidocs.dingtalk.com/i/nodes/Ab", "https://example.com/i/nodes/Ab", "https://localhost/i/nodes/Ab",
      "https://127.0.0.1/i/nodes/Ab", "https://[::1]/i/nodes/Ab", "https://alidocs.dingtalk.com.evil.test/i/nodes/Ab",
      "https://evil.alidocs.dingtalk.com/i/nodes/Ab", "https://alidocs.dingtalk.com./i/nodes/Ab", "https://alidocs.dingtalk.com:444/i/nodes/Ab",
      "https://user:pass@alidocs.dingtalk.com/i/nodes/Ab", "https://user@alidocs.dingtalk.com/i/nodes/Ab",
      "https://alidocs.dingtalk.com@evil.test/i/nodes/Ab", "https://alidocs.dingtalk.com/i/nodes/Ab?token=secret",
      "https://alidocs.dingtalk.com/i/nodes/Ab#token=secret", "https://alidocs.dingtalk.com/i/nodes/Ab?",
      "https://alidocs.dingtalk.com/i/nodes/Ab#", "https://alidocs.dingtalk.com/", "https://alidocs.dingtalk.com/api/export/Ab",
      "https://alidocs.dingtalk.com/i/p/Ab", "https://alidocs.dingtalk.com/i/nodes/", "https://alidocs.dingtalk.com/i/nodes/-Ab",
      "https://alidocs.dingtalk.com/i/nodes/Ab/extra", "https://alidocs.dingtalk.com/i/nodes/Ab/",
      "https://alidocs.dingtalk.com/i/nodes/%41b", "https://alidocs.dingtalk.com/i/nodes/Ab%2Fother",
      "https://alidocs.dingtalk.com/other/../i/nodes/Ab", "https://alidocs.dingtalk.com/i/nodes/../Ab",
      "https://alidocs.dingtalk.com\\i\\nodes\\Ab", " https://alidocs.dingtalk.com/i/nodes/Ab",
      "//alidocs.dingtalk.com/i/nodes/Ab", "file:///tmp/Ab",
    ]) denied("dws.doc.fetch", { node });
    expect(() => preparePersonalAction("dws.doc.fetch", { node: "https://alidocs.dingtalk.com/unknown/Ab" })).toThrow(/unsupported.*node|node.*unsupported/i);
  });

  test("validates real calendar dates and explicit zones, not permissive Date.parse rollovers", () => {
    for (const dueAt of ["2024-02-29T23:59:59Z", "2000-02-29T00:00:00.123Z", "2026-10-04T09:30:00+08:00", "2026-10-04T09:30:00.1-04:30"]) {
      expect(preparePersonalAction("dws.todo.self.create", { title: "Review", dueAt }).argv).toContain(`--at=${dueAt}`);
    }
    for (const dueAt of ["2026-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z",
      "2026-00-01T00:00:00Z", "2026-13-01T00:00:00Z", "2026-10-00T00:00:00Z", "2026-10-32T00:00:00Z",
      "2026-10-04T24:00:00Z", "2026-10-04T12:60:00Z", "2026-10-04T12:00:60Z", "2026-10-04T12:00:00+24:00",
      "2026-10-04T12:00:00+08:60", "2026-10-04T12:00:00", "2026-10-04", "2026-10-04 12:00:00Z", "2026-10-04T12:00Z",
      "2026-10-04T12:00:00.1234Z", "2026-10-04T12:00:00Z ", "tomorrow", "in 5 minutes", "123", new Date("2026-10-04T00:00:00Z")]) {
      denied("dws.todo.self.create", { title: "Review", dueAt });
    }
  });

  test("validation errors do not echo raw caller values or untrusted field names", () => {
    for (const args of [{ query: "secret-value\n" }, { query: "release", "secret-field": "secret-value" }]) {
      let caught: unknown;
      try { preparePersonalAction("dws.doc.search", args); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).not.toMatch(/secret-value|secret-field/);
    }
  });
});

describe("detached catalog and prepared values", () => {
  test("mutating descriptors and nested schemas cannot poison later listings or builders", () => {
    const original = listPersonalActions();
    const changed = listPersonalActions();
    changed[0]!.title = "poison";
    changed[0]!.effect = "write";
    changed[0]!.requiredCapability = "dws";
    changed[0]!.inputSchema.required.push("profile");
    changed[0]!.inputSchema.properties.id!.maxLength = 1;
    changed[0]!.inputSchema.properties.token = { type: "string" };
    changed.pop();
    expect(listPersonalActions()).toEqual(original);
    const prepared = preparePersonalAction("a1.workitem.get", { id: "Work_42-Ab" });
    expect(prepared.effect).toBe("read");
    expect(prepared.executable).toBe("a1");
    denied("a1.workitem.get", { id: "Work_42-Ab", token: "still-rejected" });
  });

  test("mutating returned argv or normalized arguments cannot poison future preparation", () => {
    for (const item of cases) {
      const input = { ...item.args };
      const original = preparePersonalAction(item.actionId, input);
      const changed = preparePersonalAction(item.actionId, input);
      changed.argv.splice(0, changed.argv.length, "/bin/sh", "--yes");
      changed.normalizedArguments.token = "poison";
      changed.normalizedArguments[Object.keys(input)[0]!] = "changed";
      expect(input).toEqual(item.args);
      expect(preparePersonalAction(item.actionId, input)).toEqual(original);
      input[Object.keys(input)[0]!] = "changed";
      expect(original.normalizedArguments).toEqual(item.args);
    }
  });
});
