# Static knowledge operations

VoxLoom consumes an unpacked, immutable KnowLoom release-v2 directory. KnowLoom
builds and curates the release offline; the running VoxLoom service does not
import Python, start KnowLoom, or connect to a KnowLoom sidecar.

## Import into one conversation

Find the installation ID with `voxloom conversation list --json`, then import
the release into that installation only:

```bash
voxloom knowledge import \
  --installation INSTALLATION_ID \
  --release /path/to/unpacked/knowloom/release \
  --label "产品手册" \
  --json
```

The importer verifies the release-v2 manifest, exact payload inventory, every
SHA-256 checksum, Runtime build identity, segment bounds, and copied bytes. It
rejects symbolic links. Data is copied through a private staging directory and
published atomically below the installation workspace. Re-importing the same
label and release digest is idempotent.

## Inspect and search

```bash
voxloom knowledge list --installation INSTALLATION_ID --json
voxloom knowledge show --installation INSTALLATION_ID --bundle BUNDLE_ID --json
voxloom knowledge search --installation INSTALLATION_ID --query "如何恢复？" --json
```

Search uses VoxLoom's built-in TypeScript lexical index. Results never fall
back to another conversation, a global database, or a live KnowLoom service.
The query command may print excerpts because it is an explicit local operator
action; receipts and doctor output contain only counts, revisions, and digests.

Disable a bundle with its current revision:

```bash
voxloom knowledge disable \
  --installation INSTALLATION_ID \
  --bundle BUNDLE_ID \
  --expected-revision REVISION \
  --json
```

## Retention and maintenance

```bash
voxloom workspace status --installation INSTALLATION_ID --json
voxloom workspace purge --installation INSTALLATION_ID --json
voxloom workspace purge-all --json
```

Normalized inbound messages and canonical assistant replies expire exactly 30
days after they are recorded. VoxLoom also runs a bounded purge at startup and
hourly. A workspace identity mismatch fails closed and never causes a lookup
in another workspace.
