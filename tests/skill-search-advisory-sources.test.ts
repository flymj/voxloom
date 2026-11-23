// D4 wiring: the runtime's union search is the single source of truth, and the
// host feeds it advisory group candidates per run without widening visibility.
import { expect, test } from "bun:test";
import { searchSkillUnion as runtimeUnion } from "../node_modules/@aerie/agent-core/src/agent-run/skill-discovery.ts";
import { searchSkillUnion } from "../src/skills/skill-search.ts";
import {
  advisoryGroupSearchCandidates,
  selectAdvisoryGroupCandidates,
  type ExtraSkillScope,
  type LibraryEntryInfo,
  type SkillOwner,
} from "../src/skills/run-skill-scope.ts";

const owner: SkillOwner = { kind: "account", accountId: "acct-1" };
const entries: LibraryEntryInfo[] = [
  { name: "group-plan", digest: "d1", description: "Group planning helper", level: "read" },
  { name: "group-review", digest: "d2", description: "Group review helper", level: "write" },
  { name: "lib-only", digest: "d3", description: "Owner library only" },
];
const entriesOf = (_who: SkillOwner): readonly LibraryEntryInfo[] => entries;

test("voxloom's skill-search re-exports the runtime union unchanged (single source of truth)", () => {
  expect(searchSkillUnion).toBe(runtimeUnion);
});

test("advisory group candidates come only from group_grant refs, with library descriptions", () => {
  const scope: ExtraSkillScope = {
    refs: [
      { name: "group-plan", digest: "d1", origin: "group_grant", owner, level: "read" },
      { name: "lib-only", digest: "d3", origin: "account_library", owner },
      { name: "agent-pick", digest: "d4", origin: "agent", owner: { kind: "platform" } },
    ],
  };
  const advisory = advisoryGroupSearchCandidates(scope, entriesOf);
  expect(advisory).not.toBeNull();
  expect(advisory!.names).toEqual(["group-plan"]);
  expect(advisory!.candidates).toEqual([
    { name: "group-plan", description: "Group planning helper", digest: "d1", level: "read" },
  ]);
  expect(advisoryGroupSearchCandidates(null, entriesOf)).toBeNull();
  expect(advisoryGroupSearchCandidates({ refs: [{ name: "lib-only", digest: "d3", origin: "account_library", owner }] }, entriesOf)).toBeNull();
});

test("a missing library entry degrades to a null description, never an error", () => {
  const advisory = advisoryGroupSearchCandidates(
    { refs: [{ name: "gone", digest: "dx", origin: "group_grant", owner }] },
    () => [],
  );
  expect(advisory!.candidates).toEqual([{ name: "gone", description: null, digest: "dx" }]);
});

test("group candidates are attributed to the run whose pinned skills overlap the scope; no overlap means none", () => {
  const groupX = { names: ["group-plan"], candidates: [{ name: "group-plan", description: "x" }] };
  const groupXY = { names: ["group-plan", "group-review"], candidates: [{ name: "group-plan", description: "x" }, { name: "group-review", description: "y" }] };
  const scopes = [groupX, groupXY];
  // A run in group XY pinned both skills: the larger matching scope wins.
  expect(selectAdvisoryGroupCandidates(scopes, ["builtin-a", "group-plan", "group-review"])).toEqual(groupXY.candidates);
  // A run in group X pinned only group-plan.
  expect(selectAdvisoryGroupCandidates(scopes, ["builtin-a", "group-plan"])).toEqual(groupX.candidates);
  // A single-chat run with no group skills pinned sees no group candidates.
  expect(selectAdvisoryGroupCandidates(scopes, ["builtin-a", "lib-only"])).toEqual([]);
  expect(selectAdvisoryGroupCandidates([], ["group-plan"])).toEqual([]);
  expect(selectAdvisoryGroupCandidates(scopes, [])).toEqual([]);
});