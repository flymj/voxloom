# DingTalk streaming card setup

VoxLoom uses one DingTalk AI card instance for each answer. General answers and
coding work may use separate templates while sharing the same public output
contract. The card is created as soon as the request is accepted and is then
updated in place until the Runtime accepts the final answer. Completed cards
carry the actual model, elapsed time, generation speed, completion time, and a
compact 👍/👎 feedback footer.

## Import the template

1. Open the DingTalk [Card Platform](https://open-dev.dingtalk.com/fe/card) and
   create an IM card template.
2. From the menu in the upper-right corner, choose **More → Import**.
3. Import the general-answer template:
   [`assets/dingtalk/voxloom-ai-card-template.json`](../../assets/dingtalk/voxloom-ai-card-template.json).
   To give coding work its own discovery/review presentation, also create a
   second AI card and import
   [`assets/dingtalk/voxloom-code-review-card-template.json`](../../assets/dingtalk/voxloom-code-review-card-template.json).
4. Confirm that the template is an AI card and contains:
   - a public string variable named `title`;
   - a public Markdown variable named `content`;
   - a public Markdown variable named `generationMeta`;
   - a hidden string variable named `flowStatus`;
   - a completed-state `Feedback` component with like/dislike enabled;
   - pending, writing, completed, and failed states;
   - a native `AIPending` activity indicator after the writing-state content.
     Keep it mounted throughout `flowStatus=2`, including gaps between progress
     or answer frames. Terminal branches do not render it. The indicator runs
     in the client, so no synthetic progress messages or heartbeat updates are
     needed to keep it animated.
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

Then attach the published general-answer card and, optionally, the coding card:

```bash
voxloom channel configure \
  --connection CONNECTION_ID \
  --streaming-card-template-id ANSWER_CARD_TEMPLATE_ID \
  --coding-card-template-id CODE_REVIEW_CARD_TEMPLATE_ID \
  --streaming-card-content-key content \
  --reaction-emoji '👀' \
  --expected-revision REVISION \
  --json
```

`--coding-card-template-id` is optional. When omitted or cleared, every coding
path falls back to the general-answer template, so existing connections retain
their previous behavior. Set the default Agent independently with `voxloom
channel default-agent`.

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
3. Further text updates that same card. Progress keeps the latest five
   meaningful lines, replacing the oldest as new findings arrive. Tool
   completion, empty results and generic started/finished receipts are not
   progress copy; describe the direction, the next step and the intended goal.
4. The terminal update contains the Runtime's canonical accepted answer.
5. The completed card shows 👍/👎; a click is durably stored before the Stream
   callback is acknowledged. A later click by the same user updates the current
   reaction without deleting the audit event.
6. On a terminal failure, VoxLoom removes the reaction and shows a short,
   non-sensitive failure message.

If no card appears, first check the published template ID and the `content`
key. Then run the deep doctor and inspect the connection health. Never paste a
ClientSecret into command-line arguments or diagnostic output.


进展使用同一张卡，保留最近 5 条，标题与运行状态显示“思考中”。条目到达时追加新增文本；内容相同不发送更新。超过 5 条移除最早条目、正文被更正或进程恢复后，使用完整快照恢复卡片。流式回答收尾只确认完成和更新状态，不重新发送已显示的正文。

错误状态可能隐藏流式正文，失败收尾仍写入完整错误说明，确保失败卡片可读。
