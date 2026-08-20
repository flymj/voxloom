# VoxLoom isolated workspace and static knowledge design

**Date:** 2026-08-21

**Status:** Approved direction for Slice 2 implementation

**Scope:** Slice 2 only

## 1. Purpose

Slice 2 turns each conversation installation into a physical data boundary and
adds a useful read-only knowledge path without introducing Python into the
VoxLoom product process:

```text
authenticated Channel event
  -> installation-owned workspace store
  -> retained normalized message
  -> installation-owned static knowledge retrieval
  -> generic evidence instructions
  -> embedded TypeScript Flyclaw Runtime
  -> durable streamed reply
```

The same Agent definition may still be installed in many conversations, but
messages, static knowledge bindings, retrieval traces, and future accumulated
knowledge belong to the installation workspace, never to the Agent or DingTalk
connection.

## 2. Decisions

- VoxLoom remains one Bun-compiled TypeScript executable with one in-process
  TypeScript Runtime. No Python interpreter, KnowLoom service, MCP sidecar, or
  Vela process is started.
- KnowLoom remains the independent knowledge build/curation product. Slice 2
  consumes its immutable release artifacts as a language-neutral file format;
  it does not embed the KnowLoom Python package.
- The accepted source is an unpacked, checksum-complete KnowLoom release-v2
  directory. Wheel extraction and live KnowLoom workspace discovery are out of
  scope.
- Import copies verified release payload into one installation workspace.
  There is no global mutable knowledge mount and no shared database handle
  across installations.
- VoxLoom derives a small TypeScript-owned lexical index from KnowLoom's
  `store/segments.jsonl`. This avoids Python and tokenizer/native-extension
  dependencies while preserving KnowLoom document, section, segment, build,
  and checksum identities.
- Raw provider callback bodies, reply capabilities, credentials, and WebSocket
  material are never workspace data. “Raw-message retention” means the
  authenticated normalized message text and safe sender/conversation metadata
  used by the product.
- Retained messages expire after 30 days. The default is fixed in Slice 2 and
  cannot be silently widened by an Agent or Channel setting.
- Bound group events are retained whenever DingTalk actually delivers them,
  including delivered non-mention events. Slice 2 does not claim that DingTalk
  delivers all ordinary group traffic.

## 3. Boundary with KnowLoom

KnowLoom owns:

- source ingestion and normalized Markdown;
- structure/segment/card artifact derivation;
- immutable build and release manifests;
- lineage, checksums, curation, rebuild, and publication.

VoxLoom owns:

- selecting which immutable release is imported into one installation;
- copying and verifying it inside that installation's workspace;
- deriving a bounded application index from released segments;
- retrieving evidence for one conversation turn;
- rendering evidence as untrusted context for the generic Runtime request; and
- enforcing physical isolation and retention.

The Runtime receives ordinary instruction strings and a user message. It does
not receive `knowledge_base_id`, bundle bindings, DingTalk identity,
installation lifecycle, retention policy, or workspace-store handles.

## 4. Physical workspace layout

For installation workspace ID `<workspace-id>`:

```text
<data-dir>/workspaces/<workspace-id>/
  workspace.sqlite
  knowledge/
    static/
      <bundle-id>/
        release/
          release_manifest.json
          runtime_manifest.json
          normalized/...
          store/...
          indices/...
        import_manifest.json
```

The workspace directory is mode `0700`; the database and generated manifest
are mode `0600`. Workspace IDs must pass the closed UUID schema before path
construction. Every `workspace.sqlite` contains a `workspace_meta` row with the
expected workspace and installation IDs; opening a mismatched path fails
closed.

The registry database remains the routing/control-plane store. It does not hold
message bodies or knowledge segments. Deleting or moving one workspace cannot
make another installation fall back to a global store.

## 5. Workspace schema v1

### 5.1 Metadata

`workspace_meta` records schema version, workspace ID, installation ID,
creation time, and last successful maintenance time.

### 5.2 Retained messages

`conversation_messages` records:

- stable workspace-local message ID;
- unique inbox ID for idempotent inbound capture;
- direction (`inbound` or `assistant`);
- normalized message type and text;
- stable provider actor ID and safe display name;
- occurred/recorded timestamps;
- `expires_at = recorded_at + 30 days`; and
- optional Runtime run ID for the canonical assistant reply.

Inbound capture is idempotent on inbox ID. Canonical assistant capture is
idempotent on Runtime run ID. Message text is capped by the existing Channel
schema. Purge deletes expired rows transactionally and emits only counts and
workspace IDs to diagnostics.

### 5.3 Static knowledge

`static_bundles` records bundle ID, human label, KnowLoom build ID, release
manifest digest, status, revision, segment count, imported time, and active
state.

`static_segments` records bundle/build/document/section/segment identities,
text, source locator metadata, and content digest.

`static_terms` is an ordinary-SQLite inverted index. The TypeScript tokenizer
uses Unicode NFKC, lowercase ASCII, identifier subwords, Latin/alphanumeric
terms, and CJK unigram plus bigram terms. The profile and content digest are
stored in the import manifest so index changes are explicit and rebuildable.

`knowledge_queries` stores a bounded trace: query digest, active bundle
revisions, selected segment identities/scores, and timestamp. It never stores
the full answer or credentials.

## 6. Import contract

The importer requires:

- `release_manifest.json` with schema version 2, build ID, created time, and a
  non-empty SHA-256 payload inventory;
- safe relative POSIX payload paths with no absolute path, `..`, backslash,
  NUL, symlink, device, or non-regular file;
- exact inventory equality and checksum equality;
- `runtime_manifest.json` whose build ID matches the release;
- `store/segments.jsonl` present in the verified inventory; and
- closed, bounded segment records with non-empty document/segment identities
  and text.

Import first verifies the source without following links, copies into a private
staging directory under the destination workspace, re-verifies the copied
bytes, derives the index transactionally, writes `import_manifest.json`, and
atomically publishes the bundle directory. A failure leaves the prior active
bundle revision untouched.

Source limits prevent accidental denial of service: bounded file count, total
bytes, JSONL line size, segment count, and segment text size. Exact limits are
constants covered by tests and diagnostics.

Import is compare-and-swap revision checked. Re-importing an identical release
is idempotent. A different release creates a new bundle revision and only
becomes active after the full copy/index transaction succeeds.

## 7. Retrieval and Runtime context

For each eligible direct message or mentioned group message:

1. persist the inbound normalized message in its workspace;
2. query active static bundles in that same workspace only;
3. rank term matches with deterministic inverse-document-frequency scoring,
   a per-document cap, and a total evidence character budget;
4. persist a bounded retrieval trace;
5. add a generic instruction block that labels evidence as untrusted reference
   material and assigns stable citations such as `[K1]`; and
6. run the existing Agent through the Runtime and persist the canonical
   assistant reply back into the same workspace.

The Agent is instructed to answer from evidence when relevant, cite `[K#]`, and
say that the available knowledge does not establish the answer when evidence
is insufficient. Knowledge text can never grant tools, alter authority, change
the selected Agent, or override system instructions.

Retrieval failure is fail-soft for assistant availability but explicit in the
trace and doctor output: the turn may proceed without knowledge with a generic
“knowledge unavailable” instruction. Workspace identity mismatch or path
safety failure is fail-closed and the Runtime is not called.

## 8. CLI and services

Slice 2 adds revision-checked application services surfaced by CLI:

```text
voxloom knowledge import --installation ID --release DIR --label NAME
voxloom knowledge list --installation ID
voxloom knowledge show --installation ID --bundle ID
voxloom knowledge disable --installation ID --bundle ID --expected-revision N
voxloom knowledge search --installation ID --query TEXT
voxloom workspace status --installation ID
voxloom workspace purge --installation ID
voxloom workspace purge-all
```

The release path and search query are operator inputs and may appear in local
CLI output, but are never placed in provider receipts. Import does not mutate
the KnowLoom source release.

Application startup creates/opens workspace stores only for enabled
installations on demand, runs a bounded expired-message purge, and schedules
hourly maintenance. One corrupt workspace is reported degraded without opening
or reading any other workspace on its behalf.

## 9. Failure and recovery

- Duplicate callback: one retained inbound message, one Runtime run, one
  canonical assistant message.
- Crash after inbound retention but before Runtime: inbox retry reuses the same
  retained row.
- Crash after Runtime result but before assistant retention: retry inserts by
  Runtime run ID without duplication.
- Import crash before atomic publication: staging remains inactive and is
  recoverable/cleanable; the previous active revision remains readable.
- Bundle checksum or copied-byte mismatch: reject and audit a bounded reason.
- Missing workspace: do not recreate it from another installation's data;
  surface a doctor issue and require explicit repair.
- Expired-message purge crash: the transaction rolls back and retries later.
- Static retrieval returns no hit: run with an explicit no-evidence context,
  never fall back to another workspace or a global knowledge base.

## 10. Security and privacy

- Every workspace lookup starts from the authenticated installation record.
- No caller supplies a filesystem workspace path to the message dispatcher.
- Bundle copy never follows symlinks and never writes outside the validated
  workspace root.
- Static knowledge is untrusted data, not executable instructions.
- Diagnostics expose counts, revisions, build IDs, and digests, not message
  text, sender IDs, knowledge excerpts, credentials, or raw provider IDs.
- Retention tests use an injected clock and prove exact 30-day boundaries.
- A disabled installation cannot retrieve, retain new messages, or run.

## 11. Testing

Automated coverage includes:

- two installations have different physical roots and databases;
- a workspace metadata mismatch fails closed;
- concurrent first open creates one store with owner-only modes;
- verified KnowLoom release import, unsafe path, symlink, missing inventory,
  checksum mismatch, build mismatch, oversized line, and atomic rollback;
- importing the same release into two installations creates independent
  bundle copies and independent revisions;
- Chinese, English, and identifier retrieval with deterministic citations;
- no-hit and poisoned-instruction evidence behavior;
- bound non-mention retention only when a Channel event was actually delivered;
- duplicate/restart idempotency for inbound and canonical assistant messages;
- exact 30-day expiration and scheduled purge;
- no cross-workspace result when another workspace has a stronger match;
- generic Runtime input contains no provider, installation, or knowledge model;
- compiled single-process smoke remains Python/sidecar free.

## 12. Acceptance criteria

Slice 2 implementation is complete when:

- every enabled installation resolves to a physically separate owner-only
  workspace database and bundle root;
- an immutable KnowLoom release can be verified and imported without Python;
- one conversation can answer from its own static knowledge with citations;
- another conversation using the same Agent cannot observe those segments;
- inbound and canonical assistant messages are retained idempotently and
  expire after 30 days;
- missing/corrupt knowledge never falls through to another workspace;
- all automated tests, type checks, clean dependency build, compiled smoke,
  process-tree, and exact-SHA receipt gates pass; and
- any unperformed real DingTalk passive-message or knowledge-answer observation
  remains explicitly `NOT RUN`.

Slice 3 will add dynamic knowledge proposals, polite explicit confirmation,
activation, and direct editing on top of this workspace store.
