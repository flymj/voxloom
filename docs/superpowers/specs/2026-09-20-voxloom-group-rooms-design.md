# Shared VoxLoom rooms

## User intent

pzone-chat must create rooms containing multiple VoxLoom human accounts and Agents without starting PZone. Every current room member can read the same complete room history. An Agent mention controls speaking, never visibility. Human and Agent messages may mention another Agent and automatically trigger a reply.

## Membership and identity

A group has a human creator who manages its title and members. Humans are invited by exact username; Agents are selected by immutable actor ID from the public pool. Version one permits public Agents in groups; private Agents remain available in owner-only direct rooms. Creating a group creates fresh history; it never imports private direct history. New members can read existing group history, removed members lose server access immediately.

Room members have stable mention handles: human usernames and original Agent display names (including Chinese, spaces and punctuation). Only name collisions add an owner label or numeric suffix. Removed handles are retained and cannot be reassigned. Existing numeric aliases migrate to original names without rewriting history or immutable run snapshots; queued replies route using names from their original snapshots. Actual message author identity is preserved; a separate initiating human sponsors each automatic chain for authorization.

## Messages and execution

Unmentioned human messages are persisted without invoking Agents. Explicit mentions fan out to all mentioned Agent members. Each invocation receives an immutable canonical snapshot of every published room message through its trigger, including unmentioned human conversations and other Agents' replies. The worker does not replace this with its partial local workspace history. Snapshots follow durable publication order: a reply that finishes after intervening human messages includes those messages for its next recipient. Existing transcript positions remain stable while a reply is being generated. History is untrusted conversation data, not privileged instructions. Different rooms and direct chats stay isolated; model tools remain disabled.

The snapshot JSON is limited to 256 KiB. Overflow is a visible error, never silent history truncation. The UI and documentation must explain this finite context limit. Persisted room history remains available independently of model context limits.

Every human message starts a separate chain. Published Agent output routes mentions exactly once, durably across retries/restarts. Self mentions do not trigger. Each chain allows at most 12 cumulative Agent invocations and 3 per Agent; cancelled attempts count. Any member can stop room discussion, durably cancelling all active chains; late output cannot resume it. A subsequent human message can start a new chain.

## API and compatibility

Existing login, tokens, direct rooms and message pagination remain compatible. New routes under /api/chat/v1: POST /rooms/group {title,members:string[]}; POST /rooms/:id/members {member}; POST /rooms/:id/members/remove {member}; POST /rooms/:id/rename {title}; POST /rooms/:id/stop {}. Room exposes ownerActorId. Members accept Agent actor IDs or exact human usernames/actor IDs.

Migrate the run uniqueness constraint to message plus target Agent. Worker inbox transport keys also include target Agent so two Agents owned by the same account both receive a fan-out message. Old worker run replays remain valid. Coordinator validates sponsor, author, target membership and current publication before dispatch and after polling. Clients refresh room membership to clear removed-room caches.

## Validation

Cover schema migration, shared snapshots, same-owner fan-out, automatic relays, budget/stop/restart, membership/publication revocation, authorization and idempotency. Exercise HTTP through real AccountStore and TUI through its real state/UI harness. Run both repositories' full verification before installation; submit VoxLoom to both unrelated remote histories by cherry-pick.
