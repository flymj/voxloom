# DingTalk streaming card setup

VoxLoom uses one DingTalk AI card instance for each answer. The card is created
as soon as the request is accepted and is then updated in place until the
Runtime accepts the final answer. The card also carries a real title and a
compact 👍/👎 feedback footer.

## Import the template

1. Open the DingTalk [Card Platform](https://open-dev.dingtalk.com/fe/card) and
   create an IM card template.
2. From the menu in the upper-right corner, choose **More → Import**.
3. Import
   [`assets/dingtalk/voxloom-ai-card-template.json`](../../assets/dingtalk/voxloom-ai-card-template.json).
4. Confirm that the template is an AI card and contains:
   - a public string variable named `title`;
   - a public Markdown variable named `content`;
   - a hidden string variable named `flowStatus`;
   - a completed-state `Feedback` component with like/dislike enabled;
   - pending, writing, completed, and failed states.
5. Save and publish the template, then copy the generated template ID. An
   existing published template is not changed merely by upgrading VoxLoom:
   re-import this asset and publish the new template revision before testing
   title or feedback behavior. The
   import file deliberately contains no application identity or credentials.

The import envelope and AI-card schema were checked against DingTalk's official
[`open-dingtalk/dingtalk-card-examples`](https://github.com/open-dingtalk/dingtalk-card-examples)
repository at commit `2201b867795e273c0b1ac6d908d72cbc486e19bb`, including its
“typewriter streaming AI card” example. Local tests validate the four-field
import envelope, AI extension, variables, and streaming Markdown component.
The DingTalk console import and real-client rendering remain live acceptance
checks; do not treat the local schema check as proof that DingTalk accepted the
template.

## Configure a connection

Read the current connection revision:

```bash
voxloom channel show --connection CONNECTION_ID --json
```

Then attach the published card and, if direct chat should auto-bind, the
default Agent. The reaction IDs must come from this DingTalk organization's
text-emotion catalog; sample IDs from another organization are not portable.
Configure the emotion and background IDs as a pair:

```bash
voxloom channel configure \
  --connection CONNECTION_ID \
  --default-agent AGENT_ID \
  --streaming-card-template-id CARD_TEMPLATE_ID \
  --streaming-card-content-key content \
  --reaction-emotion-id ORGANIZATION_EYE_EMOTION_ID \
  --reaction-background-id ORGANIZATION_EYE_BACKGROUND_ID \
  --expected-revision REVISION \
  --json
```

Changing the default Agent affects only new direct conversations. Existing
direct conversations retain their own installation, workspace, and Runtime
session. Groups still require an explicit bind and only run when the robot is
mentioned.

## Diagnose before serving

```bash
voxloom doctor --deep --json
```

A ready deep report has all three fields set to `passed`:

- `deepVerticalLoop`
- `runtimeOutputProjection`
- `messageLifecycle`

The last two checks prove that durable public Runtime output reached one fake
card and that the lifecycle order was reaction, card creation, reaction
removal, then final card content. They do not contact DingTalk. Provider
identifiers and credentials are redacted from diagnostics.

If the reaction IDs are absent, normal answers still work but the connection
does not advertise reaction support and no processing reaction is attempted.
`doctor` reports the missing configuration so a live gate cannot accidentally
claim the full lifecycle.

## Live expectations

For an eligible direct message or a mentioned, bound group message:

1. DingTalk shows a 👀 reaction on the incoming message.
2. The first visible answer text creates one card and removes the reaction.
3. Further text updates that same card.
4. The terminal update contains the Runtime's canonical accepted answer.
5. The completed card shows 👍/👎; a click is durably stored before the Stream
   callback is acknowledged. A later click by the same user updates the current
   reaction without deleting the audit event.
6. On a terminal failure, VoxLoom removes the reaction and shows a short,
   non-sensitive failure message.

If no card appears, first check the published template ID and the `content`
key. Then run the deep doctor and inspect the connection health. Never paste a
ClientSecret into command-line arguments or diagnostic output.
