# Contacts: client wiring (`capabilities.contacts`, SDK 1.5.1)

A contact is a standing, two-way relation between one account on this engine and one account on another engine. C1 of the
Flybots design `docs/design/2026-12-10-p2p-contacts.md`. A contact grants nothing yet; C2 adds which Agents a contact may see.

## Flow

| Who | Call | What happens |
|---|---|---|
| Ada's client | `createContactInvite({note?, expiresInDays?})` | Ada's engine mints a card (`vxc1_…`). The code holds a one-time secret: show it once, copy it in the main process, never log it. |
| Bo's client | `previewContactCard(code)` | Bo's engine reads the card locally: Ada's name, her engine fingerprint, the note, `privateAddress`, an `existing` contact. Nothing is sent. |
| Bo's client | `connectContact(code, {allowPrivate?})` | Bo's engine calls Ada's engine (pinned TLS, signed). Bo gets `pending_out`. A private (LAN) address needs `allowPrivate: true`, asked of Bo in words. |
| Bo's client | `requestContact({server, username, note?})` | Instead of a card (SDK 1.5.12, `supportsContactRequests`): Ada has an account on the server at that origin, and Bo needs none there. Bo's engine opens the connection and gets `pending_out`; the server then reaches Bo over it. |
| Ada's client | `contact.changed` event, `listContacts()` | Ada sees `pending_in` with Bo's name and fingerprint. Compare the fingerprint with what Bo reads on his screen. |
| Ada's client | `acceptContact(id)` / `declineContact(id)` | Both become `active`, or Bo sees `declined` (`endedBy: "them"`). |
| Either | `removeContact(id)` | Ends a contact or withdraws a request. The other side sees `removed` with `endedBy: "them"`. |

If Bo's engine has no public address, Ada's engine cannot call it: Bo's engine asks about its request every 60 s, and `syncContacts()`
asks at once (and about active contacts too). `noticePending: true` means a change of this side is not yet delivered; it is retried.

## Refusals

Every refusal keeps the closed Agent API code and carries its reason in `details.toolCode` (`CONTACT_REASONS`). The ones a client words:
`invalid_code` (copy the card again in full), `own_code`, `invite_used` / `invite_expired` / `invite_revoked` / `invite_locked` (ask for a new
card), `private_address` (ask before connecting with `allowPrivate`), `server_unreachable`, `user_not_found` and `tries_exceeded` (only `requestContact`), `peer_unreachable` (the other engine is offline or its address changed),
`peer_unsupported` (the other engine needs an update), `engine_key_mismatch` (do not proceed: compare fingerprints out of band),
`no_public_origin` (this engine has no public A2A listener, so it cannot hand out cards; it can still use other people's).

## What the page may see

Names, fingerprints, states, times and notes. Never the code after it was copied, an engine id, a key, an address or a pin.
