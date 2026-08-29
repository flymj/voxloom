# DingTalk Agent and installation operations

VoxLoom separates a reusable **Agent definition** from a conversation-specific
**installation**. One Agent can back many groups, but each group keeps a
different workspace and cannot read another group's knowledge, messages,
coding tasks, actor attribution, or notification state.

## 1. Create Agent definitions

An Agent defaults to assistant-only with unbounded limits:

```bash
voxloom agent add \
  --name "产品助手" \
  --model MODEL_ID \
  --json
```

When `--instructions` is omitted, VoxLoom snapshots its built-in natural-answer
behavior into the new Agent. It leads with the conclusion, integrates available
knowledge without exposing retrieval provenance, and stays explicit about
uncertainty. Pass `--instructions` to customize or replace that behavior. Later
built-in changes never rewrite an existing Agent revision.

Enable both question answering and coding explicitly when desired:

```bash
voxloom agent add \
  --name "研发助手" \
  --model MODEL_ID \
  --instructions "完成任务并验证结果。" \
  --capabilities assistant,coding \
  --coding-execution-mode background \
  --max-concurrent-tasks unbounded \
  --max-child-agents 8 \
  --max-task-runtime-seconds 1800 \
  --max-child-runtime-seconds 600 \
  --max-tool-calls 500 \
  --json
```

`assistant` runs never receive coding tools, even when the selected Agent also
has `coding`. Repository-aware work is delegated to Aerie, which carries the
governed code-reading, command, Git, and child-Agent tools. Update, enable, and disable operations require the
current Agent revision:

```bash
voxloom agent list --json
voxloom agent show --agent AGENT_ID --json
voxloom agent update --agent AGENT_ID --expected-revision REVISION \
  --capabilities assistant,coding \
  --coding-execution-mode foreground --json
```

`--coding-execution-mode` is an Agent property for every repository-aware
coding task, including code reading and diagnosis. `background` is the default:
VoxLoom first replies with the understood
intention and an initial task breakdown, then releases the conversation. When
the task finishes, a group-originated task gets an ordered group summary and
direct detail; a direct-originated task gets detail in the direct chat.

`foreground` sends the same intention and breakdown at the head of a streaming
card, then waits in that conversation until completion. It blocks only that
conversation lane, not other groups or direct chats. If concurrent-task
capacity is full or streaming is unavailable, VoxLoom visibly moves the task
to background recovery. Ordinary knowledge questions answer in the current
conversation; repository questions use the configured coding mode.

VoxLoom owns the main conversation and its memory. Aerie receives one
task-local coding session. Acceptance, attention, and terminal outcomes are
written back to the main Agent only through a bounded public projection, so a
follow-up such as “这是为什么 fail 啊？” can resolve the latest task without
copying Aerie transcripts or repository paths into conversation history.

## 2. Authorize coding roots

A chat message cannot choose a host path. Register an operator-approved root,
then bind its ID to an installation:

```bash
voxloom coding-workspace add \
  --name "Product repository" \
  --path /absolute/path/to/repository \
  --json
voxloom coding-workspace list --json
```

The resolved root and its revision are snapshotted when a task is admitted. A
later reconfiguration cannot silently broaden an in-flight task's authority.

## 3. Add and configure DingTalk

Never put ClientSecret in a command argument. Inject it for the single add
operation or enter it through the masked interactive prompt:

```bash
export VOXLOOM_DINGTALK_CLIENT_SECRET='...'
voxloom channel add \
  --name "Company DingTalk" \
  --client-id CLIENT_ID \
  --robot-code ROBOT_CODE \
  --json
```

Configure a published AI card, organization-specific reaction IDs, and the
default Agent for newly discovered direct chats:

```bash
voxloom channel show --connection CONNECTION_ID --json
voxloom channel configure \
  --connection CONNECTION_ID \
  --default-agent AGENT_ID \
  --streaming-card-template-id CARD_TEMPLATE_ID \
  --streaming-card-content-key content \
  --reaction-emotion-id ORGANIZATION_EYE_EMOTION_ID \
  --reaction-background-id ORGANIZATION_EYE_BACKGROUND_ID \
  --expected-revision REVISION \
  --json
```

Follow [the card setup guide](dingtalk-streaming-card.md) before serving.

## 4. Discover and bind groups

Start the service and mention the robot once in a group so the Stream adapter
can discover the conversation:

```bash
voxloom serve
voxloom conversation discovered --json
```

Bind one primary Agent. `latest` follows future Agent revisions; `pinned`
keeps an exact immutable revision:

```bash
voxloom conversation bind \
  --connection CONNECTION_ID \
  --conversation CONVERSATION_ID \
  --agent AGENT_ID \
  --revision-policy latest \
  --coding-workspace CODING_WORKSPACE_ID \
  --json
```

All group members may request coding when the installation's Agent has the
`coding` capability. There is no per-member allowlist in this slice. Every
accepted task records the source message, originating user, request, immutable
Agent/authority snapshot, Runtime parent and children, integration result, and
completion-notification status inside that installation only.

Pause and resume affect new admission. Rebinding keeps the existing workspace
and task history but changes the foreground Runtime scope. Unbinding retains
the workspace for later inspection:

```bash
voxloom installation pause --installation INSTALLATION_ID \
  --expected-revision REVISION --json
voxloom installation resume --installation INSTALLATION_ID \
  --expected-revision REVISION --json
voxloom installation rebind --installation INSTALLATION_ID \
  --agent AGENT_ID --revision-policy pinned --agent-revision AGENT_REVISION \
  --coding-workspace CODING_WORKSPACE_ID \
  --expected-revision REVISION --json
voxloom installation unbind --installation INSTALLATION_ID \
  --expected-revision REVISION --json
```

## 5. Passive conversation accumulation

For a bound installation, VoxLoom retains every message the provider actually
delivers, including non-mentioned group messages. Strong solution, decision,
suggestion, and issue signals create a pending candidate immediately. Ordinary
non-mentioned discussion is sampled in a bounded semantic window every five
messages. Candidates never become active silently: reply `确认沉淀` to activate
the newest pending entry or `先不要沉淀` to reject it. These control messages do
not require @ and do not invoke the foreground Agent.

The semantic observer is read-only. If it fails, strong signals still produce
a local transcript candidate; ordinary discussion remains retained without an
invented conclusion. A confirmed entry is searchable only inside the same
installation.

This behavior applies only to messages DingTalk delivers to the application.
The robot Stream callback does not by itself prove that an organization sends
all ordinary, non-mentioned group traffic. Verify that provider capability in
the live tenant; otherwise use the required enterprise event subscription or
explicitly address the robot.

## 6. Inspect and control coding tasks

An unscoped list intentionally shows only aggregate states:

```bash
voxloom task list --json
voxloom task list --state running --json
```

An installation-scoped list exposes task IDs and non-content metadata. One
exact task query exposes attribution, the original request, Runtime child
receipts, integration events, and notification state:

```bash
voxloom task list --installation INSTALLATION_ID --json
voxloom task show --task TASK_ID --json
```

Cancel or retry with the task's current revision. Retry is allowed for failed,
waiting, and partial tasks. Waiting and partial tasks retain their Aerie
session/run identity and resume explicitly; a failed task creates a new
submission generation rather than replaying an old terminal result:

```bash
voxloom task cancel --task TASK_ID --expected-revision REVISION --json
voxloom task retry --task TASK_ID --expected-revision REVISION --json
```

## 7. Completion notification behavior

Terminal and attention notifications are independent from Aerie execution and code
integration. New protocol-v2 background tasks deliver their acceptance before
releasing completion effects. Group-originated work has independent group
summary and direct-detail effects, so one delivery can retry without rerunning
the task or suppressing the other. Direct-originated work has only its direct
detail effect. Successful foreground execution finishes the source card and
creates no duplicate completion effects; lease expiry or card failure switches
the durable task to proactive recovery.

Waiting and partial results are attention states, not failures. Their message
says the task can resume. Channel messages and main-Agent memory read only the
task's public projection; raw execution output, errors, worktree receipts, and
absolute repository paths remain private operator detail.

Legacy protocol-v1 rows keep their previous direct-first notification and
group fallback behavior. Migrations are forward-only and do not rewrite those
existing task rows.

The current organization-group API request has no documented native at-user
field. The fallback therefore includes textual `@DisplayName` attribution but
must not be described as a guaranteed DingTalk mention notification until a
documented provider mechanism is implemented and live-tested. The direct
message is the supported individual reminder path.

## 8. Diagnose and extend Channels

```bash
voxloom doctor --deep --json
```

Deep diagnostics verify capability defaults, assistant/coding authority
separation, foreground responsiveness during a coding task, per-installation
task isolation, expired task/notification lease recovery, and rebind
continuity. They also report the Aerie executable digest, CLI/Runtime contract,
model readiness, data-identity lease policy, resumable task count, and path
firewall canary without printing executable or data locations. Provider credentials, actor identities, requests, and repository
paths are not printed by default diagnostics.

Future Feishu or other adapters implement the provider-neutral
`ChannelAdapter` contract: connection lifecycle, health, normalization,
reaction, streaming presentation, and proactive send. Agent definitions,
Runtime routing, task storage, and knowledge isolation must not branch on
DingTalk or expose provider identities to Flyclaw Runtime.

The local and compiled gates do not prove the provider behavior above. Keep
real DingTalk callback, card, reaction, acceptance, group summary, and direct
detail evidence as a separate redacted live acceptance receipt.
