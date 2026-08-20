# VoxLoom local administration console design

**Date:** 2026-08-21

**Status:** Approved implementation direction for Slice 5

## 1. Purpose

Slice 5 gives a non-technical local operator one coherent place to create
reusable Agent definitions, connect Channels, discover and bind conversations,
attach isolated knowledge and coding workspaces, and inspect attributable
background tasks and completion notifications.

The console is a presentation layer over the same revision-checked application
operations used by the CLI. It never writes SQLite or credential files
directly, never creates a second configuration model, and never moves Agent,
Channel, installation, knowledge, or provider concepts into Flyclaw Runtime.

The product remains one compiled TypeScript executable. The console introduces
no Python, Node sidecar, worker binary, external web service, or cloud control
plane.

## 2. Product objects shown to the operator

The console keeps the existing object model visible rather than hiding it
behind ambiguous “bot” terminology:

- **Agent definition** — a reusable type with model, instructions,
  `assistant`/`coding` capabilities, limits, enabled state, and revision;
- **Channel connection** — DingTalk today and future providers through the
  same Channel boundary, with connection health and default Agent;
- **Discovered conversation** — a direct chat or group observed by a Channel;
- **Installation** — one conversation's isolated running instance and
  workspace, with Agent revision policy and lifecycle;
- **Knowledge** — immutable static releases and reviewed dynamic candidates
  owned by one installation;
- **Coding workspace** — an operator-authorized local repository root; and
- **Coding task** — actor-attributed durable work with Runtime children,
  integration, result, events, and completion-notification status.

One Agent definition may appear in many installations. The UI always labels
the distinction: “Reusable Agent” versus “Conversation installation.”

## 3. Primary setup flow

The first-run workbench uses one guided path:

```text
Create reusable Agent
        ↓
Add Channel connection and card/reaction configuration
        ↓
Start or confirm Stream health
        ↓
Discover a direct chat or group
        ↓
Choose Agent revision policy, knowledge, and coding workspace
        ↓
Review isolation boundary
        ↓
Bind installation
```

The review step says explicitly that the selected group receives a private
workspace and cannot see another installation's knowledge or tasks. Coding is
shown as an Agent capability plus a separate pre-authorized repository, never
as a path supplied by a chat member.

Direct chats created from a connection default Agent appear automatically in
the installation list. The console never silently rebinds an existing direct
installation when the connection default changes.

## 4. Information architecture and visual direction

The aesthetic is an editorial “operations loom,” not a generic SaaS dashboard:

- warm paper and charcoal surfaces with a strong cobalt thread color and a
  sharp chartreuse operational accent;
- a narrow vertical thread rail showing the current object path;
- large typographic object names, compact evidence labels, and restrained
  status color;
- interlocking cards that visually connect Agent → installation → capabilities
  rather than a uniform grid of anonymous metrics; and
- motion only for initial reveal, navigation continuity, save confirmation, and
  live health/task changes.

The interface remains keyboard accessible, responsive down to a tablet-sized
viewport, respects reduced-motion preference, and never relies on color alone
for state.

The top-level views are:

1. **Overview** — readiness, active installations, open tasks, failed
   notifications, and a recommended next action;
2. **Agents** — reusable definitions, capability chips, revisions, limits, and
   enable/disable/edit actions;
3. **Channels & conversations** — connection health, default Agent, discovered
   groups/direct chats, and the binding flow;
4. **Installations** — lifecycle, revision policy, bound knowledge/coding root
   digest, rebind/pause/resume/unbind actions;
5. **Knowledge** — installation-scoped static releases and dynamic candidates;
6. **Coding workspaces** — authorized roots and revisions; and
7. **Tasks** — aggregate state board, installation-scoped list, exact task
   attribution, parent/child receipts, integration, events, cancellation,
   retry, and notification state.

## 5. Local serving and security

`voxloom console` serves the embedded UI and JSON API on loopback only. The
default listener is `127.0.0.1` with an operator-selectable port. Binding a
non-loopback address is rejected in Slice 5.

At startup, the process creates an in-memory random console token and prints an
open URL containing that token in the URL fragment. The fragment is read by
the browser application and sent in an `Authorization: Bearer` header; it is
not included in HTTP request URLs or persisted. API requests also require an
allowed loopback `Origin` and JSON content type for mutations. Responses use
`Cache-Control: no-store`, a restrictive Content Security Policy, no framing,
and no cross-origin access.

ClientSecret has a write-only field. The browser sends it in one JSON request;
the service passes it to the credential application operation, clears its
local reference, and never returns or logs it. Connection responses expose
only secret generation and health metadata.

The console may run while `voxloom serve` is active because both use the same
durable services and SQLite concurrency rules. It is an operator invocation of
the same executable, not an application worker or Runtime sidecar.

## 6. Shared application service boundary

Slice 5 extracts an `AdminService` used by both CLI and HTTP handlers. The
service owns validation, revision checks, isolation lookup, redaction, and
result shaping. Persistence types remain behind it.

The console operations are:

### Read operations

- overview/readiness aggregates;
- list/show Agent definitions and immutable revisions;
- list/show Channel connections and health;
- list discovered conversations and installations;
- list/show coding workspaces;
- installation-scoped knowledge bundles and dynamic candidates;
- aggregate or installation-scoped task lists; and
- exact task detail with attribution, events, Runtime receipts, integration,
  and notification.

### Revision-checked mutations

- create/update/enable/disable Agent;
- add/configure/enable/disable Channel connection;
- create/enable/disable coding workspace;
- bind/pause/resume/rebind/unbind-retain installation;
- import/disable static knowledge and edit/confirm/reject dynamic candidates;
  and
- cancel/retry coding task.

Every update request includes `expectedRevision`. A stale request returns HTTP
`409` with a safe conflict code and the latest non-sensitive revision; the UI
refreshes the object and asks the operator to review, never silently retries a
mutation.

## 7. HTTP API and response rules

The API is versioned below `/api/admin/v1`. Resource routes use stable UUIDs or
opaque task IDs. Mutations use `POST` for commands and `PATCH` for
revision-checked configuration updates. Unknown fields fail closed.

Representative routes are:

```text
GET    /api/admin/v1/overview
GET    /api/admin/v1/agents
POST   /api/admin/v1/agents
PATCH  /api/admin/v1/agents/:id
GET    /api/admin/v1/channels
POST   /api/admin/v1/channels
PATCH  /api/admin/v1/channels/:id
GET    /api/admin/v1/conversations/discovered
GET    /api/admin/v1/installations
POST   /api/admin/v1/installations/bind
POST   /api/admin/v1/installations/:id/pause|resume|rebind|unbind
GET    /api/admin/v1/coding-workspaces
POST   /api/admin/v1/coding-workspaces
GET    /api/admin/v1/installations/:id/knowledge
GET    /api/admin/v1/tasks?installationId=&state=
GET    /api/admin/v1/tasks/:id
POST   /api/admin/v1/tasks/:id/cancel|retry
```

Unscoped task responses contain only counts. Installation-scoped task lists
contain IDs, states, revisions, timestamps, and digests but no actor or request
content. Exact task detail is the intentional attribution surface.

Error responses contain a stable code, a short operator-safe message, and an
optional current revision. They never include SQL, filesystem stacks,
credentials, provider responses, task error internals, or raw Runtime errors.

## 8. Live updates

Slice 5 uses bounded polling rather than introducing a new event bus. Overview,
connection health, and task state refresh while the tab is visible. Polling
pauses when hidden and backs off after errors. Mutations update local state only
after the server confirms the new revision.

No polling endpoint returns message content or cross-installation task detail.

## 9. Failure and empty states

- No Agents: show one primary action, “Create your first reusable Agent.”
- No Channel: explain that a Channel connects many isolated conversations.
- No discovery: instruct the operator to add and mention the robot; do not offer
  a free-form conversation ID field.
- Missing card/reaction configuration: show degraded health and link to exact
  setup fields.
- Revision conflict: preserve unsaved form values, show what changed, and
  require an explicit resubmit against the new revision.
- Broken installation workspace: show degraded state without paths or content.
- Task/notification failure: show safe status and exact-detail navigation; do
  not place internal error strings on the overview.
- Network loss: keep the last read-only view, mark it stale, and disable
  mutations until the local API returns.

## 10. Verification and acceptance

Automated acceptance must prove:

- the console binds loopback only and rejects non-loopback addresses;
- unauthenticated, wrong-origin, non-JSON, and unknown-field mutations fail;
- ClientSecret never appears in API responses, logs, HTML, build metadata, or
  receipts;
- API and CLI invoke the same `AdminService` operations and revision conflicts;
- Agent create/edit/capability/limit flows round-trip;
- Channel add/configure and discovered-conversation bind round-trip;
- one Agent can bind multiple installations without merging their workspaces;
- stale bind/rebind/pause/task commands return `409` and do not mutate;
- default task overview and installation task lists do not expose attribution,
  request content, repository paths, or secrets;
- exact task detail shows the correct actor, request digest, children,
  integration, events, and notification state;
- the responsive UI renders every primary empty, ready, degraded, conflict,
  and task state without console errors;
- the compiled source-free smoke loads HTML, authenticates the API, performs a
  revision-checked Agent mutation, and observes the new revision; and
- the sampled compiled process tree remains free of Python and sidecars.

Visual review must cover desktop and narrow viewport screenshots, keyboard
focus, reduced motion, contrast, long Chinese/English names, empty states, and
task detail density.

## 11. Acceptance boundary

Console source tests and compiled local HTTP/UI tests prove the local product
surface only. They do not prove real DingTalk credentials, callbacks, card
rendering, reactions, proactive delivery, or future Feishu support. Those
remain Channel-specific live gates.

Slice 5 is complete only after its implementation plan, shared-service tests,
browser/API tests, compiled-binary smoke, visual review, and immutable receipt
all pass. This design document alone is not implementation evidence.
