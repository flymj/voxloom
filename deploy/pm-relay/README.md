# Private PM relay

`src/p2p/cloud-run.ts` starts a dedicated, single-instance relay for synthetic devices. It has no account API, agent directory, push webhook, credential store or offline inbox. The existing general-purpose VoxLoom relay keeps its own policy. Do not point public traffic at this pilot.

## Local check

From the repository root, with the locked dependencies and Bun 1.4.2 installed, run

```sh
bun test tests/pm-link.test.ts tests/pm-relay.test.ts tests/p2p-relay.test.ts
ctx="$(mktemp -d)"
bun build src/p2p/cloud-run.ts --target=bun --outfile "$ctx/relay.mjs"
cp deploy/pm-relay/Dockerfile "$ctx/"
shasum -a 256 "$ctx/relay.mjs" "$ctx/Dockerfile"
```

Review the two-file context and pin the base image by its reviewed digest for release. Never use the source tree as the build context. Do not include key files, deployment credentials or a client data directory in the image.

For a local pilot use **Copy public identity** on each test device. Make a JSON array of the resulting objects, each with only `engineId` and `publicKey`. The array must contain 1–64 distinct entries. Pass that JSON in `VOXLOOM_RELAY_MEMBERS`. Run the bundle on a private host or in a container bound only to loopback. It listens on `0.0.0.0:$PORT` with default port 8080. Terminate TLS at a trusted ingress for nonlocal clients. Check `GET /startupz` and `GET /healthz`, then the signed WebSocket handshake on `/relay/v1/connect`. A successful HTTP health check alone gives no evidence of routing.

Choose the same custom HTTPS origin on the test devices, with no path or embedded credentials. Create a ten-minute invitation in the target Workbench. Add it from the clipboard or scan in Flybots, compare device fingerprints over a trusted channel, grant the contact, and accept a test request. Verify progress, reply, completion after caller restart and denial after revocation. Destroy test profiles only after the test. Disabling sharing revokes incoming grants. Disconnecting the relay preserves them.

## Operational limits

The official client origin is `https://voxloom.cloud.run`. It is gated off until a separate release. The pilot accepts up to 16 simultaneously registered devices plus eight handshakes. Keep the service private and use a single revision and instance with enough concurrency for upgrade requests and probes. Session affinity cannot guarantee co-location. In-memory routes disappear on disconnect or replacement. The clients own the durable ledger and retry with the original identifiers. A multi-instance deployment needs shared routing before scaling. Bound long WebSocket lifetimes, watch connection churn and active-instance cost, and never log tokens, invitations, task content or keys.

For IAM-private staging use short-lived platform credentials supplied by a trusted synthetic test harness for the exact service origin. Never ship them with the desktop or mobile apps. Production ingress, identity enrollment, quotas, rollback and switching the official client gate require separate operator approval. No cloud or IAM operation is part of these commands.

## Client artifacts

`sdk/pm-link` is the authoritative desktop implementation. Regenerate the two checked-in copies with the same pinned Bun. Neither client build needs to read a sibling repository. The generated bundle includes its third-party notices in the sibling `THIRD_PARTY.txt`.

```sh
bun scripts/export-pm-link.ts ../aerie/vendor/pm-link ../flybots/vendor/pm-link
bun scripts/export-pm-link.ts --check ../aerie/vendor/pm-link ../flybots/vendor/pm-link
# Optional on macOS with Xcode and the Flybots source checkout
bun scripts/pm-interop.ts ../flybots/ios
```

The interop check uses an ephemeral Swift identity, real encrypted WebSocket frames and synthetic tasks on loopback. It does not access the device Keychain or a real user's PM.
