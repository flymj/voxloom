# Codex re-review of `a8e7e7b`: B3 (X1) fix and evidence, 2026-09-28

- **Re-review:** `/workspace/steers/codex-impl-rereview-a8e7e7b.md`. Verdict: returned, with B3 (X1) as the only blocker. B1, B2, B4, N1 and N3 are closed.
- **Owner decisions:** D1 and D3 are confirmed in writing. The N4 deviation is formally accepted.
- **Starting point:** VoxLoom `a8e7e7b`; flyclaw-runtime `7269a30d`, unchanged.
- **Plan:** 2.10.2, text unchanged.
- **Previous round's evidence:** `2026-09-28-memory-codex-impl-fix-evidence.md`.

This round changes VoxLoom only. It is **not committed**, because this session has no `.git` write access; the owner commits it locally. Nothing is pushed.

## X1: why the previous fix did not close B3

The re-review holds. I reproduced it on `a8e7e7b`: all six rows of its table, plus the five direct probes, came back from `classifyRemember` as `group`. From a steward, a `group` result becomes `active / profile` directly.

The cause: the rule only left `group` when the predicate matched a list of personal attributes or sensitive words. When a named person is the subject, anything said about them that is not on that list was treated as a group rule. A list of predicates cannot close this.

## Fix (`src/knowledge/memory-policy.ts`)

1. **The subject decides, whatever the predicate.** The new `personLikeSubject(text)` runs after `stripLeadingFiller` and `TIME_WORDS`, and after the existing attribute and sensitive checks. When it finds a person-like subject, `classifyRemember` returns at least `uncertain`. An `uncertain` entry is pending for a steward, even when a steward sent it (existing `rememberGroup` behaviour), and is never active or profile.
2. **What counts as person-like:**
   - a sentence or clause that starts with a Chinese name: a common surname, single (about 100 of them) or compound (欧阳, 司马, …), followed by one or two Han characters.
     - Ordinary words that only begin like a surname do not count, when their first two characters match the stop list (`周四`, `周报`, `高优`, `方案`, `任务`, `严禁`, …).
     - `GROUP_SUBJECT` tokens do not count either.
   - `小X`, `老X` or `阿X` with a surname X. `王总` and `李经理` are covered by the surname rule.
   - a Chinese pronoun at the start of a clause (他, 她, TA, 某人, 同事, …), or English I, my, he, she, his, her at the start.
   - an @mention anywhere in the text.
   - a possessive `X's` anywhere in the text.
   - a Latin handle followed by Chinese text (`alice 在做化疗`), or an English name followed by a verb (`Alice is colorblind`, `Bob got laid off`).
     - Group, tool and time words (we, team, CI, PR, release, Friday, …), acronyms and `v2`-style names do not count.
3. **Defence in depth.** These words were added to `SENSITIVE`, which already made a text `uncertain` wherever the word appears:
   - health and treatment: 化疗, 治疗, 癌, 抑郁, 色盲, 戒烟, 心情, …
   - residence and contact: 住在/住西…, 家在, 地址, 邮箱, …
   - employment and money: 被裁, 裁员, 开除, 跳槽, 欠我, …
   - the English equivalents.

   `关于`, `据说` and `听说` were added to the leading filler.
4. **Unchanged:**
   - Existing refusals (`personal`) for first person, pronoun plus attribute, and name plus attribute; for example `张三在看病`, `今天张三的生日是五月`, `alice 生日是 5 月` are still refused.
   - Direct installations.
   - The agent_tool path (always pending) and Dream validation.

**Cost:** some group rules that start with a person's name (`张三负责发布`), or with an uncommon word that begins like a surname, now wait for a steward (`确认沉淀 <短码>`). The re-review accepts this ("False positives cost little: a steward confirms them"), and so does the plan's rule for uncertain content.

`docs/operators/group-memory.md` and `CHANGELOG.md` describe the rule.

## P3 (B2 residual), fixed because the change is small and local

If the digest's mode A command died (`OUTBOX_MAX_ATTEMPTS`) while its row was still `planned`, `validateDelivery` returned `retry` forever. It now checks `deadMemoryCommandIds()` first and returns `settle_dead` without `retry`. The scheduler then cancels the announcement through the existing `cancelDigest` path. The dead command remains in `voxloom doctor`, and the row stays `planned` for the operator to inspect (`src/knowledge/memory-digest.ts`).

## Tests (`tests/memory-codex-b3.test.ts`, new)

| Test | What it proves | Fails on `a8e7e7b` |
|---|---|---|
| X1 corpus | 45 "named person + arbitrary predicate" bodies, Chinese and English. They include all 6 re-review rows, its 5 direct probes, and health, home, contact, employment, money, private-life and filler variants. None is `group`. The existing refusals stay `personal`. | yes |
| X1 controls | 19 group rules stay `group`: the re-review's controls plus CI/PR/`严禁…`/`周报…`/`高优…`/English ones. `张三负责发布` may go to pending. A direct installation is unchanged. | no (control) |
| X1 end to end, steward | The real Dispatcher and fixture. Steward `carol` sends `记住：` with all 45 bodies. Checked: no reply says "放入群档案"; the only active entry is the control `发布窗口是周四`; no other entry is active/profile. Then `dave`'s run starts: his `MEMORY_*` instructions contain the control and none of the 45 texts or their markers. | yes |
| X1 end to end, member | The same as the steward test, sent by member `bob`. | no (members were already pending; this pins it) |
| P3 | Checks a digest whose command died unsettled. Its announcement is cancelled with `settle_dead`, and no send happens even two hours later. The dead command remains visible. | yes |

"Fails on `a8e7e7b`": I ran the new file against the tip's `memory-policy.ts` and `memory-digest.ts`. Three tests failed (the corpus, the steward end-to-end test and P3), and the other two passed as controls.

## Runs (cloud sandbox, Bun 1.3.13, agent-core `7269a30d`)

| Command | Result |
|---|---|
| `tsc --noEmit` (src, tests and scripts) | exit 0 |
| `bun test tests/memory-codex-b3.test.ts` | 5 pass, 0 fail |
| `bun test tests/memory-*.test.ts tests/dream-*.test.ts tests/announcement-*.test.ts tests/dynamic-knowledge.test.ts` | 465 pass, 1 skip, 5 todo, 0 fail (36 files) |
| `bun test` (full) | 2461 pass, 7 skip, 5 todo, 7 fail |

The 7 full-suite failures are this sandbox's usual environment failures, the same as in earlier rounds and in the re-review:
- the skill CLI round trip;
- 5 bwrap/OS-sandbox tests;
- compiled build metadata.

MEM-09's 5 s timeout did not trigger in this run.

## Changed files

- `src/knowledge/memory-policy.ts`: the person-like subject rule, the wider `SENSITIVE` list and filler.
- `src/knowledge/memory-digest.ts`: P3.
- `tests/memory-codex-b3.test.ts` (new).
- `docs/operators/group-memory.md`, `CHANGELOG.md`.
- This file (new).

## Known limits / follow-ups (not in this round's scope)

- **Heuristic, not a parser.** A person is recognised by the rules above, so these still pass as `group`:
  - a name with a surname outside the list of about 100 common surnames, at the start of a sentence (for example `滕飞在做化疗` still hits `SENSITIVE`, but `滕飞要走了` does not);
  - a name that appears only in the middle of a sentence with a neutral predicate (`这周轮到滕飞出差`).

  Defence in depth covers the sensitive topics. A steward-only fallback (hold every steward `记住：` for confirmation) would close this entirely, but it changes the activation matrix, so it is an owner decision.
- MEM-09's explicit timeout (re-review P3): not changed; it is outside this round's scope.
- N2 (flyclaw-runtime), N5, N6, test gaps 6–9 and all release gates are unchanged from the re-review:
  - M0-d thresholds and real runs;
  - M0-a Q1–Q5;
  - agent-core 0.1.8 on both remotes;
  - the macOS receipt and `bun run verify`;
  - stop and back up before upgrading to workspace 24 / registry 51.

## Commit

Not committed (no `.git` write access in this session). Suggested message:

`Fix Codex re-review X1 (B3): hold any 记住 about a person as pending; cancel digests whose settle command is dead (P3)`
