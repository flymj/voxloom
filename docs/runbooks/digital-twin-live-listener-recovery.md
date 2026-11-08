# Digital twin: silent first reply after a console restart

Operational record of the incident on 2026-11-06 and the recovery procedure.
It covers two independent product failures that looked like one, plus a testing
pitfall that made the incident look worse:

1. every digital-twin run failed inside the executor because the knowledge
   scope target was unavailable;
2. after the console had been restarted, its DWS personal-stream bus stopped
   delivering group events, so messages were only picked up by the 30-second
   catchup pass — or, for AI-flagged test messages, not at all.

## Symptom

An `@kafe` message in a bound group produced no card and no answer for tens of
seconds. No error was shown in the group. Earlier attempts ended with the
generic card line `本次任务未完成，详情可在 Console 查看。`

## What the evidence showed

| Check | Observation | Meaning |
|---|---|---|
| `twin_instance_catchup.through_ms` | advancing every ~30 s | catchup runner alive |
| `twin_route_receipts` for the trigger | `history_routed` | message came from catchup, not the live listener |
| console children | `dws ... event consume ...` present, with an established bus socket | live process exists, but no group event arrived |
| `ps` | extra `dws event _bus` with `ppid 1` from a manual probe | two buses for one identity can split delivery |
| run logs | `executor knowledge target unavailable ... target=true/false/failed` | executor refused the knowledge grant |
| failed request facts | `executor_run_failed` | run died before the model answered |

`dws event status` reported `subscriptions: []` both before and after the fix,
so it is not a reliable health signal for this path; use the receipt state.

A live receipt routes as `routed_alias` or `routed_default`. A catchup receipt
is `history_routed`. That field is the quickest way to tell which path handled
a message.

## Root causes

### 1. Executor knowledge target unavailable

The platform knowledge base was wired through the host knowledge-scope server.
The executor's MCP target probe reported
`run_scoped=true, available=false, status=failed`, so every run that carried a
knowledge grant failed with `executor_run_failed`.

Fix already shipped in this working tree:

- a platform-only selection now returns a direct grant against the platform
  KnowLoom URL instead of proxying through the host scope server
  (`src/knowledge/personal-knowledge.ts`);
- the executor accepts grant URLs ending in `/mcp/`
  (`src/executor/knowledge.ts`);
- the platform source is passed from the console boot path
  (`src/admin/console-server.ts`).

Live confirmation: a cuda-docs question completed with a streamed card and a
cited answer at 13:34.

### 2. The personal-stream bus stopped delivering group events

After the console was replaced with `launchctl kickstart -k`, the new process
spawned both `event consume` children and held an established TCP connection to
the DingTalk personal stream, but no group message reached them. Every trigger
in that window was `history_routed` (catchup) instead of `routed_alias` (live).
The stream ownership rows and `twin_stream` claims seen during the incident are
the normal state while a listener owns the stream; they were not stale blockers.

A clean console restart (which recreates the bus) restored delivery. A manual
probe consumer started at 13:38 also left a second `_bus` behind; it was stopped
with `SIGTERM` before the acceptance test so events could not be split between
two buses.

Catchup runs once per 30 seconds and adds a 2-second batch settle, so while the
bus is not delivering, the first visible reaction can be 30–60 seconds away.

### 3. Contributing factor: AI-flagged test messages are not history input

Messages sent through the DWS tool carry `messageAiSendFlag: "DWS"`. The
history parser skips them (`history-parser.ts`), so they never reach catchup.
While the live listener is down they cannot trigger the twin at all. Use a
manual message from the DingTalk client for acceptance tests.

## Recovery procedure

Run from the repository root. Use the real profile id for the owner.

```bash
# 1. Confirm nothing is running that must survive the restart.
bun -e 'import {Database} from "bun:sqlite";
const db=new Database(process.env.HOME+"/.voxloom/control/personal-tools.sqlite",{readonly:true});
console.log("active",db.query("select task_id from twin_instance_active").all());
db.close();'

# 2. Snapshot stream ownership and claims. While a listener is running these
#    rows are expected; only treat them as stale when no console exists.
bun -e 'import {Database} from "bun:sqlite";
const db=new Database(process.env.HOME+"/.voxloom/control/personal-tools.sqlite",{readonly:true});
console.log(db.query("select * from personal_twin_stream_owners").all());
console.log(db.query("select ticket,phase,created_at from personal_provider_claims where released_at is null").all());
db.close();'

# 3. Find event buses and their parents. More than one bus for the same
#    identity can split delivery; remove the extra one with SIGTERM.
ps -axo pid,ppid,etime,command | grep "tools/dws/dws event _bus" | grep -v grep
```

If an extra bus belongs to the real profile and no console child owns it, stop
it with `SIGTERM` first. Never `kill -9` a DWS consumer or bus: it skips
subscription cancellation and leaks the server-side subscription.

```bash
kill <extra-bus-pid>           # SIGTERM only
launchctl kickstart -k gui/$(id -u)/com.voxloom.console
```

The restart recreates the bus and the stream. Wait for one group consumer and
one mention consumer under the console, then verify with a real message.

## Verification

### Live path

Send a message that the host did not author (a client message is best), then
watch the durable receipt. The state must become `routed_alias` or
`routed_default`, not `history_routed`.

```bash
bun -e 'import {Database} from "bun:sqlite";
const db=new Database(process.env.HOME+"/.voxloom/control/personal-tools.sqlite",{readonly:true});
console.log(db.query("select message_id,state,first_intake from twin_route_receipts order by first_intake desc limit 5").all());
db.close();'
```

Expected after the fix: trigger claimed, `twin_instance_active` populated, a
card in `twin_cards` moving `active -> final`, and the text copy in the group.
Observed on this machine:

| time | event |
|---|---|
| 13:42:37 | message sent |
| ~13:42:39 | live receipt, trigger queued |
| 13:43:01 | card `final` |
| 13:43:13 | text copy delivered |

### Knowledge path

Ask a question covered only by the platform cuda-docs KB. A healthy run shows
`mcp knowloom scope ...` tool calls on the card and an answer with citations.
The 13:34 answer named CUDA 13.5 Release Notes, PTX ISA 9.5, and the 13.5
Driver API manual, so the platform grant was actually used.

### Service health

```bash
launchctl list | grep voxloom
ps -axo pid,ppid,etime,command | grep "tools/dws/dws" | grep -v grep
```

Expect `com.voxloom.console`, `com.voxloom.serve`, and
`com.voxloom.local-executor` loaded, plus one group consumer and one mention
consumer under the console.

## Prevention

- Stop the console with `SIGTERM` (launchd `kickstart -k` is acceptable) and
  wait for the process to exit. Do not `kill -9` it or any `dws event` child.
- After any hard kill, send one real message and inspect its receipt before
  concluding the twin is broken. Multiple buses for the same identity are a
  known delivery hazard; keep exactly the console-owned one.
- When a reply looks late, check the receipt state first. `history_routed`
  means the live path is down; `routed_alias` means the delay is downstream
  (admission, model, card update).
- Keep acceptance tests manual. DWS-tool messages are AI-flagged and invisible
  to catchup.
