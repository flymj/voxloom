// D4: the union search lives in the runtime (agent-core) so the runtime tool `skill.search` and every
// voxloom caller share one implementation of merge/dedupe/limit/truncation. This module only re-exports it.
export {
  searchSkillUnion,
  SKILL_SEARCH_DEFAULT_LIMIT,
  SKILL_SEARCH_MAX_LIMIT,
} from "../../node_modules/@aerie/agent-core/src/agent-run/skill-discovery.ts";
export type {
  SkillSearchProvenance,
  SkillSearchCandidate,
  SkillSearchHit,
  SkillSearchInput,
  SkillSearchResult,
  SkillSearchSources,
} from "../../node_modules/@aerie/agent-core/src/agent-run/skill-discovery.ts";