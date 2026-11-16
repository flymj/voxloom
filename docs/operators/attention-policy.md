# Pacing policy (通知节奏)

Proactive notifications of **recurring schedules** that are delivered to a
conversation are paced. Three settings, layered default, then per Agent, then
per schedule (a field a layer names overrides the layer below):

| Setting | Default | Meaning |
|---|---|---|
| quiet hours | off | `HH:MM-HH:MM` (start inclusive, end exclusive, may cross midnight). A notify inside the window waits for its end. Read in the window's own `timezone`, else the schedule's timezone. |
| repeat suppression | on, 24 h (1-168 h) | The same text as the last confirmed delivery for that schedule and destination is not sent again. |
| merge window | on, 10 min (1-120 min) | Results for the same destination that are ready together go out as one message headed `合并 N 条检查结果`. |

Never paced: `needs_decision`, `failed`, `uncertain`, anything a person asked
for (one-shot schedules, background missions, ordinary tasks) and task-page
destinations. Storage is the control database table `attention_policies`; the
Agent definition and registry are untouched.

## Where to set it

- **Console**: Agent settings, section 通知节奏; schedule detail, 通知节奏.
  Shows the resolved value and its source (默认 / Agent 设置 / 本定时任务). Save
  sends only the fields you changed; 恢复默认 / 跟随 Agent 设置 returns them to the
  layer below.
- **CLI** (operator, on the machine's data dir):

  ```
  voxloom agent attention get AGENT|OWNER/AGENT [--schedule ID] [--json]
  voxloom agent attention set AGENT|OWNER/AGENT [--schedule ID]
      [--quiet-hours HH:MM-HH:MM|off] [--timezone TZ]
      [--repeat-window 24h|off] [--merge-window 10m|off]
      [--inherit quietHours,mergeWindow | --reset] [--expected-revision N] [--json]
  ```

  A bare `AGENT` is a platform-local Agent; an account's Agent is
  `ACCOUNT_ID/AGENT`. `--schedule` addresses the schedule's own layer.
  `--timezone` alone keeps the stored window. Durations: `30m`, `2h`, `1d`;
  repeat is whole hours, merge is minutes. `agents attention` is an alias.
- **Chat / app / MCP**: control tools `get_attention_policy` and
  `set_attention_policy` (owner-scoped; an Agent or schedule of another
  account looks missing). A write is applied at once, recorded as a Change
  with before and after, and can be undone from it unless the setting changed
  again since (revision conflict). Scheduled, delegated and shared runs cannot
  call them; the Agent's own self tools never loosen the policy.

Changes apply to the next decision; items already waiting keep the deferral
they were given.
