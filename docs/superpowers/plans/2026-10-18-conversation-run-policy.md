# Conversation Run Policy Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans inline, task by task.

**Goal:** One reusable Agent can serve multiple installations with independent extra instructions, public-web access and managed Skill selections.

**Architecture:** Persist policy on ConversationInstallation, resolve it from trusted current bindings for foreground and task execution, and filter Agent/account/group Skill layers before packaging. Existing per-installation web resolution remains authoritative. Host built-in operational guidance is not a user-selectable business Skill.

**Tech Stack:** TypeScript, Bun, SQLite, existing Console forms and CAS mutations.

**Spec:** User requirements and the design stated in this chat, 2026-10-18.

## Global Constraints
- Operate and publish only Origin; preserve unrelated work.
- Group result delivery stays in the originating group with existing identity and authorization rules.
- Web off disables public search/fetch; it does not claim complete OS network isolation or disable authorized business services.
- Local child tasks inherit a once-frozen, host-only policy/Web/binding-epoch envelope persisted in task source metadata; binding epoch changes fail closed. Restricted contexts do not dispatch to remote A2A Agents that cannot enforce the envelope. Default ingress behavior is retained.
- Defaults preserve existing installations. Configuration changes affect new run preparation; no mutation of Agent definitions.
- Skill selection narrows authorized business skills; names never grant authority. Inherit, selected and none are distinct.

## Review Focus
- Two groups sharing one Agent remain independent and survive reopen/migration.
- CAS conflicts preserve the saved policy; wrong-account API access stays denied.
- Private task and foreground execution both honor prompt and Skill filters.
- Account-library and group-grant automatic loading cannot bypass selection.
- UI empty/none/failed-load states do not silently turn into all skills.

## Tasks
- [x] Add validated policy model, SQLite migration, CAS writer and HTTP control route; test defaults, persistence, isolation and conflict handling.
- [x] Apply trusted policy to both run preparation paths and Skill resolution; test selected/none/inherit and permission narrowing.
- [x] Add per-installation Console policy form with effective web state and available Skill selections; test save, stale revision and no Agent mutation.
- [ ] Independent review, full verify, Origin push and safe local deployment with health checks and archived evidence.
