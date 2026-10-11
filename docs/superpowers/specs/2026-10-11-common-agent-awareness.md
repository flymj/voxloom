# Common Agent awareness and internal product knowledge

The user approved implementation of shared builtin awareness for every Agent: scheduling, Skill installation/selection/activation, self-knowledge, and product configuration knowledge. Execution continues to follow the current run's authority. Product documentation is an internal builtin Skill, omitted from user-installed and selectable Skills.

## Design

- A host-rendered common context gives every Agent-facing run a concise builtin index, activation semantics, and the current operation availability derived from actual host bindings. Agent role instructions do not own these rules.
- Reuse the personal self-context for live identity and owner/source restrictions. Remove duplicated procedural instructions once the common layer supplies them. Do not infer permission from prose, Agent names, or the presence of documentation.
- Ship `voxloom-self-management` and `voxloom-product-guide` as immutable embedded host Skills. All local Agent Runtime runs can discover/load these internal packages even when management operations are unavailable. User Skill selections/catalogs remain separate.
- The product guide covers capabilities, configuration fields, logical configuration directories, configuration precedence and activation/reload behavior. It contains no actual credentials, account paths, or live configuration values. The host/management tools remain authoritative for those facts.
- Native Runtime runs use the existing Skill discovery/load/resource tools. Completion-only shared Chat stays tool-free; a bounded host protocol lets the model request allowlisted embedded documents before answering. Requests and document text are never emitted as user answer deltas. No arbitrary paths, network reads, or management calls are admitted by this protocol.
- Skill installation and enablement do not hot-reload a running snapshot. Future runs resolving the latest Agent revision use the new selection; pinned revisions retain their selection. There is no `host_skills.reload` operation.
- External execution adapters must receive common product/host context where their protocol supports it, with explicit unavailable local operations; never imply control of a remote Agent's native tools.

## Interfaces

- `src/skills/host-skills.ts`: `builtinSkillIndex(): readonly {name:string; description:string}[]`, `readBuiltinSkill(name:string, path?:string): string|null`; preserves existing embedded/materialization exports. Only embedded allowlisted resource names resolve.
- `src/runtime/agent-awareness.ts`: pure common instruction renderer consuming the run identity, selected Skills, actual host capability/Skill bindings, and execution mode. No filesystem or registry access.
- Completion-only document request protocol: exact JSON `{ "voxloom_builtin_read": [{ "skill": "voxloom-product-guide", "path": "SKILL.md" }] }`, at most 4 documents per request and 2 load rounds. Resolve only `readBuiltinSkill`; invalid requests receive a bounded neutral failure, never raw paths/errors.

## Verification

Prove model-visible common knowledge with zero management grants, actual grant-limited operations, progressive Skill loading, hidden builtin/user-catalog separation, frozen activation, completion-only on-demand reads without tool or filesystem authority, cancellation/replay, and binary embedding. Preserve unrelated ongoing Skill UI changes. Existing full-suite baseline: 60 pre-existing Console failures, two native worker startup failures; one concurrent Skill test failure subsequently passed.

## Connected services extension

The user also requested builtin usage knowledge for connected personal accounts and plugins. Register the currently implemented A1/acode, DWS and GitHub integrations in a shared descriptor table and embed `voxloom-connected-accounts` with per-provider references. This is the contribution point for service documentation; scanned plugin directories remain import inventory, not connection or execution authority. The separate draft plugin platform is not implemented by this change.

PersonalToolsService projects the initiating user's account states into a credential-free snapshot, with capability readiness, actual native bridge availability and the captured legacy action policy. The host appends it alongside existing self-context in the initial run instructions; `agent_self.describe` returns a fresh projection, restricted to the original run's routes. Neither representation grants permission. Every execution retains its live account, generation, boundary and policy checks. No account identities, credentials, raw errors or directories appear in the projection. Isolated Chat only receives documentation.

Basic service guidance is embedded even when the executor lacks optional detailed provider bundles. Parent-side bundle presence cannot establish executor-side availability; mark it unknown for out-of-process execution. Native CLI instructions and fixed personal_tools instructions must name their respective routes without contradicting one another.
