# One reply behaviour for channel robots

Status: accepted design, 2026-12-22. Package V3 of the "one voice, one conversation shape" work
(flymj/aerie `docs/design/agent-voice-and-steps.md`). Owner decision: whether an answer gets a detail page is the
Agent's choice, not a host rule.

## Problem

What a person sees in a DingTalk conversation depends on host rules they cannot know:

- An answer over a fixed length is replaced by a digest of at most 250 characters, written by a separate model
  request without the Agent's persona, plus an "open the full report" link.
- When a report artifact exists, a lower threshold replaces the answer with its first 1,000 characters.
- Every finished group card carries "view the full execution process", and every unreferenced artifact is appended as
  a "产物报告" list.
- A plain-message fallback starts with a "【要点】" digest.
- Prompts tell the Agent to write its first ~1,000 characters as a key answer because the card will cut it.
- Knowledge answers, private tasks, group tasks and coding tasks each have their own wording and layout.

## Rules

1. **The answer is the Agent's text.** The host never summarises, rewrites, shortens, prefixes or labels it.
   It may only redact secrets, make Markdown safe for the channel, resolve links and add the mention and quote.
2. **Length is a transport matter.** Text over a channel limit continues in the following messages, in order and
   complete, split at paragraph boundaries. No threshold turns it into something else.
3. **A detail page is the Agent's choice.** The Agent has one tool that publishes a page (Markdown or HTML it wrote)
   and returns a link that opens for this conversation's audience. The Agent puts the link in its reply where it
   wants it. No tool call, no page. The tool description says what it is for (long evidence, tables, reports people
   will reopen) and that short answers do not need one; it sets no length rule.
4. **What the Agent does not mention, the reply does not show.** The host does not append artifact lists. The publish
   result tells the Agent that a deliverable is visible only if the reply links it.
5. **The process link is not part of an answer.** The host shows a way to the task page only when it has something to
   say itself: a failure, an interruption, or a wait that needs the person.
6. **One presentation for every kind of run.** Knowledge answer, private task, group task, coding task, routine and
   twin use the same presenter: live status line while working, then the answer. Host-written text exists only for
   facts the Agent cannot state (failed, stopped, waiting for approval, result visible only to the requester).
7. **Routing stays, unseen.** Internal routing decides authority, repository access and isolation. It must not
   change tone, layout, headings or whether a page appears.

## What does not change

Audience checks, taint and visibility rules, approvals, secret redaction, signed-link verification, delivery
receipts, idempotency, resume after restart, and `NO_REPLY`. A page never widens the audience of the answer it belongs to:
where the answer is restricted to the requester, so is the page.

## Configuration

Long-reply threshold settings keep parsing and are ignored, with one startup log line naming them. Old signed report
links keep opening.
