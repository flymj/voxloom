# Group files and images: client wiring (phase G4)

How a desktop client sends, shows, downloads and removes files in a group, and what an Agent does with them. Names are the SDK 1.4.21 methods of
`@voxloom/agent-client`; paths are under `/api/agent/v1`. Capability `groupFiles` (`supportsGroupFiles(meta)`); images for ordinary runs: `runImages`
(`supportsRunImages(meta)`). Owner door: management-preset key. Design: `2026-11-25-group-chat.md` section 5. Always talk to the engine the person is on
(their own); it moves the bytes to the group's home and fetches them back for you.

## The model

An attachment of a `message.posted` (at most 10 per message, part of the signed body):

```
{ sha256, name, mediaType, size, kind: "image" | "file", width?, height?, thumb?, private? }
```

`mediaType`, `size`, `kind`, `width`, `height` are the ENGINE's reading of the bytes (png, jpeg, webp, gif, pdf, zip, `text/plain`, else
`application/octet-stream`); a client cannot set them and the name plays no part: a text file called `photo.png` is `text/plain`, SVG and HTML are text, never
images. `name` is sanitised by the engine (no `/`, `\`, control or bidi-override characters, at most 255 characters, never starts with `.`). `thumb` is optional:
a base64 WebP of at most 48 KiB (49,152 bytes decoded) and at most 1,024 pixels a side, made by the client and carried inline in the event (the engine makes none;
it refuses what is not such a WebP: `thumb_invalid`, `thumb_too_large`). `private: true` keeps every note that rests on this message out of an Agent's long-term memory.
`file.removed {sha256, messageSeq}` marks an attachment removed; the message stays (show a placeholder).

## Sending (hash, upload to your own engine, post)

1. Hash the file: SHA-256, lowercase hex.
2. `uploadGroupBlob(groupId, bytes)` does the rest of this step. By hand: `HEAD /groups/:id/blobs/:sha256`:
   `200` + `X-Blob-State: held` (nothing to send), `202` + `X-Blob-Received: <n>` (an earlier upload stopped at `n`), `404` (nothing), `410` (removed or expired; uploading again is fine).
3. `PUT /groups/:id/blobs/:sha256` with the bytes: the whole file (`Content-Length`), or a range `Content-Range: bytes <start>-<end>/<total>` of at most 8 MiB (`putGroupBlob`;
   the SDK sends 4 MiB). Answers `200 {state: "complete", mediaType, kind, width?, height?, replayed}` or `202 {state: "partial", received}`. A wrong `start` is `409`
   `offset_mismatch` with `details.received`: go on from there (start at 0 to begin again). The blob exists only when its SHA-256 is the name (`400 hash_mismatch`, nothing kept).
   Refusals carry numbers in `details` and the message: `413 file_too_large {size, maxFileBytes}` (default 25 MiB, at most 100 MiB), `413 group_quota_exceeded {size, usedBytes, quotaBytes}` (default 1 GiB),
   `413 chunk_too_large`. Read the limits first from `GET /groups/:id` -> `files`, usage from `fileUsage`.
4. `POST /groups/:id/messages { eventId, text, attachments: [{ sha256, name, thumb?, private? }] }` (`postGroupMessage`). `text` may be empty when there are attachments.
   Only those four keys are accepted. `invalid_request` `blob_missing` means this engine does not hold a blob (upload it first). On a member engine the answer is `202`
   with `pending`; the engine sends the files to the home first, then the post, and the logged event replaces the pending one (same `eventId`). Retries keep the same `eventId`.
   A post the home refuses (a limit changed meanwhile) is dropped and reported in `home.problems`.

## Showing and downloading

- Thumbnails come with the event. Everything else is fetched when needed: `GET /groups/:id/blobs/:sha256` (`getGroupBlob`), whole or `Range: bytes=a-b`, `a-`, `-n`
  (`206`, `Content-Range`; `416` when unsatisfiable). It is served as the sniffed type with `Content-Disposition: attachment` and `nosniff`. On an engine that only knows
  the event (a replica), the first `GET` fetches the file from the home and keeps it; `HEAD`/`GET .../blobs/:sha256/meta` say `state: "remote"` until then
  (`held`, `partial`, `removed`, `expired`). A file the home no longer holds is `404 blob_unavailable`; a removed one `410 blob_removed`; an expired one `410 blob_expired`.
- Draw images only for `image/png | jpeg | webp | gif`; everything else is a chip with Save as. Never render a `text/plain` file as markup.
- A blob is never served or accepted for a group the caller is not a member of (`group_not_found`).

## Removing

`DELETE /groups/:id/messages/:messageSeq/attachments/:sha256` (`removeGroupFile`): the poster, the owner of the Agent that posted it, or an admin. Answers
`{ eventId, state: "removed" | "pending", replayed }` (`pending`: this engine is not the home; the removal is a proposal). The log gets `file.removed`; every engine deletes
the blob when it folds the event (best effort across engines: say so in the UI). The same bytes attached to another message stay until that attachment is removed too.
Deleting the group deletes its blob directory. Retention (`settings.files.retention`: `forever | 90d | 30d`) expires blobs without an event (`410 blob_expired`).

## Limits and settings

`PATCH /groups/:id { settings: { files: { maxFileBytes?, quotaBytes?, retention? } } }` (`updateGroup`): `maxFileBytes` 65,536 to 104,857,600; `quotaBytes` 1,048,576 to 10 GiB;
`retention` `forever | 90d | 30d`. `GET /groups/:id` shows the effective `files` and `fileUsage {usedBytes, blobs}`. Anything outside the bounds is `invalid_files`.

## What an Agent sees

For a granted turn the attachments of the messages in the transcript window are given to the run, newest first under the run's limits (images: 8, 8 MiB each, 20 MiB in all;
files: 8, 512 KiB each, 2 MiB in all; what is left out is said in the transcript):

- an image goes as vision input when the Agent's model takes images; otherwise the transcript says `[image: name, WxH]` (`too large to view` over the limit);
- another file is placed in the run's inbound files and listed with its name, type and size;
- a file the engine cannot get within 20 seconds is listed as not available and the turn goes on.

An Agent shares a file of its own with `agent_self.group_share {path | artifact_id, name?}` (group runs only). The path must be in its own working directories. The
file is held aside, then the Agent's OWNER must approve: the run parks (`turn.waiting`, `kind: "approval"`; the run's `mcpApprovals` has `serverId: "voxloom-group"`,
`tool: "share_file"`, `level: "high"`, the summary names the file and the group) and the owner decides with `POST /runs/:id/approvals/:approvalId` (`approve`) using the run id of
`GET /groups/:id` `waiting`. Approved: the file is attached to that turn's reply. Declined or expired: nothing reaches the room. No standing approval applies.

## Runs with images (not groups)

`POST /runs` takes `images: [{ name, mediaType, contentBase64 }]` (`startRun({ images })`): png, jpeg, webp, gif; at most 8, 8 MiB each, 20 MiB in all. An Agent whose model takes no
images is refused up front: `invalid_request`, `details.toolCode: "model_no_vision"`. `files` is unchanged.
