# DingTalk streaming card setup

VoxLoom uses one DingTalk AI card instance for each answer. General answers and
coding work may use separate templates while sharing the same public output
contract. The card is created as soon as the request is accepted and is then
updated in place until the Runtime accepts the final answer. Completed cards
carry the actual model, elapsed time, generation speed, completion time, and a
compact 👍/👎 feedback footer.

In a direct conversation, a completion check may ask the model to revise an
already streamed reply. That reply remains on the same card with an explicit
unverified label while revision continues. Empty tool turns do not erase it.
If execution is interrupted, the card retains the available partial reply as
unfinished, alongside the failure reason; earlier progress commentary is not
presented as the answer. Permission, safety and visibility changes still remove
content that must no longer be shown. Group cards continue to wait for an
accepted answer.

The executor requires a working `rg` (ripgrep) on its service `PATH`. Without
it, the pinned Runtime uses a synchronous search fallback that can block
heartbeats in large workspaces. Remote deployment checks this prerequisite
before updating sources or stopping services. After adding `rg` to a running
executor, restart that executor so the Runtime clears its cached missing-tool
result.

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


进展使用同一张卡，标题与运行状态显示“思考中”。运行中只显示当前一句进展（由共享旁白生成器给出：模型写的一句可用旁白，否则按工具类别派生的计数句，原始长文本、列表或路径不会上卡），原地改写，并最多保留前两条较早进展；最终完成的纯文本答案末尾附一行仅用于展示的小结（如“使用 3 次工具，用时 42 秒”，不进入公开回复记录）。结构化进展行（下述）最多 5 行，内容为较早进展加当前一句。验证支持的模板使用 `progressLine1` 至 `progressLine5` 五个普通文本字段，和流式 Markdown 正文分开渲染。新条目保留前面的行，超过 5 行移除最早行；只更新改变的进展字段，不重发正文。新一轮未分类文字开始输出时，历史进展仍保留；最终完成时清空进展。流式回答收尾会用答案替换同一卡片正文（超出客户端渲染上限的部分改走普通消息），并在最终状态更新中一并保存该正文；不会只追加末尾链接或空串，也不会另建一张答案卡。发送重试保持相同操作 ID 和相同正文。

群答案不再生成可下载附件，也不会另建答案卡。卡片正文受客户端渲染上限约束（实测约 11K 字符，超过约 13K 的整段更新会返回 500 `system.busy`）：超过 1K 字的长答案，终态卡片不再堆全文，而是显示一段不超过 200 字、说人话只说重点的模型摘要（去掉 markdown、emoji 和开场白套话，按句界截断），末尾标注「（全文 X 字，以上为重点结论）」，并附一个签名报告链接 `GET /reports/<taskId>?key=<hmac>`，在浏览器里直接渲染完整 Markdown，无需登录或下载；页面右上角另提供 `?raw=1` 的纯文本原文。摘要由一次无工具模型请求生成（终态最多等 15 秒），失败或超时则回退为前 1K 的机械截断重点加同样的链接。报告链接只在 console 配了 `--public-origin https://…` 时生成：console 把公网 origin 发布到数据目录，serve 自动发现并据此签发链接，无需再设环境变量；只发布公网 origin，回环地址不发布（避免手机死链）。答案里引用的产物（例如 `report_torch211_v4.md`）也会附签名链接 `GET /artifacts/<userId>/<revision>?key=<hmac>`，直接渲染产物正文，不用下载；产物报告分支的摘要标注为「（重点摘要，完整报告见下方产物）」。没有可用公开 origin 时回退为前 10K 留在卡片、其余按行边界拆成普通 Markdown 消息（≤3000 字符，围栏代码块在消息边界闭合与重开）。若终态卡片更新持续被服务端拒绝，改为发送普通消息而不是新建卡片：全文仍无损投递，已生成的摘要会以「【要点】…」加报告链接前置在全文之前。API 成功和宿主投递账本都不能替代客户端显示验收。

只有匹配当前连接及模板的 E0 验收记录含 `structuredProgress: true` 时才启用独立进展。验收必须包含新模板五行字段的创建、滚动更新和清空；旧记录缺少该字段时继续使用兼容的合并 Markdown 展示。该兼容方式在滚动移除最早条目时仍需要完整快照。

错误状态可能隐藏流式正文，失败收尾仍写入完整错误说明，确保失败卡片可读。


等待用户回复时，卡片标题显示“等你回复”，停止运行指示。单个单选问题可显示原生选项按钮；多问题、多选或没有选项的问题保留文字回复。按钮仅允许原发起人回答当前问题；重复点击幂等，旧卡片不能回答后续问题。题目只渲染结构化内容一次，不重复拼接兼容摘要。

发布模板时需包含 `questionChoices` 循环变量与 `voxloom_question_reply` 按钮回调。仅更新二进制不会让旧模板出现按钮；仅更新模板也不会补齐服务回调。按钮回调先写入宿主的持久队列，Console 验证当前问题后继续原任务。独立账号通道经已认证的 worker IPC 返回宿主处理，不直接访问平台数据目录。

钉钉来源定时任务支持 `task_page`、`conversation` 和 `initiator` 三种目的地。`initiator` 仅用于用户明确要求私发给自己，由宿主绑定已核实的发送者和原通道机器人，无需模型填写 userId。默认投递行为不改变。计划归发起人所有，共享凭据仍只用于获授权的执行；机器人、收件人绑定或原群共享执行身份变更后，计划停止通道投递并留下可查询的失败原因，不切换个人身份或改回群发。

更换连接的问答／代码卡片模板 ID 后，必须对新模板重新运行真实接口验收并更新 `control/task-card-verdict.json`。验收证据绑定连接 ID 与模板 ID；旧模板的证据不能复用，否则新任务会走普通消息投递。可创建不向会话投递的验证卡，核对重复创建、重建客户端续更及完成更新重试，再重载通道服务；不得仅改写验收 ID 伪造通过。

## 数字分身（本人 DWS 身份）的卡片

数字分身不复用本文的机器人通道和自定义模板。它由宿主直接以本人 DWS 身份调用 `dws chat +messages-send-card` 创建流式文本卡，并在任务进行中原地更新。卡片在任务接纳后立即出现，进度最多每 2 秒刷新一次并保留最近 8 行；完成时用最终答案替换进度（`flowStatus=3`），过程不可再展开；失败或取消折叠为固定的一行提示（`flowStatus=5`）。`--yes` 只由宿主在冻结参数后追加，模型或 HTTP 调用方不能自带确认参数。

该路径只依赖受管 DWS 版本 `v1.0.62` 的固定卡片契约，不需要导入模板、不需要向群添加机器人。卡片创建或更新不可确认时，最终内容回退到既有的 `chat +messages-reply` 文字发送，仍受发送许可和幂等键约束。卡片状态保存在 `<platformRoot>/control/twin-cards.sqlite`（0600），不保存卡片正文；与个人 control 数据库一起备份即可。

## 最终交付契约

支持 `runtime.irrevocable-final-delivery.v1` 的嵌入式 Runtime，对开启输出回调的
通用任务先完成候选与执行检查，再用独立的无工具请求实时交付最终正文。
最终正文开始后不再因质量门禁撤回或自动重试；断线保留已输出内容并标注中断。
这增加一次模型调用，仍受原任务预算限制。旧 Runtime 和隔离 personal 执行路径
保持原协议，不宣称具备此承诺。完整候选和检查记录仍保留在 Console。
