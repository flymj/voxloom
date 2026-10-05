# Participant Console restoration — progress ledger

Plan: `../../plans/2026-10-06-participant-console-restoration.md` (user direction 2026-10-06 after a real run:
normal users landed on Agent configuration). Sonnet 5.5 implemented; Opus 5.5 reviewed each slice and ran an
independent whole-plan review (no blocking findings).

| Slice | Vox commit | Content |
|---|---|---|
| U1 backend | afdb7fa | `GET /api/auth/v1/agents` (caller-visible Agents, public projection), task `result` / `attention` / `title`, `?filter=`, `/personal-tasks/summary` |
| U2 shell | 73170bc | Participant rail: 首页 / 我的任务 (count) / 我的账号; 创建与配置 Agent as secondary entry; Home landing; operators unchanged |
| U3 Home | 53ba665 | Service cards, composer creating personal tasks, recent tasks, shared badge helper |
| U4 My tasks | 318d277 | Notice, filters with counts, search, list-detail; result/reply/confirm/account first; technical records in 执行过程 |
| U5 My account | 68d8a4a | 09 order; work accounts on demand (connect disabled until auth exists); integration keys under 高级 |
| U6 visual | 3854cca | Participant-scoped spacing, radii, rail geometry; structural/CSS tests |
| Review fixes | (this push) | Agent cap, Chinese action labels, load more, draft-safe examples, exact button sets, a11y (tabs, labels, hidden count text, links) |

## Still open (design acceptance needs a visual check by the user)

- Pixel-level rendering not verified in a browser; the ≤520px bottom tab bar of 09 not adopted (would touch shared
  operator rules).
- 09 「我的对话」 (conversation threads, personal preferences and Skills) not in this plan.
- Work-account connection buttons stay disabled until the auth/provider project lands.
- Task results are in memory only (not shown after a restart).
