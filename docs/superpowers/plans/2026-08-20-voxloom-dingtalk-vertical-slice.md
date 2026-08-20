# VoxLoom DingTalk Vertical Slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build one Bun-compiled VoxLoom executable that hosts reusable Agent definitions, dynamically binds DingTalk groups, runs the selected Agent once through the in-process TypeScript Flyclaw Runtime, and durably delivers its reply.

> Final-audit correction (2026-08-21): DingTalk's proactive group-send API
> does not expose a documented idempotency key. The implementation therefore
> guarantees one Runtime run with at-least-once external delivery, rather than
> claiming strict exactly-once reply delivery across a network crash window.

**Architecture:** A Bun process owns a SQLite registry, a separate owner-only credential file, one in-process Runtime, and one DingTalk Stream client per enabled connection. DingTalk callbacks are persisted and acknowledged immediately; a lease-based dispatcher resolves the current group binding, compiles it into a generic Runtime request, persists the result, and delivers it without rerunning the Agent.

**Tech Stack:** Bun 1.3.14, TypeScript 5.8.3, Bun SQLite, `@aerie/agent-core` from `../flyclaw-runtime/agent-core`, `dingtalk-stream` 2.1.7-beta.1, `@alicloud/dingtalk` 2.2.46, Zod 3.25.76.

**Design spec:** `docs/superpowers/specs/2026-08-20-voxloom-dingtalk-vertical-slice-design.md`

## Global Constraints

- The deliverable is one executable produced by `bun build --compile`; no Python process or sidecar may be required.
- `flyclaw-runtime` remains Channel- and Agent-unaware. Runtime requests may contain generic `message`, `instructions`, model selection, authority, and correlation fields, but never `agent_id`, `connection_id`, DingTalk credentials, `conversation_id`, or group-binding records.
- One process starts exactly one in-process Runtime; each enabled DingTalk connection owns one Stream client.
- `(provider, connection_id, conversation_id)` is the unique external conversation key; group workspace identity survives rebinding.
- Only an authenticated group event with `isInAtList === true` may run an Agent in Slice 1.
- The Stream callback is acknowledged only after durable inbox insertion. Runtime execution and outbound delivery happen after acknowledgement.
- Retried callbacks, expired leases, process restart, and outbound retry must not create a second Runtime run.
- Client secrets, access tokens, Stream endpoints, `sessionWebhook`, and callback capabilities must never enter SQLite, logs, diagnostics, or receipts.
- Pin `dingtalk-stream` to `2.1.7-beta.1` and `@alicloud/dingtalk` to `2.2.46`; SDK types stop at `src/channels/dingtalk/`.
- Slice 1 implements DingTalk only. Feishu, knowledge accumulation, passive full-group observation, coding writes, attachments, and the browser console stay out of this plan.

## File Map

| Path | Responsibility |
|---|---|
| `package.json`, `tsconfig.json`, `.gitignore` | Reproducible Bun project, verification, and compiled binary commands |
| `src/build-info.ts`, `scripts/build.ts` | Compile pinned dependency versions and the sibling Runtime revision into the executable |
| `src/config/paths.ts` | Resolve and materialize the external VoxLoom data directory |
| `src/domain.ts` | Closed application types and Zod input schemas; no provider SDK imports |
| `src/storage/registry.ts` | SQLite schema, transactions, revision checks, inbox leases, run/outbound receipts |
| `src/secrets/credential-store.ts` | Owner-only credential document, environment injection, and redaction |
| `src/runtime/pack.ts` | Embed and materialize the trusted VoxLoom Runtime Task Pack |
| `src/runtime/runtime-host.ts` | The only `@aerie/agent-core` integration; session isolation and run recovery |
| `src/channels/contracts.ts` | Provider-neutral Channel adapter interfaces |
| `src/channels/dingtalk/payload.ts` | Safe callback parsing and mention normalization |
| `src/channels/dingtalk/openapi.ts` | Session-webhook and proactive OpenAPI text delivery |
| `src/channels/dingtalk/adapter.ts` | Official Stream SDK lifecycle, durable-before-ack ingress, health, reply capabilities |
| `src/dispatch/dispatcher.ts` | Discovery, binding resolution, exactly-once Runtime submission, delivery retry |
| `src/app.ts` | One-process lifecycle and independent connection degradation |
| `src/cli.ts`, `src/main.ts` | Operator commands, hidden secret input, JSON/text output, signals |
| `tests/` | Unit, storage, integration, CLI, and packaging gates |
| `scripts/smoke-compiled.ts` | Run the binary without source files and verify the local vertical loop |
| `scripts/live-dingtalk-gate.ts` | Produce the redacted live DingTalk compatibility receipt |
| `docs/verification/live-dingtalk-gate.md` | Exact live-gate setup and acceptance instructions |

---

### Task 1: Bun project, paths, and closed domain contracts

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`
- Create: `src/build-info.ts`
- Create: `scripts/build.ts`
- Create: `src/config/paths.ts`
- Create: `src/domain.ts`
- Create: `tests/domain.test.ts`

**Interfaces:**
- Consumes: no application code.
- Produces: `resolvePaths(input?: string): VoxLoomPaths`, branded ID schemas, `AgentDefinition`, `ChannelConnection`, `DiscoveredConversation`, `GroupInstallation`, `ChannelEvent`, `RunReceipt`, and mutation input schemas used by every later task.

- [ ] **Step 1: Write the failing path and domain tests**

```ts
// tests/domain.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { agentCreateSchema, channelEventSchema, externalConversationKey } from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";

describe("domain boundary", () => {
  test("resolves every persistent path below the selected data directory", () => {
    const paths = resolvePaths("/tmp/voxloom-domain-test");
    expect(paths.registryDb).toBe(join(paths.root, "registry.sqlite"));
    expect(paths.credentialsFile).toBe(join(paths.root, "credentials.json"));
    expect(paths.runtimeDataDir).toBe(join(paths.root, "runtime"));
    expect(paths.workspacesDir).toBe(join(paths.root, "workspaces"));
  });

  test("rejects an Agent capability outside Slice 1", () => {
    expect(() => agentCreateSchema.parse({
      displayName: "Helper",
      instructions: "Answer briefly.",
      modelId: "openai:gpt-5",
      capabilityPacks: ["coding"],
    })).toThrow();
  });

  test("requires a verified boolean mention", () => {
    expect(() => channelEventSchema.parse({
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
    })).toThrow();
  });

  test("builds an unambiguous external key", () => {
    expect(externalConversationKey("dingtalk", "conn-1", "cid-1"))
      .toBe("dingtalk\u0000conn-1\u0000cid-1");
  });
});
```

- [ ] **Step 2: Run the test and observe the missing modules**

Run: `bun test tests/domain.test.ts`

Expected: FAIL because `src/domain.ts` and `src/config/paths.ts` do not exist.

- [ ] **Step 3: Add the pinned project configuration**

```json
// package.json
{
  "name": "voxloom",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "bin": { "voxloom": "src/main.ts" },
  "scripts": {
    "start": "bun src/main.ts",
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "compile": "bun scripts/build.ts",
    "smoke:compiled": "bun scripts/smoke-compiled.ts",
    "verify": "bun test && bun run typecheck && bun run compile && bun run smoke:compiled"
  },
  "dependencies": {
    "@aerie/agent-core": "file:../flyclaw-runtime/agent-core",
    "@alicloud/dingtalk": "2.2.46",
    "@alicloud/openapi-client": "0.4.15",
    "@alicloud/tea-util": "1.4.11",
    "dingtalk-stream": "2.1.7-beta.1",
    "zod": "3.25.76"
  },
  "devDependencies": {
    "@types/bun": "1.3.14",
    "typescript": "5.8.3"
  }
}
```

```json
// tsconfig.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "resolveJsonModule": true,
    "allowSyntheticDefaultImports": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["bun"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts"]
}
```

```gitignore
# .gitignore
node_modules/
dist/
.voxloom/
*.sqlite
*.sqlite-shm
*.sqlite-wal
credentials.json
receipts/live-*.json
```

Run: `bun install`

Expected: `bun.lock` is created and all exact dependencies resolve.

Add build metadata without reading the source checkout at runtime:

```ts
// src/build-info.ts
declare const VOXLOOM_RUNTIME_SOURCE_REVISION: string;
export const BUILD_INFO = Object.freeze({
  dingtalkStreamVersion: "2.1.7-beta.1",
  dingtalkOpenApiVersion: "2.2.46",
  runtimeSourceRevision: typeof VOXLOOM_RUNTIME_SOURCE_REVISION === "string" ? VOXLOOM_RUNTIME_SOURCE_REVISION : "development",
});
```

```ts
// scripts/build.ts
import { mkdirSync } from "node:fs";
const git = Bun.spawnSync(["git", "-C", "../flyclaw-runtime", "rev-parse", "HEAD"]);
if (git.exitCode !== 0) throw new Error("cannot resolve flyclaw-runtime revision");
const revision = new TextDecoder().decode(git.stdout).trim();
mkdirSync("dist", { recursive: true });
const build = Bun.spawnSync(["bun", "build", "--compile", "src/main.ts", "--outfile", "dist/voxloom", "--define", `VOXLOOM_RUNTIME_SOURCE_REVISION=${JSON.stringify(revision)}`]);
if (build.exitCode !== 0) throw new Error(new TextDecoder().decode(build.stderr));
process.stdout.write(new TextDecoder().decode(build.stdout));
```

- [ ] **Step 4: Implement paths and the provider-neutral domain**

```ts
// src/config/paths.ts
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface VoxLoomPaths {
  root: string;
  registryDb: string;
  credentialsFile: string;
  runtimeDataDir: string;
  runtimePackDir: string;
  workspacesDir: string;
  receiptsDir: string;
}

export function resolvePaths(input = process.env.VOXLOOM_DATA_DIR ?? join(homedir(), ".voxloom")): VoxLoomPaths {
  const root = isAbsolute(input) ? resolve(input) : resolve(process.cwd(), input);
  return {
    root,
    registryDb: join(root, "registry.sqlite"),
    credentialsFile: join(root, "credentials.json"),
    runtimeDataDir: join(root, "runtime"),
    runtimePackDir: join(root, "runtime-pack"),
    workspacesDir: join(root, "workspaces"),
    receiptsDir: join(root, "receipts"),
  };
}
```

```ts
// src/domain.ts
import { z } from "zod";

export const idSchema = z.string().uuid();
export const providerSchema = z.literal("dingtalk");
export const agentCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(64_000),
  modelId: z.string().trim().min(1).max(200),
  capabilityPacks: z.tuple([z.literal("assistant")]).default(["assistant"]),
}).strict();
export const channelEventSchema = z.object({
  provider: providerSchema,
  connectionId: z.string().min(1),
  transportEventId: z.string().min(1).max(512),
  conversationId: z.string().min(1).max(512),
  conversationKind: z.enum(["group", "direct", "unknown"]),
  conversationTitle: z.string().max(500).default(""),
  senderId: z.string().min(1).max(512),
  senderDisplayName: z.string().max(500).default(""),
  mentioned: z.boolean(),
  messageType: z.enum(["text", "rich_text", "unsupported"]),
  text: z.string().max(64_000),
  occurredAt: z.number().int().nonnegative(),
  receivedAt: z.number().int().nonnegative(),
}).strict();

export type AgentCreate = z.infer<typeof agentCreateSchema>;
export type ChannelEvent = z.infer<typeof channelEventSchema>;
export type Provider = z.infer<typeof providerSchema>;
export interface AgentDefinition extends AgentCreate { agentId: string; enabled: boolean; revision: number }
export interface ChannelConnection { connectionId: string; provider: Provider; displayName: string; clientId: string; robotCode: string; secretRef: string; secretGeneration: number; enabled: boolean; revision: number; healthState: "stopped" | "connecting" | "ready" | "degraded"; healthDetail: string }
export interface DiscoveredConversation { provider: Provider; connectionId: string; conversationId: string; conversationKind: ChannelEvent["conversationKind"]; displayName: string; firstSeenAt: number; lastSeenAt: number }
export interface GroupInstallation { installationId: string; workspaceId: string; provider: Provider; connectionId: string; conversationId: string; agentId: string; enabled: boolean; revision: number }
export interface RunReceipt { inboxId: string; installationId: string; runtimeSessionId: string; runtimeRunId: string; status: "running" | "completed" | "failed"; resultText: string; errorText: string }
export interface OutboundMessage { text: string; format: "text" | "markdown" }

export function externalConversationKey(provider: Provider, connectionId: string, conversationId: string): string {
  return `${provider}\u0000${connectionId}\u0000${conversationId}`;
}
```

- [ ] **Step 5: Run validation and commit the foundation**

Run: `bun test tests/domain.test.ts && bun run typecheck`

Expected: 4 tests PASS and TypeScript exits 0.

```bash
git add package.json bun.lock tsconfig.json .gitignore src/build-info.ts scripts/build.ts src/config/paths.ts src/domain.ts tests/domain.test.ts
git commit -m "chore: bootstrap VoxLoom domain"
```

### Task 2: SQLite registry, revisions, inbox leases, and durable receipts

**Files:**
- Create: `src/storage/registry.ts`
- Create: `tests/registry.test.ts`

**Interfaces:**
- Consumes: `AgentCreate`, `ChannelConnection`, `ChannelEvent`, `GroupInstallation`, `RunReceipt` from `src/domain.ts`.
- Produces: `Registry.open(path)`, Agent/connection/discovery/binding mutations, `acceptEvent`, `claimInbox`, `recordRuntimeSession`, `recordRun`, `claimOutbound`, and `completeOutbound`.

- [ ] **Step 1: Write the failing registry behavior tests**

```ts
// tests/registry.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, RevisionConflictError } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function registry(): Registry {
  const root = mkdtempSync(join(tmpdir(), "voxloom-registry-"));
  roots.push(root);
  return Registry.open(join(root, "registry.sqlite"));
}

describe("registry", () => {
  test("deduplicates one transport event transactionally", () => {
    const db = registry();
    const event = { provider: "dingtalk" as const, connectionId: "c1", transportEventId: "m1", conversationId: "g1", conversationKind: "group" as const, conversationTitle: "G", senderId: "u1", senderDisplayName: "U", mentioned: true, messageType: "text" as const, text: "hi", occurredAt: 1, receivedAt: 2 };
    expect(db.acceptEvent(event).inserted).toBe(true);
    expect(db.acceptEvent(event).inserted).toBe(false);
    expect(db.count("inbox")).toBe(1);
  });

  test("rejects stale Agent mutations", () => {
    const db = registry();
    const agent = db.createAgent({ displayName: "A", instructions: "Answer.", modelId: "fixture:model", capabilityPacks: ["assistant"] });
    db.setAgentEnabled(agent.agentId, false, agent.revision);
    expect(() => db.setAgentEnabled(agent.agentId, true, agent.revision)).toThrow(RevisionConflictError);
  });

  test("rebinds without changing workspace identity", () => {
    const db = registry();
    const a = db.createAgent({ displayName: "A", instructions: "A", modelId: "fixture:model", capabilityPacks: ["assistant"] });
    const b = db.createAgent({ displayName: "B", instructions: "B", modelId: "fixture:model", capabilityPacks: ["assistant"] });
    db.createConnection({ connectionId: "c1", displayName: "D", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
    db.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
    const first = db.bindGroup("c1", "g1", a.agentId, null);
    const rebound = db.bindGroup("c1", "g1", b.agentId, first.revision);
    expect(rebound.workspaceId).toBe(first.workspaceId);
    expect(rebound.agentId).toBe(b.agentId);
  });

  test("reclaims an expired inbox lease", () => {
    const db = registry();
    const accepted = db.acceptEvent({ provider: "dingtalk", connectionId: "c1", transportEventId: "m1", conversationId: "g1", conversationKind: "group", conversationTitle: "G", senderId: "u1", senderDisplayName: "U", mentioned: true, messageType: "text", text: "hi", occurredAt: 1, receivedAt: 2 });
    expect(db.claimInbox("worker-a", 10, 100)?.inboxId).toBe(accepted.inboxId);
    expect(db.claimInbox("worker-b", 50, 100)).toBeNull();
    expect(db.claimInbox("worker-b", 111, 100)?.inboxId).toBe(accepted.inboxId);
  });
});
```

- [ ] **Step 2: Run the storage tests and verify the missing implementation**

Run: `bun test tests/registry.test.ts`

Expected: FAIL because `Registry` does not exist.

- [ ] **Step 3: Create the migration and transactional registry**

Implement `src/storage/registry.ts` with Bun's `Database`, `journal_mode=WAL`, foreign keys, and this exact schema:

```ts
const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agents(agent_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, instructions TEXT NOT NULL, model_id TEXT NOT NULL, capability_packs TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS connections(connection_id TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider='dingtalk'), display_name TEXT NOT NULL, client_id TEXT NOT NULL UNIQUE, robot_code TEXT NOT NULL, secret_ref TEXT NOT NULL, secret_generation INTEGER NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, health TEXT NOT NULL DEFAULT 'stopped', health_detail TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS discovered_conversations(provider TEXT NOT NULL, connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, conversation_kind TEXT NOT NULL, display_name TEXT NOT NULL, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, setup_hint_at INTEGER, PRIMARY KEY(provider, connection_id, conversation_id));
CREATE TABLE IF NOT EXISTS installations(installation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, agent_id TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(provider, connection_id, conversation_id));
CREATE TABLE IF NOT EXISTS inbox(inbox_id TEXT PRIMARY KEY, provider TEXT NOT NULL, connection_id TEXT NOT NULL, transport_event_id TEXT NOT NULL, conversation_id TEXT NOT NULL, event_json TEXT NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, available_at INTEGER NOT NULL, last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(provider, connection_id, transport_event_id));
CREATE TABLE IF NOT EXISTS runtime_sessions(session_scope_id TEXT NOT NULL, instruction_revision INTEGER NOT NULL, repository_id TEXT NOT NULL, runtime_session_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(session_scope_id, instruction_revision));
CREATE TABLE IF NOT EXISTS runs(inbox_id TEXT PRIMARY KEY, installation_id TEXT NOT NULL, runtime_session_id TEXT NOT NULL, runtime_run_id TEXT NOT NULL, client_request_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, result_text TEXT NOT NULL DEFAULT '', error_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outbound(outbound_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL UNIQUE, connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, inbound_transport_event_id TEXT NOT NULL, body_json TEXT NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, available_at INTEGER NOT NULL, provider_receipt TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(audit_id TEXT PRIMARY KEY, action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL);
`;
```

`Registry.open` creates the parent directory, opens with `{create:true, strict:true}`, sets `PRAGMA journal_mode=WAL`, `PRAGMA foreign_keys=ON`, and applies `SCHEMA` inside one `BEGIN EXCLUSIVE` transaction. It inserts `schema_meta(1,1)` only when absent and rejects a stored version other than `1`; a second process therefore waits at the SQLite migration lock instead of racing DDL.

The core transaction and compare-and-swap methods must use these forms:

```ts
export class RevisionConflictError extends Error {}

acceptEvent(event: ChannelEvent): { inboxId: string; inserted: boolean } {
  return this.db.transaction(() => {
    const existing = this.db.query("SELECT inbox_id FROM inbox WHERE provider=? AND connection_id=? AND transport_event_id=?").get(event.provider, event.connectionId, event.transportEventId) as { inbox_id: string } | null;
    if (existing) return { inboxId: existing.inbox_id, inserted: false };
    const inboxId = crypto.randomUUID();
    this.db.query("INSERT INTO inbox(inbox_id,provider,connection_id,transport_event_id,conversation_id,event_json,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?, 'pending',?,?,?)")
      .run(inboxId, event.provider, event.connectionId, event.transportEventId, event.conversationId, JSON.stringify(event), event.receivedAt, event.receivedAt, event.receivedAt);
    return { inboxId, inserted: true };
  }).immediate();
}

setAgentEnabled(agentId: string, enabled: boolean, expectedRevision: number): AgentDefinition {
  const now = Date.now();
  const changed = this.db.query("UPDATE agents SET enabled=?, revision=revision+1, updated_at=? WHERE agent_id=? AND revision=?")
    .run(enabled ? 1 : 0, now, agentId, expectedRevision);
  if (changed.changes !== 1) throw new RevisionConflictError(`agent ${agentId} revision conflict`);
  return this.getAgent(agentId)!;
}

claimInbox(owner: string, now: number, leaseMs: number): InboxRecord | null {
  return this.db.transaction(() => {
    const row = this.db.query("SELECT inbox_id FROM inbox WHERE ((status IN ('pending','retry') AND available_at<=? AND lease_until IS NULL) OR (status='processing' AND lease_until<?)) ORDER BY created_at LIMIT 1").get(now, now) as { inbox_id: string } | null;
    if (!row) return null;
    this.db.query("UPDATE inbox SET status='processing', lease_owner=?, lease_until=?, attempt_count=attempt_count+1, updated_at=? WHERE inbox_id=?").run(owner, now + leaseMs, now, row.inbox_id);
    return this.getInbox(row.inbox_id);
  }).immediate();
}
```

Define the storage records at the top of `registry.ts`:

```ts
export interface InboxRecord { inboxId: string; event: ChannelEvent; status: "pending" | "retry" | "processing" | "completed" | "dead"; attemptCount: number; leaseOwner: string | null; leaseUntil: number | null; availableAt: number; lastError: string }
export interface RuntimeSessionRecord { sessionScopeId: string; instructionRevision: number; repositoryId: string; runtimeSessionId: string; createdAt: number }
export interface OutboundCreate { inboxId: string; connectionId: string; conversationId: string; inboundTransportEventId: string; body: OutboundMessage; availableAt: number }
export interface OutboundRecord extends OutboundCreate { outboundId: string; status: "pending" | "processing" | "completed" | "dead"; attemptCount: number; leaseOwner: string | null; leaseUntil: number | null; providerReceipt: string; lastError: string }
```

Expose this complete public method surface with explicit row mappers and parameterized statements:

```ts
static open(path: string): Registry;
close(): void;
count(table: "agents" | "connections" | "discovered_conversations" | "installations" | "inbox" | "runtime_sessions" | "runs" | "outbound" | "audit"): number;
createAgent(input: AgentCreate): AgentDefinition;
getAgent(agentId: string): AgentDefinition | null;
listAgents(): AgentDefinition[];
setAgentEnabled(agentId: string, enabled: boolean, expectedRevision: number): AgentDefinition;
createConnection(input: { connectionId?: string; displayName: string; clientId: string; robotCode: string; secretRef: string; secretGeneration: number }): ChannelConnection;
getConnection(connectionId: string): ChannelConnection | null;
listConnections(): ChannelConnection[];
setConnectionEnabled(connectionId: string, enabled: boolean, expectedRevision: number): ChannelConnection;
updateConnectionHealth(connectionId: string, health: string, detail: string): void;
discover(input: { provider: "dingtalk"; connectionId: string; conversationId: string; conversationKind: ChannelEvent["conversationKind"]; displayName: string; seenAt: number }): DiscoveredConversation;
getDiscovered(connectionId: string, conversationId: string): DiscoveredConversation | null;
listDiscovered(): DiscoveredConversation[];
bindGroup(connectionId: string, conversationId: string, agentId: string, expectedRevision: number | null): GroupInstallation;
unbindGroup(installationId: string, expectedRevision: number): GroupInstallation;
getInstallation(installationId: string): GroupInstallation | null;
listInstallations(): GroupInstallation[];
findInstallation(provider: "dingtalk", connectionId: string, conversationId: string): GroupInstallation | null;
claimSetupHint(provider: "dingtalk", connectionId: string, conversationId: string, now: number, windowMs: number): boolean;
acceptEvent(event: ChannelEvent): { inboxId: string; inserted: boolean };
getInbox(inboxId: string): InboxRecord | null;
claimInbox(owner: string, now: number, leaseMs: number): InboxRecord | null;
retryInbox(inboxId: string, error: string, availableAt: number): void;
completeInbox(inboxId: string): void;
getRuntimeSession(sessionScopeId: string, instructionRevision: number): RuntimeSessionRecord | null;
recordRuntimeSession(record: RuntimeSessionRecord): RuntimeSessionRecord;
getRun(inboxId: string): RunReceipt | null;
recordRun(receipt: RunReceipt): RunReceipt;
enqueueOutbound(input: OutboundCreate): OutboundRecord;
claimOutbound(owner: string, now: number, leaseMs: number): OutboundRecord | null;
retryOutbound(outboundId: string, error: string, availableAt: number): void;
completeOutbound(outboundId: string, providerReceipt: string): void;
```

`bindGroup` validates the connection, discovery row, and enabled Agent, preserves an existing `installation_id/workspace_id`, and appends the audit row in the same transaction. `recordRuntimeSession`, `recordRun`, and `enqueueOutbound` return the existing byte-compatible row when their unique key already exists; differing replay content raises a conflict instead of overwriting it.

- [ ] **Step 4: Run tests, inspect SQLite constraints, and commit**

Run: `bun test tests/registry.test.ts && bun run typecheck`

Expected: 4 tests PASS; the stale revision and duplicate event paths are both exercised.

```bash
git add src/storage/registry.ts tests/registry.test.ts
git commit -m "feat: add durable VoxLoom registry"
```

### Task 3: Owner-only credentials and redaction

**Files:**
- Create: `src/secrets/credential-store.ts`
- Create: `tests/credential-store.test.ts`

**Interfaces:**
- Consumes: `VoxLoomPaths.credentialsFile` and connection `secretRef/secretGeneration`.
- Produces: `CredentialStore.open(path)`, `putDingTalkSecret(ref, secret)`, `getDingTalkSecret(ref)`, `readInjectedDingTalkSecret()`, and `redact(value, secrets)`.

- [ ] **Step 1: Write failing permission, injection, and redaction tests**

```ts
// tests/credential-store.test.ts
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStore, redact } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => { delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET; roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })); });

test("writes credentials with owner-only permissions", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-")); roots.push(root);
  const path = join(root, "credentials.json");
  const store = CredentialStore.open(path);
  store.putDingTalkSecret("dingtalk/c1", "super-secret");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(store.getDingTalkSecret("dingtalk/c1")).toBe("super-secret");
});

test("redacts values recursively", () => {
  expect(redact({ token: "abc", nested: ["prefix-super-secret-suffix"] }, ["abc", "super-secret"]))
    .toEqual({ token: "[REDACTED]", nested: ["prefix-[REDACTED]-suffix"] });
});
```

- [ ] **Step 2: Run the test and verify failure**

Run: `bun test tests/credential-store.test.ts`

Expected: FAIL because the credential store is missing.

- [ ] **Step 3: Implement atomic owner-only storage and recursive redaction**

```ts
// src/secrets/credential-store.ts
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

interface CredentialDocument { schemaVersion: 1; values: Record<string, string> }

export class CredentialStore {
  private constructor(private readonly path: string) {}
  static open(path: string): CredentialStore { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); chmodSync(dirname(path), 0o700); return new CredentialStore(path); }
  private read(): CredentialDocument { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : { schemaVersion: 1, values: {} }; }
  putDingTalkSecret(ref: string, secret: string): void {
    if (!secret.trim()) throw new Error("DingTalk ClientSecret is empty");
    const document = this.read(); document.values[ref] = secret;
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(document), { mode: 0o600 }); chmodSync(temp, 0o600); renameSync(temp, this.path); chmodSync(this.path, 0o600);
  }
  getDingTalkSecret(ref: string): string { const value = this.read().values[ref]; if (!value) throw new Error(`credential ${ref} is unavailable`); return value; }
}

export function readInjectedDingTalkSecret(): string | null {
  const value = process.env.VOXLOOM_DINGTALK_CLIENT_SECRET?.trim();
  return value ? value : null;
}

export function redact(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[REDACTED]"), value);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, secrets)]));
  return value;
}
```

- [ ] **Step 4: Run tests and commit the secret boundary**

Run: `bun test tests/credential-store.test.ts && bun run typecheck`

Expected: 2 tests PASS and the credential file mode is `0600`.

```bash
git add src/secrets/credential-store.ts tests/credential-store.test.ts
git commit -m "feat: protect channel credentials"
```

### Task 4: Embedded Runtime pack, isolated scopes, and recoverable generic runs

**Files:**
- Create: `src/runtime/pack.ts`
- Create: `src/runtime/runtime-host.ts`
- Create: `tests/runtime-host.test.ts`

**Interfaces:**
- Consumes: `VoxLoomPaths`, a generic `RuntimeSessionStore`, and `GenericRunInput`; it does not consume `AgentDefinition`, `GroupInstallation`, or Channel types.
- Produces: `RuntimeHost.start(options)`, `run(input: GenericRunInput)`, `identity()`, and `close()`.

- [ ] **Step 1: Write the failing Runtime boundary test**

```ts
// tests/runtime-host.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway, intentResolution } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";

test("runs generic instructions without application identities", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-"));
  const paths = resolvePaths(root); mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  const decision = { schema_version: "flyclaw.intent.model-decision.v1", status: "resolved", goal: { goal: "Answer.", original_language_summary: "你好", constraints: [], requested_output: "brief response", referenced_turn_refs: [], referenced_resource_refs: [], grounding_scope: {} }, capability_requirements: [], path: { revision: 1, hypotheses: [], steps: [{ step_id: "respond", purpose: "answer directly", capability_requirement_ids: [], expected_observations: [], evidence_goal_ids: [], adaptable: true }], stop_conditions: [{ condition_id: "answered", kind: "goal_satisfied", description: "Answered." }], clarification_points: [] }, evidence_requirements: [], requested_effects: [], clarification: { required: false, question: "", reason_code: "" }, confidence: 0.99 };
  const digest = intentResolution.digestJson(intentResolution.dumpModelIntentDecision(intentResolution.makeModelIntentDecision(decision)));
  const turns: llmGateway.ModelStreamEvent[][] = [
    [{ kind: "model.request.started", payload: { request_id: "intent" } }, { kind: "model.content.delta", payload: { delta: JSON.stringify(decision) } }, { kind: "model.stop", payload: { reason: "stop" } }],
    [{ kind: "model.request.started", payload: { request_id: "coverage" } }, { kind: "model.content.delta", payload: { delta: JSON.stringify({ schema_version: "flyclaw.intent.model-coverage-review.v1", reviewed_resolution_digest: digest, verdict: "complete", omissions: [], clarification_question: "", confidence: 0.99 }) } }, { kind: "model.stop", payload: { reason: "stop" } }],
    [{ kind: "model.request.started", payload: { request_id: "answer" } }, { kind: "model.content.delta", payload: { delta: "你好，我是 VoxLoom。" } }, { kind: "model.stop", payload: { reason: "stop" } }],
  ];
  const scripted = new llmGateway.ScriptedCorpusGateway([...turns, ...turns]);
  class RecordingGateway implements llmGateway.ModelGateway {
    readonly requests: llmGateway.ModelRequest[] = [];
    constructor(private readonly delegate: llmGateway.ModelGateway) {}
    async *astream(request: llmGateway.ModelRequest) {
      this.requests.push(request);
      for await (const event of this.delegate.astream(request)) yield event;
    }
  }
  const gateway = new RecordingGateway(scripted);
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    const first = await host.run({ correlationId: "event-1", sessionScopeId: "scope-1", workspaceId: "workspace-1", instructionRevision: 1, instructions: ["Be concise."], modelId: "fixture:model", message: "你好" });
    const second = await host.run({ correlationId: "event-2", sessionScopeId: "scope-2", workspaceId: "workspace-2", instructionRevision: 1, instructions: ["Be concise."], modelId: "fixture:model", message: "你好" });
    expect(first.resultText).toBe("你好，我是 VoxLoom。");
    expect(second.runtimeSessionId).not.toBe(first.runtimeSessionId);
    expect(JSON.stringify(gateway.requests)).not.toContain("conversationId");
    expect(JSON.stringify(gateway.requests)).not.toContain("agentId");
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run the integration test and verify failure**

Run: `bun test tests/runtime-host.test.ts --timeout 30000`

Expected: FAIL because the embedded pack and `RuntimeHost` are missing.

- [ ] **Step 3: Embed and materialize one trusted assistant Task Pack**

```ts
// src/runtime/pack.ts
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function materializeRuntimePack(root: string): void {
  const intent = JSON.stringify({ schema_version: "flyclaw.host-intent-pack.v2", pack_id: "voxloom.assistant", version: "1.0.0", host_id: "voxloom", capability_definitions: [], invocation_definitions: [], defaults: {}, degraded_policy: { policy_id: "voxloom.clarify", version: "1.0.0", mode: "clarify", allowed_effects: [] }, provenance: {} });
  const digest = `sha256:${createHash("sha256").update(intent).digest("hex")}`;
  mkdirSync(join(root, "prompts"), { recursive: true }); mkdirSync(join(root, "intent"), { recursive: true });
  writeFileSync(join(root, "prompts", "task.md"), "# Task\nAnswer the user's request under the supplied host instructions.\n");
  writeFileSync(join(root, "intent", "host-intent-pack.json"), intent);
  writeFileSync(join(root, "pack.yaml"), ["schema: flyclaw.agent-pack.v1", "id: voxloom.assistant", "version: 1.0.0", "kind: task", "title: VoxLoom Assistant", "prompts:", "  - id: assistant", "    file: prompts/task.md", "    section: Task", "compatibility:", "  runtime: flyclaw.coding.v3", "strategy:", "  phases:", "    - understand", "    - respond", "intent_pack:", "  file: intent/host-intent-pack.json", "  schema: flyclaw.host-intent-pack.v2", `  digest: ${digest}`, ""].join("\n"));
}
```

- [ ] **Step 4: Implement one Runtime instance and per-installation sessions**

`src/runtime/runtime-host.ts` must import only public package namespaces:

```ts
import { inProcess, contracts, intentResolution, sessionManager, llmGateway } from "@aerie/agent-core";
```

Define the Channel-blind boundary before the class:

```ts
export interface GenericRunInput {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  instructions: string[];
  modelId: string;
  message: string;
}
export interface RuntimeRunResult {
  correlationId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  status: "completed" | "failed";
  resultText: string;
  errorText: string;
}
export interface RuntimeSessionStore {
  getRuntimeSession(sessionScopeId: string, instructionRevision: number): RuntimeSessionRecord | null;
  recordRuntimeSession(record: RuntimeSessionRecord): RuntimeSessionRecord;
}
```

Before `startInProcessRuntime`, materialize the pack and set `process.env.FLYCLAW_AGENT_PACK_ROOTS` to its directory. `ensureSession` creates `workspaces/<workspaceId>/runtime-root`, registers it, creates a read-only session, and persists the IDs before any run submission. Its storage key is `(sessionScopeId, instructionRevision)`, so an application binding or instruction revision cannot inherit another scope's transcript.

The session creation RPCs are:

```ts
const registered = rpcResult(await handle.dispatch("runtime.coding.register_repository", { path: workspaceRoot }));
const repositoryId = String((registered.repository as Record<string, unknown>).repository_id);
const created = rpcResult(await handle.dispatch("runtime.coding.create_session", {
  repository_id: repositoryId,
  contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
  requested_capabilities: ["read"],
}));
```

Submit exactly this generic request:

```ts
const clientRequestId = `voxloom:${input.correlationId}`;
const params = {
  session_id: session.runtimeSessionId,
  contract_version: sessionManager.AGENT_RUN_CODING_CONTRACT_VERSION,
  message: input.message,
  model_id: input.modelId,
  client_request_id: clientRequestId,
  host_id: "voxloom",
  requested_mode: "auto",
  instructions: input.instructions,
  negotiated_protocol_capabilities: [
    ...contracts.RUNTIME_INTENT_CAPABILITIES,
    ...intentResolution.RUNTIME_GOAL_CONTRACT_CAPABILITIES,
  ],
};
```

Recovery order is fixed: the dispatcher checks the VoxLoom `runs` row before calling this port; `RuntimeHost.run` then calls `runtime.coding.lookup_submission` with the stable session and `client_request_id`, and only a not-found result permits `runtime.coding.submit_run`. Follow events to terminal, then call `runtime.coding.get_run` and use `result.task.message` as the reply and `result.task.error` as the failure. Do not concatenate all `model.content.delta` frames because intent and coverage frames also use that event type.

Validate every RPC envelope with one helper:

```ts
function rpcResult(response: { status: number; payload: Record<string, unknown> }): Record<string, unknown> {
  if (response.status !== 200) throw new Error(String((response.payload.error as Record<string, unknown> | undefined)?.message ?? "Runtime RPC failed"));
  return response.payload.result as Record<string, unknown>;
}
```

- [ ] **Step 5: Run the Runtime test twice and commit**

Run: `bun test tests/runtime-host.test.ts --timeout 30000 && bun test tests/runtime-host.test.ts --timeout 30000 && bun run typecheck`

Expected: both runs PASS, each process starts one Runtime, and the answer is read from the terminal run document.

```bash
git add src/runtime/pack.ts src/runtime/runtime-host.ts tests/runtime-host.test.ts
git commit -m "feat: embed Flyclaw Runtime"
```

### Task 5: Provider-neutral Channel contract and DingTalk adapter

**Files:**
- Create: `src/channels/contracts.ts`
- Create: `src/channels/dingtalk/payload.ts`
- Create: `src/channels/dingtalk/openapi.ts`
- Create: `src/channels/dingtalk/adapter.ts`
- Create: `tests/fixtures/dingtalk/text-mentioned.json`
- Create: `tests/fixtures/dingtalk/rich-text.json`
- Create: `tests/dingtalk.test.ts`

**Interfaces:**
- Consumes: `ChannelConnection`, `ChannelEvent`, `OutboundMessage`, `CredentialStore`, and `Registry.acceptEvent`.
- Produces: `ChannelAdapter`, `InboundAcceptance`, `normalizeDingTalkCallback`, `DingTalkOpenApi`, and `DingTalkAdapter`.

- [ ] **Step 1: Add real-shape fixtures and failing normalization tests**

```json
// tests/fixtures/dingtalk/text-mentioned.json
{"conversationId":"cid-group-1","conversationType":"2","conversationTitle":"VoxLoom Test","msgId":"msg-1","senderStaffId":"staff-1","senderId":"sender-1","senderNick":"Fly","isInAtList":true,"msgtype":"text","text":{"content":" 帮我总结一下 "},"createAt":1787155200000,"sessionWebhook":"https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend?processQueryKey=secret","sessionWebhookExpiredTime":1787158800000,"robotCode":"robot-1"}
```

```json
// tests/fixtures/dingtalk/rich-text.json
{"conversationId":"cid-group-2","conversationType":"2","msgId":"msg-2","senderId":"sender-2","isInAtList":true,"msgtype":"richText","content":{"richText":[{"text":"第一段"},{"downloadCode":"ignored"},{"text":"第二段"}]},"createAt":1787155200000}
```

```ts
// tests/dingtalk.test.ts
import { expect, test } from "bun:test";
import mentioned from "./fixtures/dingtalk/text-mentioned.json";
import rich from "./fixtures/dingtalk/rich-text.json";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";

test("normalizes a verified group mention without retaining reply capability", () => {
  const result = normalizeDingTalkCallback("c1", JSON.stringify(mentioned), 1787155201000);
  expect(result.event.mentioned).toBe(true);
  expect(result.event.text).toBe("帮我总结一下");
  expect(JSON.stringify(result.event)).not.toContain("sessionWebhook");
  expect(result.replyCapability?.url).toStartWith("https://api.dingtalk.com/");
});

test("collects rich-text text and ignores attachments", () => {
  expect(normalizeDingTalkCallback("c1", JSON.stringify(rich), 1787155201000).event.text).toBe("第一段\n第二段");
});
```

- [ ] **Step 2: Run the DingTalk tests and verify failure**

Run: `bun test tests/dingtalk.test.ts`

Expected: FAIL because the provider implementation is missing.

- [ ] **Step 3: Define the Channel contract and callback parser**

```ts
// src/channels/contracts.ts
import type { ChannelConnection, ChannelEvent, OutboundMessage } from "../domain.ts";
export interface InboundAcceptance { inboxId: string; duplicate: boolean }
export interface SendTarget { connectionId: string; conversationId: string; inboundTransportEventId: string }
export interface SendReceipt { providerMessageId: string; mode: "reply_capability" | "proactive" }
export interface ChannelHealth { state: "stopped" | "connecting" | "ready" | "degraded"; detail: string; updatedAt: number }
export interface ChannelAdapter {
  connect(connection: ChannelConnection): Promise<void>;
  disconnect(connectionId: string): Promise<void>;
  send(target: SendTarget, message: OutboundMessage): Promise<SendReceipt>;
  health(connectionId: string): ChannelHealth;
}
export type AcceptInbound = (event: ChannelEvent) => Promise<InboundAcceptance>;
```

`normalizeDingTalkCallback(connectionId, data, receivedAt)` must parse JSON as `unknown`, validate required string fields, map `conversationType === "2"` to `group`, require `isInAtList === true` for mention, and return `{event, replyCapability}`. The reply capability type stays in `payload.ts` and contains only `{url, expiresAt, robotCode}`; it is never included in `ChannelEvent`. Accept a reply URL only when it is HTTPS and its hostname is exactly `api.dingtalk.com` or `oapi.dingtalk.com`; reject all other schemes and hosts before any network call.

- [ ] **Step 4: Implement reply-capability and proactive OpenAPI delivery**

Use native `fetch` for the short-lived `sessionWebhook`. For restart/expiry fallback, use the official generated SDK behind `DingTalkOpenApi`:

```ts
import DingTalk from "@alicloud/dingtalk";
import { Config } from "@alicloud/openapi-client";
import { RuntimeOptions } from "@alicloud/tea-util";

const robot = DingTalk.robot_1_0;
const client = new robot.default(new Config({ protocol: "https", regionId: "central" }));
const headers = new robot.OrgGroupSendHeaders({ xAcsDingtalkAccessToken: accessToken });
const request = new robot.OrgGroupSendRequest({
  msgKey: message.format === "markdown" ? "sampleMarkdown" : "sampleText",
  msgParam: JSON.stringify(message.format === "markdown" ? { title: "VoxLoom", text: message.text } : { content: message.text }),
  openConversationId: conversationId,
  robotCode,
});
const response = await client.orgGroupSendWithOptions(request, headers, new RuntimeOptions({ autoretry: false }));
if (response.statusCode !== 200 || !response.body?.processQueryKey) throw new Error(`DingTalk proactive send failed with status ${response.statusCode ?? 0}`);
```

The access-token supplier may call `DWClient.getAccessToken()` but caches the token for 90 minutes and never logs it. `send` uses the in-memory reply capability only when `Date.now() < expiresAt - 5_000`; otherwise it deletes that capability and calls the proactive wrapper with the persisted connection `robotCode` and `conversationId`.

- [ ] **Step 5: Implement Stream callback lifecycle and durable-before-ack**

`DingTalkAdapter` owns `Map<connectionId, DWClient>` and an in-memory `Map<connectionId\0transportEventId, ReplyCapability>`. Register chatbot callbacks with the official topic and this ordering:

```ts
import { DWClient, EventAck, TOPIC_ROBOT } from "dingtalk-stream";

client.registerCallbackListener(TOPIC_ROBOT, async (frame) => {
  const normalized = normalizeDingTalkCallback(connection.connectionId, frame.data, Date.now());
  const accepted = await this.acceptInbound(normalized.event);
  if (normalized.replyCapability) this.capabilities.set(capabilityKey(normalized.event), normalized.replyCapability);
  client.socketCallBackResponse(frame.headers.messageId, { accepted: true, duplicate: accepted.duplicate });
});
client.registerAllEventListener(() => ({ status: EventAck.SUCCESS }));
await client.connect();
```

Construct `DWClient` with `{autoReconnect:true, debug:false, maxPendingCallbackHandlers:20, maxPendingEventHandlers:20}`. The selected SDK bounds exponential reconnect delay from 1 second to 60 seconds with jitter; `health()` reads the client's public `connected/reconnecting` state so recovery becomes visible without a restart. Do not catch a storage failure inside the callback: no response frame means DingTalk retries. Initial connection failures update only that connection's health; `AppHost` absorbs the rejection. `disconnect()` calls the SDK's synchronous `disconnect()` and removes only that connection's in-memory capabilities. All health/error text passes through redaction, and raw SDK frames are never logged.

- [ ] **Step 6: Verify SDK isolation, tests, typecheck, and compile probe**

Run: `bun test tests/dingtalk.test.ts && bun run typecheck && bun run compile`

Expected: tests PASS; no file outside `src/channels/dingtalk/` imports `dingtalk-stream` or `@alicloud/dingtalk`; the official Node SDK bundles into `dist/voxloom`.

Run: `if rg -n "dingtalk-stream|@alicloud/dingtalk|DWClient|RobotMessage" src --glob '!src/channels/dingtalk/**'; then exit 1; else echo "SDK boundary clean"; fi`

Expected: no matches.

```bash
git add src/channels tests/fixtures/dingtalk tests/dingtalk.test.ts
git commit -m "feat: add DingTalk channel adapter"
```

### Task 6: Discovery, dynamic binding router, exactly-once dispatch, and delivery retry

**Files:**
- Create: `src/dispatch/dispatcher.ts`
- Create: `tests/helpers/dispatch-fixture.ts`
- Create: `tests/dispatcher.test.ts`

**Interfaces:**
- Consumes: `Registry`, `RuntimeHost.run`, `ChannelAdapter.send`, and current Agent/installation rows.
- Produces: `Dispatcher.start()`, `tick(now?)`, `stop()`, and deterministic retry transitions.

- [ ] **Step 1: Write the failing multi-group and duplicate-dispatch tests**

```ts
// tests/dispatcher.test.ts
import { expect, test } from "bun:test";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("one connection routes two groups to different Agents exactly once", async () => {
  const fixture = makeDispatchFixture();
  const a = fixture.bind("group-a", "Agent A", "Instruction A");
  const b = fixture.bind("group-b", "Agent B", "Instruction B");
  fixture.acceptMention("group-a", "event-a", "question a");
  fixture.acceptMention("group-b", "event-b", "question b");
  fixture.acceptMention("group-a", "event-a", "question a");
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(); await dispatcher.tick(); await dispatcher.tick();
  expect(fixture.runtime.calls.map((call) => [call.sessionScopeId, call.instructions[0]]))
    .toEqual([[a.installationId, "Instruction A"], [b.installationId, "Instruction B"]]);
  expect(fixture.channel.sent).toHaveLength(2);
});

test("unbound and non-mentioned group events never reach Runtime", async () => {
  const fixture = makeDispatchFixture();
  fixture.accept("unbound", "event-1", true);
  fixture.bind("bound", "Agent", "Instruction");
  fixture.accept("bound", "event-2", false);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(); await dispatcher.tick();
  expect(fixture.runtime.calls).toHaveLength(0);
});

test("outbound retry uses the persisted answer without rerunning Runtime", async () => {
  const fixture = makeDispatchFixture({ failFirstSend: true });
  fixture.bind("group-a", "Agent", "Instruction"); fixture.acceptMention("group-a", "event-a", "question");
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1000); await dispatcher.tick(2000);
  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.channel.sent).toHaveLength(2);
});
```

Add the concrete test harness used above:

```ts
// tests/helpers/dispatch-fixture.ts
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter, ChannelHealth, SendReceipt, SendTarget } from "../../src/channels/contracts.ts";
import type { GenericRunInput } from "../../src/runtime/runtime-host.ts";
import type { OutboundMessage } from "../../src/domain.ts";
import { Registry } from "../../src/storage/registry.ts";
import type { RuntimeRunResult } from "../../src/runtime/runtime-host.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

class FakeRuntime {
  readonly calls: GenericRunInput[] = [];
  async run(input: GenericRunInput): Promise<RuntimeRunResult> {
    this.calls.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: `session:${input.sessionScopeId}`, runtimeRunId: `run:${input.correlationId}`, status: "completed", resultText: `answer:${input.message}`, errorText: "" };
  }
}

class FakeChannel implements ChannelAdapter {
  readonly sent: Array<{ target: SendTarget; message: OutboundMessage }> = [];
  constructor(private failuresRemaining: number) {}
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  health(): ChannelHealth { return { state: "ready", detail: "fixture", updatedAt: 0 }; }
  async send(target: SendTarget, message: OutboundMessage): Promise<SendReceipt> {
    this.sent.push({ target, message });
    if (this.failuresRemaining-- > 0) throw new Error("fixture outbound failure");
    return { providerMessageId: `sent:${this.sent.length}`, mode: "proactive" };
  }
}

export function makeDispatchFixture(options: { failFirstSend?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dispatch-")); roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registry.createConnection({ connectionId: "c1", displayName: "D", clientId: `app-${crypto.randomUUID()}`, robotCode: "robot", secretRef: "dingtalk/c1", secretGeneration: 1 });
  const runtime = new FakeRuntime();
  const channel = new FakeChannel(options.failFirstSend ? 1 : 0);
  const event = (conversationId: string, transportEventId: string, mentioned: boolean, text = "question") => ({ provider: "dingtalk" as const, connectionId: "c1", transportEventId, conversationId, conversationKind: "group" as const, conversationTitle: conversationId, senderId: "user", senderDisplayName: "User", mentioned, messageType: "text" as const, text, occurredAt: 1, receivedAt: 1 });
  return {
    registry, runtime, channel,
    dependencies: { registry, runtime, channels: channel, workerId: "fixture-worker", leaseMs: 100, maxAttempts: 3 },
    bind(conversationId: string, displayName: string, instructions: string) {
      registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
      const agent = registry.createAgent({ displayName, instructions, modelId: "fixture:model", capabilityPacks: ["assistant"] });
      return registry.bindGroup("c1", conversationId, agent.agentId, null);
    },
    accept(conversationId: string, transportEventId: string, mentioned: boolean) { return registry.acceptEvent(event(conversationId, transportEventId, mentioned)).inboxId; },
    acceptMention(conversationId: string, transportEventId: string, text: string) { return registry.acceptEvent(event(conversationId, transportEventId, true, text)).inboxId; },
  };
}
```

- [ ] **Step 2: Run the dispatcher tests and verify failure**

Run: `bun test tests/dispatcher.test.ts`

Expected: FAIL because `Dispatcher` is missing.

- [ ] **Step 3: Implement the inbox state machine**

Define narrow ports so tests do not start the real SDK or Runtime:

```ts
export interface RuntimePort { run(input: GenericRunInput): Promise<RuntimeRunResult> }
export interface DispatcherDependencies { registry: Registry; runtime: RuntimePort; channels: ChannelAdapter; workerId: string; leaseMs: number; maxAttempts: number }
```

`tick(now = Date.now())` processes at most one inbox claim and then at most one outbound claim, so delivery can occur in the same tick without coupling the two durable state machines. The inbox branch order is exact:

1. Parse the stored `ChannelEvent`.
2. Upsert discovery for all authenticated group events.
3. If no installation exists, mark handled and enqueue one setup hint only when `setup_hint_at` is null or older than 24 hours.
4. If installation or Agent is disabled, mark handled without fallback.
5. If the event is not a group, not verified-mentioned, unsupported, or has empty text, mark handled without Runtime.
6. Reuse a completed/failed `runs` row by `inbox_id`; otherwise call `RuntimePort.run` once with the stable inbox ID.
7. Persist the terminal run result before inserting the unique outbound row.
8. Mark inbox completed; outbound delivery is a separate claim path.
9. A failed Runtime attempt transitions to `retry` with `available_at = now + min(60_000, 1000 * 2 ** attempt_count)` until `maxAttempts`, then persists a safe failure reply.
10. A failed outbound attempt updates only `outbound`; it never changes `runs` or `inbox` back to executable.

Use current database reads on every event, so `group bind/unbind` changes apply without process restart.

Compile the selected application records into the Runtime port with no application object crossing the boundary:

```ts
const runtimeInput: GenericRunInput = {
  correlationId: inbox.inboxId,
  sessionScopeId: installation.installationId,
  workspaceId: installation.workspaceId,
  instructionRevision: installation.revision,
  instructions: [agent.instructions],
  modelId: agent.modelId,
  message: event.text,
};
const result = await this.runtime.run(runtimeInput);
this.registry.recordRun({
  inboxId: inbox.inboxId,
  installationId: installation.installationId,
  runtimeSessionId: result.runtimeSessionId,
  runtimeRunId: result.runtimeRunId,
  status: result.status,
  resultText: result.resultText,
  errorText: result.errorText,
});
this.registry.enqueueOutbound({
  inboxId: inbox.inboxId,
  connectionId: event.connectionId,
  conversationId: event.conversationId,
  inboundTransportEventId: event.transportEventId,
  body: { text: result.status === "completed" ? result.resultText : "这次没有顺利完成，请稍后再试。", format: "text" },
  availableAt: Date.now(),
});
```

The rate-limited setup hint text is: `这个群还没有绑定 VoxLoom Agent。管理员可以先运行 voxloom group discovered，再用 voxloom group bind 完成绑定。`

- [ ] **Step 4: Add crash-window recovery assertions**

Extend `tests/dispatcher.test.ts` with:

```ts
test("reclaims an expired processing lease and reuses a persisted run", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Agent", "Instruction");
  const inboxId = fixture.acceptMention("group-a", "event-a", "question");
  fixture.registry.claimInbox("crashed-worker", 0, 10);
  fixture.registry.recordRun({ inboxId, installationId: installation.installationId, runtimeSessionId: "session-1", runtimeRunId: "run-1", status: "completed", resultText: "persisted answer", errorText: "" });
  await new Dispatcher(fixture.dependencies).tick(20);
  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent[0]?.message.text).toBe("persisted answer");
});
```

Run: `bun test tests/dispatcher.test.ts`

Expected: all routing, retry, and recovery tests PASS.

- [ ] **Step 5: Run focused and full tests, then commit**

Run: `bun test tests/registry.test.ts tests/dispatcher.test.ts && bun test && bun run typecheck`

Expected: all tests PASS and TypeScript exits 0.

```bash
git add src/dispatch/dispatcher.ts src/storage/registry.ts tests/dispatcher.test.ts
git commit -m "feat: route durable group mentions"
```

### Task 7: Operator CLI and one-process application lifecycle

**Files:**
- Create: `src/app.ts`
- Create: `src/cli.ts`
- Create: `src/main.ts`
- Create: `tests/cli.test.ts`

**Interfaces:**
- Consumes: `resolvePaths`, `Registry`, `CredentialStore`, `RuntimeHost`, `DingTalkAdapter`, and `Dispatcher`.
- Produces: the approved `voxloom` commands, `AppHost.start/close`, signal-safe `serve`, machine-readable `--json`, and `doctor` diagnostics.

- [ ] **Step 1: Write failing CLI service tests**

```ts
// tests/cli.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";

test("initializes and creates two distinct Agents", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-cli-"));
  expect((await runCli(["--data-dir", dataDir, "init", "--json"])).code).toBe(0);
  const first = await runCli(["--data-dir", dataDir, "agent", "add", "--name", "Helper", "--model", "fixture:model", "--instructions", "Answer briefly.", "--json"]);
  const second = await runCli(["--data-dir", dataDir, "agent", "add", "--name", "Coder", "--model", "fixture:model", "--instructions", "Read only.", "--json"]);
  expect(JSON.parse(first.stdout).agentId).not.toBe(JSON.parse(second.stdout).agentId);
});

test("never accepts a ClientSecret command-line flag", async () => {
  const result = await runCli(["channel", "add", "--name", "D", "--client-id", "app", "--robot-code", "robot", "--client-secret", "leak"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("unknown option --client-secret");
  expect(result.stderr).not.toContain("leak");
});
```

- [ ] **Step 2: Run the CLI tests and verify failure**

Run: `bun test tests/cli.test.ts`

Expected: FAIL because `runCli` does not exist.

- [ ] **Step 3: Implement exact command grammar and secret acquisition**

Support these commands and no secret-valued CLI option:

```text
voxloom [--data-dir PATH] init [--json]
voxloom [--data-dir PATH] agent add --name NAME --model MODEL --instructions TEXT [--json]
voxloom [--data-dir PATH] agent list|show|enable|disable ... [--json]
voxloom [--data-dir PATH] channel add --name NAME --client-id ID --robot-code CODE [--json]
voxloom [--data-dir PATH] channel list|show|enable|disable|status ... [--json]
voxloom [--data-dir PATH] group discovered|list|show ... [--json]
voxloom [--data-dir PATH] group bind --connection ID --conversation ID --agent ID [--expected-revision N] [--json]
voxloom [--data-dir PATH] group unbind --installation ID --expected-revision N [--json]
voxloom [--data-dir PATH] serve
voxloom [--data-dir PATH] doctor [--deep] [--json]
```

For `channel add`, read `VOXLOOM_DINGTALK_CLIENT_SECRET` first. If absent and stdin is a TTY, use raw mode to read masked input; otherwise return exit code 2. Store the secret, persist only `secretRef`, then delete the environment value from any diagnostic context. Command errors return `{code:2, stdout:"", stderr:redactedMessage}` rather than terminating inside `runCli`.

- [ ] **Step 4: Implement process lifecycle and independent degradation**

```ts
// src/app.ts public shape
export class AppHost {
  static async start(paths: VoxLoomPaths): Promise<AppHost>;
  readonly readiness: { storage: "ready"; runtime: "ready"; channels: Record<string, ChannelHealth> };
  close(): Promise<void>;
}
```

Startup order is registry migration, Runtime pack/model preflight, one Runtime, Dispatcher, then one adapter client per enabled connection. `Promise.allSettled` starts connections; a rejected connection records `degraded` and does not close Runtime or other clients. Shutdown stops dispatcher claims, disconnects all clients, waits for in-flight ticks, closes Runtime, then closes SQLite.

`doctor` checks paths, credential file mode, Runtime model catalog readability, Task Pack materialization, local Runtime package identity, duplicate ClientIDs, and enabled connection secret availability. Output contains Runtime version/build ID plus `BUILD_INFO.runtimeSourceRevision` and the two compiled SDK version constants, but no credential values.

`doctor --deep` additionally creates an isolated temporary registry below the data directory, writes a fixture Runtime model catalog, starts the real in-process Runtime with a scripted `ModelGateway`, registers two fixture Agents, binds two discovered fixture groups, dispatches two mentioned events through a fake Channel adapter, and verifies two different replies. It removes the temporary registry after recording `{deepVerticalLoop:"passed", runtimeMode:"in_process", sidecarProcessesStarted:0}`. This uses the same `RuntimeHost` and `Dispatcher`; only credentials and network transport are fakes.

On a fresh `init`, `doctor --deep` may report `configuredRuntimeModel:"not_configured"` because production model configuration stays Runtime-owned; the command exits 0 when the isolated deep loop passes. Plain `doctor` exits nonzero when an enabled live configuration is not runnable.

- [ ] **Step 5: Wire `main.ts`, signals, help, and tests**

```ts
// src/main.ts
#!/usr/bin/env bun
import { runCli } from "./cli.ts";
const result = await runCli(Bun.argv.slice(2));
if (result.stdout) process.stdout.write(`${result.stdout}\n`);
if (result.stderr) process.stderr.write(`${result.stderr}\n`);
process.exitCode = result.code;
```

For `serve`, `runCli` waits on a promise resolved by `SIGINT` or `SIGTERM`, invokes `AppHost.close()` once, and then returns 0. Add help text containing the grammar above.

Run: `bun test tests/cli.test.ts && bun run typecheck`

Expected: CLI tests PASS; secret values are absent from stderr and snapshots.

```bash
git add src/app.ts src/cli.ts src/main.ts tests/cli.test.ts src/storage/registry.ts
git commit -m "feat: add VoxLoom operator CLI"
```

### Task 8: Compiled-binary smoke gate and live DingTalk receipt

**Files:**
- Create: `scripts/smoke-compiled.ts`
- Create: `scripts/live-dingtalk-gate.ts`
- Create: `docs/verification/live-dingtalk-gate.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: compiled `dist/voxloom`, CLI JSON output, the isolated `doctor --deep` fixture, and live credentials from protected environment variables.
- Produces: reproducible local verification and a redacted `receipts/live-<timestamp>.json` compatibility receipt.

- [ ] **Step 1: Write the compiled smoke script before the binary gate passes**

```ts
// scripts/smoke-compiled.ts
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "voxloom-compiled-"));
const sourceFreeCwd = join(root, "empty"); mkdirSync(sourceFreeCwd);
const binary = join(import.meta.dir, "..", "dist", "voxloom");
const init = Bun.spawnSync([binary, "--data-dir", join(root, "data"), "init", "--json"], { cwd: sourceFreeCwd, env: { PATH: process.env.PATH ?? "" } });
if (init.exitCode !== 0) throw new Error(new TextDecoder().decode(init.stderr));
const doctor = Bun.spawnSync([binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"], { cwd: sourceFreeCwd, env: { PATH: process.env.PATH ?? "" } });
if (doctor.exitCode !== 0) throw new Error(new TextDecoder().decode(doctor.stderr));
const report = JSON.parse(new TextDecoder().decode(doctor.stdout));
if (report.binaryMode !== "compiled" || report.runtimeMode !== "in_process" || report.sidecarProcessesStarted !== 0 || report.runtimePack !== "ready" || report.deepVerticalLoop !== "passed") throw new Error(`compiled smoke failed: ${JSON.stringify(report)}`);
console.log(JSON.stringify({ status: "passed", binary, dataDir: join(root, "data") }));
```

- [ ] **Step 2: Run the compile and smoke test and fix only packaging failures**

Run: `bun run compile && bun run smoke:compiled`

Expected: the script prints one JSON object with `status:"passed"`; it runs from an empty directory with no source tree and observes no Python child.

- [ ] **Step 3: Add the live gate runner and redacted receipt schema**

`scripts/live-dingtalk-gate.ts` must require `VOXLOOM_DINGTALK_CLIENT_ID`, `VOXLOOM_DINGTALK_CLIENT_SECRET`, `VOXLOOM_DINGTALK_ROBOT_CODE`, and `VOXLOOM_RUNTIME_CONFIG_DIR` containing valid Runtime model and credential documents. It starts the compiled binary in a fresh data directory, copies those Runtime documents with owner-only permissions, guides the operator through discovery and binding, and writes only this schema:

```ts
interface LiveReceipt {
  schemaVersion: "voxloom.dingtalk-live.v1";
  startedAt: string;
  completedAt: string;
  binarySha256: string;
  voxloomGitSha: string;
  runtime: { version: string; buildId: string; sourceRevision: string };
  sdk: { dingtalkStream: "2.1.7-beta.1"; dingtalkOpenApi: "2.2.46" };
  connectionId: string;
  conversationIdSha256: string[];
  checks: {
    streamConnected: boolean;
    discoveredBeforeBind: boolean;
    mentionedReply: boolean;
    twoGroupsDifferentAgents: boolean;
    duplicateCallbackSingleRun: boolean;
    reconnectRecovered: boolean;
    restartPreservedBinding: boolean;
    nonMentionDelivered: "yes" | "no" | "not_observed";
  };
  runs: Array<{ inboxId: string; runtimeRunId: string; outboundStatus: string }>;
  status: "passed" | "failed";
}
```

Hash both `conversationId` values with SHA-256, omit ClientID, omit all URLs/tokens, and write the receipt with mode `0600`.

- [ ] **Step 4: Document the exact live interaction**

`docs/verification/live-dingtalk-gate.md` must instruct the operator to:

1. Configure one internal DingTalk robot for Stream mode and add it to two test groups.
2. Export credentials through the three protected environment variables; never paste ClientSecret into a CLI argument.
3. Provide a valid Flyclaw `runtime-models.json` and `runtime-credentials.json` under the gate's fresh Runtime data directory.
4. Start `bun scripts/live-dingtalk-gate.ts`.
5. Mention the robot in group A, bind the discovered conversation to Agent A, and mention again.
6. Repeat for group B with Agent B and confirm the responses reflect different instructions.
7. Replay the captured callback fixture ID and confirm one run row.
8. Interrupt network access, restore it, and wait for connection health to return to ready.
9. Restart the binary and mention again without rebinding.
10. Send one non-mentioned group message and record observation only; a negative result does not fail Slice 1.

- [ ] **Step 5: Run the complete automated gate**

Run: `bun install --frozen-lockfile && bun run verify`

Expected: all unit/integration tests PASS, typecheck exits 0, the binary compiles, and compiled smoke prints `status:"passed"`.

Run: `git status --short && git diff --check`

Expected: only the intended Task 8 files are uncommitted and `git diff --check` prints nothing.

- [ ] **Step 6: Commit the verification gate**

```bash
git add package.json scripts/smoke-compiled.ts scripts/live-dingtalk-gate.ts docs/verification/live-dingtalk-gate.md
git commit -m "test: gate VoxLoom DingTalk binary"
```

### Task 9: Final Slice 1 acceptance audit

**Files:**
- Modify only files implicated by a failing acceptance check.
- Create: `docs/verification/2026-08-20-slice-1-automated-receipt.md`

**Interfaces:**
- Consumes: all prior tasks and the design spec acceptance criteria.
- Produces: one immutable local receipt that separates automated evidence from the credentialed live gate.

- [ ] **Step 1: Run source-boundary and secret scans**

Run: `if rg -n "agent_id|connection_id|conversation_id|clientSecret|sessionWebhook" src/runtime; then exit 1; else echo "Runtime boundary clean"; fi`

Expected: no application identity or provider secret field appears in `src/runtime`; generic local variable names used only to map storage results are acceptable only outside the Runtime request object.

Run: `if rg -n "dingtalk-stream|@alicloud/dingtalk|DWClient" src --glob '!src/channels/dingtalk/**'; then exit 1; else echo "SDK boundary clean"; fi`

Expected: no matches.

Run: `rg -n "ClientSecret|access_token|sessionWebhook|wss://" receipts docs/verification --glob '*.json' --glob '*.md'`

Expected: only field-name documentation appears; no credential value or live URL appears.

- [ ] **Step 2: Run full verification from a clean dependency install**

Run: `bun install --frozen-lockfile && bun run verify`

Expected: exit 0 with all tests passing and one compiled binary at `dist/voxloom`.

- [ ] **Step 3: Record automated evidence without overstating live status**

Create `docs/verification/2026-08-20-slice-1-automated-receipt.md` containing the current VoxLoom SHA, Flyclaw Runtime SHA, Bun version, pinned SDK versions, test counts, binary SHA-256, compile/smoke commands, and these separate conclusions:

```text
Automated gate: PASS or FAIL with exact evidence.
Live DingTalk gate: NOT RUN until a credentialed receipt exists, or PASS with the receipt path.
Passive non-mention observation: UNPROVEN unless the live receipt says yes.
Publication: local commits only unless an explicit push is authorized.
```

- [ ] **Step 4: Check repository state and commit the receipt**

Run: `git diff --check && git status --short && git log --oneline --decorate -12`

Expected: no whitespace errors; the log contains one reviewable commit per task; no remote publication is claimed.

```bash
git add docs/verification/2026-08-20-slice-1-automated-receipt.md
git commit -m "docs: record VoxLoom Slice 1 evidence"
```
