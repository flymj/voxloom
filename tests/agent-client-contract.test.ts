// The SDK duplicates a few constants so it stays copyable; this pins them to the generated Agent API contract, and
// keeps the portable entry point free of Node and Bun APIs.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ACCOUNT_EVENT_CONTROL_TYPES, ACCOUNT_EVENT_TYPES, API_BASE_PATH, API_MAJOR, API_REVISION, CONTEXT_KINDS, CONVERSATION_ID_PATTERN, ERROR_CODES, GROUP_EVENT_TYPES, GROUP_LIVE_FRAME_TYPES, GROUP_RESERVED_EVENT_TYPES, GROUP_ROUTING_POLICIES, GROUP_TURN_OUTCOMES, GROUP_WAIT_KINDS, RUN_EVENT_KINDS, SSE_EVENT_NAMES } from "../sdk/agent-client/src/index.ts";

const root = resolve(import.meta.dir, "..");
const contract = JSON.parse(readFileSync(join(root, "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
const sorted = (values: readonly string[]): string[] => [...values].sort();

test("error codes, event kinds, base path, version and SSE names equal the contract", () => {
  expect(sorted(ERROR_CODES)).toEqual(contract.errors.map((item: { code: string }) => item.code));
  expect(sorted(RUN_EVENT_KINDS)).toEqual(contract.runEvents.kinds);
  expect(sorted(CONTEXT_KINDS)).toEqual(contract.context.kinds);
  expect(CONVERSATION_ID_PATTERN.source).toBe(contract.conversations.idPattern);
  expect(API_BASE_PATH).toBe(contract.basePath);
  expect(API_MAJOR).toBe(contract.version);
  expect(API_REVISION).toBe(contract.revision);
  expect(sorted(Object.values(SSE_EVENT_NAMES))).toEqual(contract.sse.eventNames);
});

test("the account event frame types equal the contract", () => {
  expect(sorted(ACCOUNT_EVENT_TYPES)).toEqual(contract.accountEvents.eventTypes);
  expect(sorted(ACCOUNT_EVENT_CONTROL_TYPES)).toEqual(contract.accountEvents.controlTypes);
  expect(contract.capabilities.accountEvents).toBe(true);
  expect(contract.routes).toContainEqual({ method: "GET", path: "/events", auth: true });
});

test("the group chat constants and routes equal the contract", () => {
  expect(sorted(GROUP_EVENT_TYPES)).toEqual(contract.groups.eventTypes);
  expect(sorted(GROUP_RESERVED_EVENT_TYPES)).toEqual(contract.groups.reservedEventTypes);
  expect(sorted(GROUP_LIVE_FRAME_TYPES)).toEqual(contract.groups.liveFrameTypes);
  expect(sorted(GROUP_ROUTING_POLICIES)).toEqual(contract.groups.routingPolicies);
  expect(sorted(GROUP_TURN_OUTCOMES)).toEqual(contract.groups.turnOutcomes);
  expect(sorted(GROUP_WAIT_KINDS)).toEqual(contract.groups.waitKinds);
  expect(contract.capabilities.groups).toBe(true);
  expect(contract.routes.filter((route: { path: string }) => route.path.startsWith("/groups")).map((route: { method: string; path: string }) => `${route.method} ${route.path}`)).toEqual([
    "GET /groups", "POST /groups", "DELETE /groups/:id", "GET /groups/:id", "PATCH /groups/:id", "GET /groups/:id/blobs/:sha256", "HEAD /groups/:id/blobs/:sha256", "PUT /groups/:id/blobs/:sha256", "GET /groups/:id/blobs/:sha256/meta", "GET /groups/:id/events", "POST /groups/:id/home/handoff", "POST /groups/:id/home/takeover",
    "GET /groups/:id/invitations", "POST /groups/:id/invitations", "DELETE /groups/:id/invitations/:invitationId", "POST /groups/:id/leave",
    "POST /groups/:id/links/:engineId/token", "POST /groups/:id/members", "DELETE /groups/:id/members/:ownerAccountId/:agentId", "POST /groups/:id/messages", "DELETE /groups/:id/messages/:messageSeq/attachments/:sha256", "POST /groups/:id/my-agents", "DELETE /groups/:id/my-agents/:ownerAccountId/:agentId", "DELETE /groups/:id/pending/:eventId", "DELETE /groups/:id/people/:accountId", "PUT /groups/:id/people/:accountId/role", "DELETE /groups/:id/pins/:pinId", "POST /groups/:id/pins/:pinId/decision", "POST /groups/:id/read",
    "POST /groups/:id/stop",
  ]);
  expect(contract.routes.filter((route: { path: string }) => route.path.startsWith("/person-links") || route.path.startsWith("/group-links")).map((route: { method: string; path: string }) => `${route.method} ${route.path}`)).toEqual([
    "GET /group-links", "DELETE /group-links/:groupId", "PUT /group-links/:groupId", "POST /group-links/attest", "GET /person-links", "PUT /person-links", "DELETE /person-links/:personId", "POST /person-links/sign",
  ]);
  // Reserved types never overlap the ones this version produces.
  expect(GROUP_RESERVED_EVENT_TYPES.filter(type => (GROUP_EVENT_TYPES as readonly string[]).includes(type))).toEqual([]);
});

test("the package version is apiMajor.revision.patch of the contract it was written for", () => {
  const pkg = JSON.parse(readFileSync(join(root, "sdk/agent-client/package.json"), "utf8"));
  expect(pkg.version.split(".").slice(0, 2).join(".")).toBe(`${contract.version}.${contract.revision}`);
  expect(pkg).toMatchObject({ name: "@voxloom/agent-client", type: "module", private: true, exports: { ".": "./src/index.ts", "./a2a": "./src/a2a.ts", "./node": "./src/node.ts" } });
  expect(pkg.dependencies).toBeUndefined();
});

/** Every file reachable from `entry` through relative imports/exports. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/(?:import|export)\s[^;]*?from\s+"([^"]+)"/gu)) {
      if (match[1]!.startsWith(".")) visit(resolve(dirname(file), match[1]!));
    }
  };
  visit(entry);
  return [...seen];
}

test("index.ts, a2a.ts and everything they import use no Node or Bun API and import nothing from the repository", () => {
  const sdkSrc = join(root, "sdk/agent-client/src");
  const a2a = reachable(join(sdkSrc, "a2a.ts"));
  expect(a2a.map(file => file.slice(sdkSrc.length + 1)).sort()).toEqual(["a2a-files.ts", "a2a-wire.ts", "a2a.ts", "context-render.ts", "errors.ts", "constants.ts", "sse.ts", "types.ts", "util.ts"].sort());
  const files = [...new Set([...reachable(join(sdkSrc, "index.ts")), ...a2a])];
  expect(files.length).toBeGreaterThan(4);
  expect(files).not.toContain(join(sdkSrc, "node.ts"));
  for (const file of files) {
    expect(file.startsWith(sdkSrc)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text, file).not.toMatch(/from\s+"(?:node:|bun)/u);
    expect(text, file).not.toMatch(/\brequire\(|\bBun\.|\bprocess\.|\bBuffer\b/u);
    expect(text, file).not.toMatch(/^\s*(?:enum|namespace)\s|\bconstructor\([^)]*\b(?:public|private|protected|readonly)\s/mu);
    expect(text, file).not.toMatch(/from\s+"(?:\.\.\/){2,}/u);
    expect(text, file).not.toMatch(/from\s+"(?!\.\/)/u); // relative imports only: zero dependencies, nothing from src/ or @a2a-js/sdk
  }
  // Only node.ts may use Node APIs.
  for (const name of ["index", "client", "constants", "errors", "run", "sse", "types", "a2a", "a2a-wire", "context-render", "util"]) {
    expect(readFileSync(join(sdkSrc, `${name}.ts`), "utf8")).not.toContain("node:");
  }
});

