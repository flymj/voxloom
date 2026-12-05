# Operator Agent 单屏分层改造 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** operator 的 Agent 列表与配置页改为已批准的单屏分层方案，随后把参与者端同一编辑器对齐到该布局。

**Architecture:** 控件与草稿/校验/保存逻辑只保留一份（`features/agents/view.ts`），新增 operator 展示层 `features/agents/studio.ts`（分区注册表 + 面板装配 + 脏标记 + 子页签）。view.ts 把控件先装进"逻辑组节点"，再按身份走两条装配路径。参与者对齐阶段复用同一装配路径，只扩展分区注册表。

**Tech Stack:** TypeScript + Bun、控制台自有 DOM helper（`ui/dom.ts`）、happy-dom 风格的桩 DOM 测试（`tests/console-client`）、`scripts/build-console.ts` 生成 `src/admin/console/generated.ts`。

**绑定视觉基准：** `.superpowers/brainstorm/20734-1796466121/content/agent-studio-hifi.html`（artifact `cqj6kdwgvw2szhmvt5l5lgp2my` v1）。设计文档：`docs/superpowers/specs/2026-12-05-operator-agent-single-screen-design.md`。

**硬约束：**
- CSS 禁止 `url(`、`@import`、`@font-face`、`image-set`、反斜杠、http(s)（`scripts/lib/console-bundle.ts:25-31`）。样式追加到 `styles/ui.css`，以 `.va-page[data-layout="studio"]` 作用域；不新增 CSS 文件（构建用显式清单）。
- 头像用 `servicePortrait`，图标用 `icon()`（`ui/dom.ts`），不得引入样稿的占位 SVG 或 data-URI。
- 不改任何管理 API / 路由 / 本地存储键；`bun run console:build` 后 `generated.ts` 必须同步。
- 只提交到本地；双远端推送与部署需另行授权。

---

### Task 1: 变更字段模型 `changedAgentFields`

**Files:**
- Modify: `src/admin/console/client/features/agents/model.ts:408-422`
- Test: `tests/console-client/agents.test.ts`

- [ ] **Step 1: 写失败测试**

在 `tests/console-client/agents.test.ts` 新增（文件已有 `editorHarness` 与 `agentDraft` 相关 import，从 `.../features/agents/model.ts` 增导 `changedAgentFields`）：

```ts
test("changedAgentFields: keys, labels and owning sections; kind is its own platform change", () => {
  const original = emptyAgentDraft();
  expect(changedAgentFields(emptyAgentDraft(), original)).toEqual([]);
  const draft = { ...emptyAgentDraft(), displayName: "B", kind: "qca" as const, instructions: "x", pzoneAccess: "public" as const };
  const fields = changedAgentFields(draft, original);
  const byKey = Object.fromEntries(fields.map(f => [f.key, f]));
  expect(byKey.displayName).toMatchObject({ label: "名称", section: "basic", controlId: "field-displayName" });
  expect(byKey.kind).toMatchObject({ label: "执行位置", section: "platform", controlId: "field-kind" });
  expect(byKey.instructions).toMatchObject({ section: "instructions", controlId: "field-instructions" });
  expect(byKey.pzoneAccess).toMatchObject({ section: "limits", controlId: "field-pzoneAccess" });
  expect(changedAgentFields(draft, null)).toEqual([]);
  // 冲突条文案保持原有字段名（新增"执行位置"）。
  expect(changedFieldLabels(draft, original)).toEqual(["名称", "执行位置", "模型", "指令", "高级"]);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun test tests/console-client/agents.test.ts -t changedAgentFields`
Expected: FAIL（`changedAgentFields is not a function`）

- [ ] **Step 3: 实现**

`model.ts` 中把 `changedFieldLabels` 的 `checks` 重构成单一数据源：

```ts
export interface AgentFieldChange { key: string; label: string; section: string; controlId: string }
export function changedAgentFields(draft: AgentDraft, original: AgentDraft | null): AgentFieldChange[] {
  if (!original) return [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const checks: Array<[key: string, label: string, section: string, controlId: string, changed: boolean]> = [
    ["displayName", "名称", "basic", "field-displayName", draft.displayName !== original.displayName],
    ["kind", "执行位置", "platform", "field-kind", draft.kind !== original.kind],
    ["modelId", "模型", "model", "field-modelId", draft.modelId !== original.modelId],
    ["thinkingEffort", "思考强度", "model", "field-thinkingEffort", draft.thinkingEffort !== original.thinkingEffort],
    ["backupModelId", "备用模型", "model", "field-backupModelId", (draft.backupModelId ?? null) !== (original.backupModelId ?? null)],
    ["instructions", "指令", "instructions", "field-instructions", draft.instructions !== original.instructions],
    ["skills", "Skill", "capabilities", "", !same(draft.skills, original.skills)],
    ["continuousTask", "持续任务", "basic", "field-continuousTask", !same(draft.continuousTask ?? { enabled: false }, original.continuousTask ?? { enabled: false })],
    ["mcpServers", "MCP", "capabilities", "", !same(draft.mcpServers ?? [], original.mcpServers ?? [])],
    ["knowloomKbs", "知识库", "capabilities", "", !same(draft.knowloomKbs, original.knowloomKbs)],
    ["workspaceDirectories", "工作目录", "workspaces", "", !same(draft.workspaceDirectories, original.workspaceDirectories)],
    ["serviceProfile", "介绍", "intro", "", !same(draft.serviceProfile, original.serviceProfile)],
    ["advanced", "高级", "limits", "", !same(draft.limits, original.limits) || draft.pzoneAccess !== original.pzoneAccess || draft.dreamTime !== original.dreamTime],
    ["a2aPublished", "对外发布", "platform", "field-a2aPublished", draft.a2aPublished !== original.a2aPublished],
    ["disclose", "披露选项", "capabilities", "field-discloseKnowledgeSources", draft.discloseKnowledgeSources !== original.discloseKnowledgeSources || draft.discloseCodePaths !== original.discloseCodePaths],
  ];
  return checks.filter(([, , , , changed]) => changed).map(([key, label, section, controlId]) => ({ key, label, section, controlId }));
}
export function changedFieldLabels(draft: AgentDraft, original: AgentDraft | null): string[] {
  return changedAgentFields(draft, original).map(field => field.label);
}
```

注意：`modelId` 的 changed 不再包含 `kind !== original.kind`（kind 已独立），需同步修正 `agents.test.ts` 中依赖旧合并语义的断言。

- [ ] **Step 4: 运行确认通过**

Run: `bun test tests/console-client/agents.test.ts`
Expected: PASS（除本任务明确调整的旧断言外无回归）

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/agents/model.ts tests/console-client/agents.test.ts
git commit -m "refactor(console): derive agent change labels from keyed field changes"
```

---

### Task 2: `studio.ts` 分区注册表与面板装配

**Files:**
- Create: `src/admin/console/client/features/agents/studio.ts`
- Test: `tests/console-client/agent-studio.test.ts`（新建；复用 `tests/console-client/support` 的桩 DOM，参考 `agents.test.ts` 顶部 harness 的建法）

- [ ] **Step 1: 写失败测试**

```ts
test("studio layout: grouped nav, one visible panel, sub-tabs, dirty marks", () => {
  const groups = { basic: el("div"), model: el("div"), platform: el("div"), instructions: el("div"), skills: el("div"), mcp: el("div"), knowledge: el("div"), workspaces: el("div"), intro: el("div"), card: el("div"), limits: el("div") };
  const studio = createStudioLayout({ operator: true, record: false, attention: false, groups });
  const nav = studio.nav;
  expect(nav.querySelectorAll("button").map(b => b.dataset.target)).toEqual(["basic", "model", "platform", "instructions", "capabilities", "workspaces", "intro", "limits"]);
  expect(studio.panels.get("model")!.hidden).toBe(true);
  studio.activate("model");
  expect(studio.panels.get("model")!.hidden).toBe(false);
  expect(studio.panels.get("basic")!.hidden).toBe(true);
  expect(studio.nav.querySelector('[data-target="model"]')!.getAttribute("aria-current")).toBe("true");
  // 子页签
  expect(studio.tabPanels.mcp.hidden).toBe(true);
  studio.activateTab("mcp");
  expect(studio.tabPanels.mcp.hidden).toBe(false);
  expect(studio.tabPanels.skills.hidden).toBe(true);
  // 脏标记
  studio.setDirty([{ key: "modelId", label: "模型", section: "model", controlId: "field-modelId" }]);
  expect(studio.nav.querySelector('[data-target="model"]')!.className).toContain("as-dirty");
  expect(studio.nav.querySelector('[data-target="basic"]')!.className).not.toContain("as-dirty");
  studio.setDirty([]);
  expect(studio.nav.querySelector('[data-target="model"]')!.className).not.toContain("as-dirty");
  // 参与者分区只在提供时出现
  const both = createStudioLayout({ operator: false, record: true, attention: true, groups });
  expect(both.nav.querySelectorAll("button").map(b => b.dataset.target)).toEqual(["basic", "model", "instructions", "capabilities", "workspaces", "record", "attention", "limits"]);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun test tests/console-client/agent-studio.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `studio.ts`**

```ts
import { button, el, note } from "../../ui/dom.ts";
import type { AgentFieldChange } from "./model.ts";

export type StudioGroups = Record<"basic" | "model" | "platform" | "instructions" | "skills" | "mcp" | "knowledge" | "workspaces" | "intro" | "card" | "limits" | "record" | "attention", HTMLElement>;
export interface StudioOptions {
  operator: boolean; record: boolean; attention: boolean;
  groups: Partial<StudioGroups>;
  /** 面板头右侧操作（按分区 id）：停用 Agent、重新读取模型目录、恢复内置指令。 */
  headActions?: Partial<Record<string, HTMLElement[]>>;
}
interface SectionDef { id: string; group: string; title: string; description: string; footer: string; parts: string[] }

const DEFS: SectionDef[] = [
  { id: "basic", group: "身份与模型", title: "基本信息", description: "名称、头像与运行方式；这些信息对可访问此 Agent 的成员可见", footer: "生效范围：保存后对所有新会话与新任务生效", parts: ["basic"] },
  { id: "model", group: "身份与模型", title: "模型与思考", description: "主模型、备用模型与思考强度", footer: "备用模型只切换一次，避免多层重试放大", parts: ["model"] },
  { id: "platform", group: "身份与模型", title: "平台与发布", description: "仅平台操作者可见：执行位置与 A2A 对外发布", footer: "平台选项变更会影响外部可见性，保存前请确认", parts: ["platform"] },
  { id: "instructions", group: "行为与资源", title: "指令", description: "Agent 的角色、边界与工作方式", footer: "恢复内置指令只替换草稿，需保存后生效", parts: ["instructions"] },
  { id: "capabilities", group: "行为与资源", title: "能力绑定", description: "Skill、MCP 与知识库共用一份草稿", footer: "能力变更对正在运行的任务不追溯", parts: ["skills", "mcp", "knowledge"] },
  { id: "workspaces", group: "行为与资源", title: "工作目录", description: "Agent 可读写的目录与默认目录", footer: "删除目录只解除绑定，不删除磁盘内容", parts: ["workspaces"] },
  { id: "intro", group: "对外与限制", title: "介绍与名片", description: "对外介绍给使用者看；协作名片给其他 Agent 与成员看", footer: "介绍与名片随 Agent 版本保存，可被其他账号读取", parts: ["intro", "card"] },
  { id: "record", group: "对外与限制", title: "协作记录", description: "其他 Agent 与此 Agent 的协作历史", footer: "只读视图，随任务实时更新", parts: ["record"] },
  { id: "attention", group: "对外与限制", title: "通知节奏", description: "任务进展与结果的通知频率", footer: "保存后对此 Agent 的新任务生效", parts: ["attention"] },
  { id: "limits", group: "对外与限制", title: "访问与限额", description: "聊天访问范围、执行上限与经验整理", footer: "放宽访问范围会消耗所有者模型额度", parts: ["limits"] },
];

export function createStudioLayout(options: StudioOptions) { /* 见下 */ }
```

装配规则（实现必须满足，测试以此为准）：

- 分区可见性：`platform` 仅 operator；`intro` 仅 operator；`record` / `attention` 仅当对应 options 为 true；其余始终可见。参与者不含 platform/intro 时分组"身份与模型"只保留 basic/model，"对外与限制"保留 record/attention/limits。
- `nav` 是 `nav.as-nav`，组标题用 `div.as-group`，分区用 `button.as-item[data-target]`，`aria-current` 只在当前分区为 `"true"`，其余为 `"false"`；导航末尾附 `div.as-tip`，文案"一次只看一个分区。所有分区共用顶部同一份草稿，保存配置一次提交，不运行 Agent。"
- 每个分区是 `section.as-panel[data-panel]`：`div.as-ph`（`h2` + `p` 说明 + `div.as-acts` 放 `headActions[id]` 与摘要 chip `span.as-summary`）+ `div.as-pb.scroll`（装该分区 parts 对应的逻辑组节点）+ `div.as-pf`（footer 文案 + `span.as-rev`）。非当前分区 `hidden = true`。
- `capabilities` 面板头含 `div.as-tabs`，三个按钮 `data-tab="skills|mcp|knowledge"`，标签初始为 `Skill`、`MCP`、`知识库`；`activateTab(id)` 切换 `tabPanels` 的 `hidden` 与按钮 `as-on`。
- `setDirty(fields: AgentFieldChange[])`：先清掉所有 `as-dirty`，再按 `section` 给导航项加 `as-dirty`；`controlId` 非空时给对应控件最近的 `.field` 祖先加 `as-dirty`（没有该控件就跳过）。
- `setCounts({ skills, mcp, kbs })`：把子页签标签写为 `Skill · ${skills}`、`MCP · ${mcp}`、`知识库 · ${kbs}`，仅在对应值非 undefined 时更新。
- `setRevision(revision: number | null)`：所有 `.as-rev` 写为 `修订 vN` 或 `新建`。
- `setSummary(id, text)`：写该分区 `.as-summary` 文本，空字符串时 `hidden = true`。
- 返回 `{ node, nav, panels, tabPanels, activate, activateTab, setDirty, setCounts, setRevision, setSummary, section(): string }`；`node` 是 `div.as-main`，内含 nav 与面板容器。初始分区为 `basic`。

- [ ] **Step 4: 运行确认通过**

Run: `bun test tests/console-client/agent-studio.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/agents/studio.ts tests/console-client/agent-studio.test.ts
git commit -m "feat(console): add layered studio layout for the agent editor"
```

---

### Task 3: view.ts 接入 operator 布局

**Files:**
- Modify: `src/admin/console/client/features/agents/view.ts`（整体装配，见下）
- Test: `tests/console-client/agents.test.ts`

- [ ] **Step 1: 改写旧布局断言为 operator 新契约**

替换 `agents.test.ts:983-1006` 两个用例与 1016-1027 折叠用例（参与者折叠断言移到参与者用例）：

```ts
test("operator studio: grouped nav with eight sections and a single visible panel", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const nav = h.document.body.querySelectorAll("nav").find((n: TestNode) => n.className.split(" ").includes("as-nav"))!;
  expect(nav.querySelectorAll("button").map((n: TestNode) => n.dataset.target)).toEqual(["basic", "model", "platform", "instructions", "capabilities", "workspaces", "intro", "limits"]);
  const visible = () => h.document.body.querySelectorAll("section").filter((n: TestNode) => n.className.split(" ").includes("as-panel") && !n.hidden).map((n: TestNode) => n.dataset.panel);
  expect(visible()).toEqual(["basic"]);
  nav.querySelectorAll("button").find((n: TestNode) => n.dataset.target === "platform")!.click();
  expect(visible()).toEqual(["platform"]);
  expect(h.byId("section-basic").hidden).toBe(true);
});
test("operator studio: platform options and chat access leave the advanced fold; intro and limits are not folded", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const platform = h.byId("section-platform");
  for (const id of ["field-kind", "field-a2aPublished"]) expect(platform.querySelectorAll("*").some((n: TestNode) => n.id === id), id).toBe(true);
  const limits = h.byId("section-limits");
  for (const id of ["field-maxConcurrentTasks", "field-maxChildAgentsPerTask", "field-maxTaskRuntimeSeconds", "field-maxChildRuntimeSeconds", "field-maxToolCallsPerTask", "field-dreamTime", "field-pzoneAccess"]) expect(limits.querySelectorAll("*").some((n: TestNode) => n.id === id), id).toBe(true);
  expect(limits.querySelectorAll("div").some((n: TestNode) => n.className === "va-grid3")).toBe(true);
  expect(h.document.body.querySelectorAll("*").some((n: TestNode) => n.className.split(" ").includes("vl-fold"))).toBe(false);
  const model = h.byId("section-model");
  for (const id of ["field-modelId", "field-backupModelId", "field-thinkingEffort"]) expect(model.querySelectorAll("*").some((n: TestNode) => n.id === id), id).toBe(true);
  const basic = h.byId("section-basic");
  for (const id of ["field-displayName", "field-service-portrait", "field-continuousTask"]) expect(basic.querySelectorAll("*").some((n: TestNode) => n.id === id), id).toBe(true);
  expect(basic.textContent).toContain("所属团队");
});
```

新增脏标记与校验定位用例：

```ts
test("operator studio: dirty fields mark their section, save state counts them, cancel clears", async () => {
  const h = await editorHarness({ displayName: "A", instructions: "x", modelId: "fixture:model" }, undefined, true);
  const dot = (id: string) => h.document.body.querySelectorAll("button").find((n: TestNode) => n.dataset.target === id)!.className;
  h.input("field-modelId-manual", "fixture:other");
  expect(dot("model")).toContain("as-dirty");
  expect(h.document.body.textContent).toContain("未保存 1 项");
  h.input("field-displayName", "B");
  expect(h.document.body.textContent).toContain("未保存 2 项");
  expect(dot("basic")).toContain("as-dirty");
  h.button("取消修改").click(); await flush();
  expect(dot("model")).not.toContain("as-dirty");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun test tests/console-client/agents.test.ts -t "operator studio"`
Expected: FAIL（`as-nav` 不存在）

- [ ] **Step 3: 实现 view.ts 分流**

具体改法（按现有行号定位，行号以当前文件为准）：

1. 文件顶部 `import { createStudioLayout } from "./studio.ts";`，并从 model.ts 增导 `changedAgentFields`。
2. 在 `const node = el("section", ...)` 后固定 `const operator = actions.operator === true;`（把 145 行的原声明上移并删除旧声明）。`if (operator) node.dataset.layout = "studio";`。
3. 逻辑组节点在装配前创建：

```ts
const group = () => el("div", "as-group-body");
const G = { basic: group(), model: group(), platform: group(), instructions: group(), skills: group(), mcp: group(), knowledge: group(), workspaces: group(), intro: group(), card: group(), limits: group(), record: group(), attention: group() };
```

4. 把控件的目标容器从旧分区改为逻辑组：
   - `grid` 拆成 `identityGrid`（名称、头像、持续任务、所属团队）与 `modelGrid`（模型、备用、思考强度、手动模型），都保留 `va-grid` 类。
   - `basic.append(...)` → 名称/头像/持续任务/仅问答 note/`teamLine` 进 `G.basic`；模型相关与 `catalogNote`、`重新读取模型目录` 进 `G.model`。
   - `operatorBlock` 拆成 `G.platform`（执行位置、readiness、qcaReload、remote、a2a、conversion、publishRow、publishHint、平台说明 note）与 `G.limits` 的访问范围部分（`access` + 说明 note）。参与者不会创建这些节点，保持原逻辑：`platformHost` 的"非 operator 但远端 Agent 要能看到执行位置"规则保留——参与者分支仍把 `G.platform` 挂进 `basic` 分区（现有 view.ts:376-378 行为）。
   - `introFold.body.append(...)` → `G.intro.append(...)`；`cardFold.body.append(...)` → `G.card.append(...)`；`advancedFold.body.append(...)` → `G.limits.append(...)`。
   - `instructions.append(...)` → `G.instructions.append(...)`；`resources.append(el("h3", "", "Skill"), skills, ...)` → `G.skills.append(skills)`、`G.mcp.append(mcpHost)`、`G.knowledge.append(knowledgeHost, 披露开关…)`；`workspaces.append(...)` → `G.workspaces.append(...)`。
5. 折叠只在参与者分支创建：

```ts
const introFold = operator ? null : foldSection({ title: "介绍", summary: introSummary });
const cardFold = operator ? null : foldSection({ title: "协作名片", summary: cardSummary });
const advancedFold = operator ? null : foldSection({ title: "高级", summary: () => `已改 ${advancedChangedCount(...)} 项` });
function refreshFolds() {
  if (operator) {
    studio?.setSummary("intro", introSummary());
    studio?.setSummary("limits", `非默认 ${advancedChangedCount(operator ? draft : { ...draft, pzoneAccess: "off" })} 项`);
  } else { introFold?.refresh(); cardFold?.refresh(); advancedFold?.refresh(); }
}
```

`introSummary` / `cardSummary` 提取自现有 `foldSection({ summary })` 闭包原文。参与者分支把 `G.intro` 装进 `introFold.body`、`G.card` 装进 `cardFold.body`、`G.limits` 装进 `advancedFold.body`，其余装配保持现状（含 `operatorBlock` 的替代物按参与者规则不创建）。
6. 装配：参与者走现有 `sections` 循环 + `sectionNodes` + `va-nav`；operator 走：

```ts
const studio = createStudioLayout({ operator, record: !!actions.record && !!initial.objectId, attention: !!actions.attention && !!initial.objectId,
  groups: G, headActions: { basic: [toggleButton], model: [reloadModelsButton], instructions: [resetInstructions] } });
```

`section-record` / `section-attention` 的异步填充改为写进 `G.record` / `G.attention`（参与者分支行为不变）。`section-capabilities` 等 id 由 studio 面板保留为 `section-<id>`，便于测试与锚点。
7. `change()` 与 `update()` 末尾统一调用：

```ts
const changes = changedAgentFields(draft, state.original);
studio?.setDirty(changes);
studio?.setCounts({ skills: draft.skills.length, mcp: mcpRows === null ? "…" : `${(draft.mcpServers ?? []).length}/${mcpRows.length}`, kbs: draft.knowloomKbs.length });
studio?.setRevision(state.objectId === null ? null : state.revision);
refreshFolds();
```

`update()` 里 saveState 文案：operator 用 `未保存 ${changes.length} 项`，其余不变。
8. `switchSection(id)`：operator 调 `studio.activate(id)`；参与者保持 `scrollIntoView`。`section()` 返回值 operator 取 `studio.section()`。
9. 校验定位：新增 `selectionIssue()` 返回 `{ message, section }`（`validateAgentSkills` → capabilities；`validateAgentSelection` 的知识库错误 → capabilities；其余 → model）。`requestSave()` 拦截时 operator 先 `studio.activate(issue.section)` 再 `showMessage(issue.message)`；参与者只 `showMessage`。`save.disabled` 仍用 `selectionError()`（可由 `selectionIssue().message` 派生）。
10. `toggleButton` 在 operator 从 `subLine` 移到基本信息面板头；`subLine` 对 operator 不再 append 它。参与者不变。

- [ ] **Step 4: 运行确认通过**

Run: `bun test tests/console-client/agents.test.ts && bun run typecheck:console`
Expected: PASS（参与者用例原样通过）

- [ ] **Step 5: Commit**

```bash
git add src/admin/console/client/features/agents/view.ts tests/console-client/agents.test.ts
git commit -m "feat(console): single-screen layered agent editor for operators"
```

---

### Task 4: studio 样式与 bundle

**Files:**
- Modify: `src/admin/console/client/styles/ui.css`（追加）
- Regenerate: `src/admin/console/generated.ts`

- [ ] **Step 1: 写样式**

在 `ui.css` 末尾追加，全部以 `.va-page[data-layout="studio"]` 开头：

```css
.va-page[data-layout="studio"] { display: flex; flex-direction: column; height: 100%; }
.va-page[data-layout="studio"] .as-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 176px minmax(0, 1fr); }
.va-page[data-layout="studio"] .as-nav { display: flex; flex-direction: column; gap: 1px; padding: 12px 10px; border-right: 1px solid var(--line); background: #f6f9fa; overflow: auto; }
.va-page[data-layout="studio"] .as-group { font-size: 10px; color: var(--muted); letter-spacing: .4px; padding: 10px 10px 5px; }
.va-page[data-layout="studio"] .as-item { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; padding: 6px 10px; border-radius: 6px; font-size: 12px; color: var(--ink); border: 0; background: none; }
.va-page[data-layout="studio"] .as-item:hover { background: #edf3f5; }
.va-page[data-layout="studio"] .as-item[aria-current="true"] { background: var(--tint); color: var(--accent); font-weight: 600; }
.va-page[data-layout="studio"] .as-item.as-dirty::after { content: ""; margin-left: auto; width: 5px; height: 5px; border-radius: 50%; background: #c9902f; }
.va-page[data-layout="studio"] .as-tip { margin-top: 14px; padding: 10px; border: 1px dashed var(--line); border-radius: 6px; font-size: 10.5px; color: var(--muted); background: var(--surface); }
.va-page[data-layout="studio"] .as-panels { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.va-page[data-layout="studio"] .as-panel { flex: 1; min-height: 0; margin: 14px 18px 16px; display: flex; flex-direction: column; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
.va-page[data-layout="studio"] .as-panel[hidden] { display: none; }
.va-page[data-layout="studio"] .as-ph { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
.va-page[data-layout="studio"] .as-ph h2 { font-size: 13px; }
.va-page[data-layout="studio"] .as-ph p { font-size: 11px; color: var(--muted); }
.va-page[data-layout="studio"] .as-acts { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.va-page[data-layout="studio"] .as-pb { flex: 1; min-height: 0; overflow: auto; padding: 12px 16px 16px; }
.va-page[data-layout="studio"] .as-pb .as-group-body > .hint:first-child { margin-top: 0; }
.va-page[data-layout="studio"] .as-pf { display: flex; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--line); background: var(--surface); font-size: 11px; color: var(--muted); }
.va-page[data-layout="studio"] .as-pf .as-rev { margin-left: auto; }
.va-page[data-layout="studio"] .as-tabs { display: flex; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 6px; background: var(--canvas); }
.va-page[data-layout="studio"] .as-tabs button { padding: 3px 11px; font-size: 11px; border-radius: 4px; color: var(--muted); border: 0; background: none; }
.va-page[data-layout="studio"] .as-tabs button.as-on { background: var(--surface); color: var(--accent); font-weight: 600; }
.va-page[data-layout="studio"] .field.as-dirty > .field-label::after { content: "已修改"; font-size: 9px; color: var(--warning); background: var(--amber-bg); border-radius: 3px; padding: 0 4px; margin-left: 6px; }
.va-page[data-layout="studio"] .field.as-dirty > input, .va-page[data-layout="studio"] .field.as-dirty > select, .va-page[data-layout="studio"] .field.as-dirty > textarea { border-color: #dfc08a; background: #fffdf6; }
.va-page[data-layout="studio"] .as-summary { font-size: 10px; color: var(--muted); }
@media (max-width: 1100px) {
  .va-page[data-layout="studio"] .as-main { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .va-page[data-layout="studio"] .as-nav { flex-direction: row; border-right: 0; border-bottom: 1px solid var(--line); }
  .va-page[data-layout="studio"] .as-tip { display: none; }
}
```

同时把 `node.dataset.layout = "studio"` 页面的滚动容器从 `.va-scroll` 换成 studio 面板：operator 分支 `form` 保留 `editor-form`，但不再加 `va-scroll`（滚动由 `.as-pb` 承担），`layout`（`va-body`）在 operator 下改为普通容器。

- [ ] **Step 2: 生成 bundle 并校验**

Run: `bun run console:build && bun run console:check`
Expected: 无输出错误；`generated.ts` 更新

- [ ] **Step 3: Commit**

```bash
git add src/admin/console/client/styles/ui.css src/admin/console/client/features/agents/view.ts src/admin/console/generated.ts
git commit -m "feat(console): studio layout styles and regenerated bundle"
```

---

### Task 5: operator 列表页

**Files:**
- Modify: `src/admin/console/client/features/agents/list.ts`
- Test: `tests/console-client/agents.test.ts`（列表用例）或 `tests/console-client/app.test.ts` 中既有列表断言

- [ ] **Step 1: 写失败测试**

```ts
test("operator list: capability column and inline 编辑 / 配置助手, no session column", () => {
  const list = createAgentList({ search: "", kind: "all", enabled: "all" }, { create() {}, reload() {}, select() {}, edit() {}, toggle() {}, assistant() {}, remove() {} });
  list.update([record], null, false, "", false, true);
  const heads = list.node.querySelectorAll("th").map((n: TestNode) => n.textContent);
  expect(heads).toEqual(["名称", "状态", "模型", "类型", "能力", "操作"]);
  expect(list.node.textContent).toContain("Skill 1 · MCP 0 · KB 0");
  expect(list.node.querySelectorAll("button").some((n: TestNode) => n.textContent === "编辑")).toBe(true);
});
```

（`record` 用文件里已有的 AgentRecord fixture；`remove` 存在即 operator，与现有判定一致。）

- [ ] **Step 2: 运行确认失败**

Run: `bun test tests/console-client/agents.test.ts -t "operator list"`
Expected: FAIL

- [ ] **Step 3: 实现 list.ts**

- `const operator = !!actions.remove;`
- operator 列：`名称 / 状态 / 模型 / 类型 / 能力 / 操作`，能力列 `render: a => \`Skill ${a.skills.length} · MCP ${a.mcpServers?.length ?? 0} · KB ${a.knowloomKbs.length}\``；操作列 render 返回含 `button("编辑", () => actions.edit(a.agentId), "button small text")` 与 `button("配置助手", () => actions.assistant(a.agentId), "button small text")` 的 `div.buttons`。
- operator 不传 `rowMenu`；参与者列与 `rowMenu` 原样保留。
- operator 概要：在 `head` 的 chips 追加 `statusBadge("neutral", "v" + agent.revision)`；`props` 行改为 `类型 / 主模型 / 备用模型 / 思考强度 / Skill / MCP / 知识库 / 工作目录 / 对外发布（本地时）/ 修订`，不含「用于会话」（operator 无数据源）；主按钮文案改「编辑配置」。

- [ ] **Step 4: 运行确认通过**

Run: `bun test tests/console-client/agents.test.ts`
Expected: PASS

- [ ] **Step 5: Commit + 重新生成 bundle**

```bash
bun run console:build
git add src/admin/console/client/features/agents/list.ts tests/console-client/agents.test.ts src/admin/console/generated.ts
git commit -m "feat(console): capability column and inline actions in the operator agent list"
```

---

### Task 6: 全量验证 + 真实浏览器视觉验收

**Files:**
- 产出截图：`receipts/` 不入库，放 `/tmp/vx-studio-*.png`

- [ ] **Step 1:** `bun run typecheck`
- [ ] **Step 2:** `bun test`
- [ ] **Step 3:** `bun run verify`（test + typecheck + compile + compiled smoke；若因环境门控失败，记录具体失败并说明）
- [ ] **Step 4:** 用只读 fixture 服务器服务 `generated.ts` 的 bundle（所有非 GET 返回 403），外部 Chrome 打开 operator 控制台，逐分区截图：1600×1000 与 1280×800，覆盖基本信息 / 模型与思考 / 平台与发布 / 指令 / 能力绑定三个子页签 / 工作目录 / 介绍与名片 / 访问与限额，以及未保存、校验错误、版本冲突状态。
- [ ] **Step 5:** 与批准稿逐屏对照；量 `document.scrollingElement.scrollHeight <= innerHeight`、仅 `.as-pb` 可滚动、保存入口在视口内；截图标注平台 / 视口 / fixture。
- [ ] **Step 6:** 发现偏差就修并回到 Step 1。

---

### Task 7: 参与者端对齐到同一布局

**前置：** Task 1-6 完成且用户已看过 operator 效果。

**Files:**
- Modify: `src/admin/console/client/features/agents/view.ts`、`studio.ts`（分区注册表补参与者可见性）、`list.ts`（参与者列表是否同改，先只改编辑器）
- Test: `tests/console-client/agents.test.ts` 参与者用例

- [ ] **Step 1: 参与者分区契约测试**

参与者分区为 `basic / model / instructions / capabilities / workspaces / record / attention / limits`（新建或无 record/attention 数据源时不出现对应分区），`platform` 仅在非本地 Agent 时以"执行位置"保留在 basic 分区（沿用现有参与者规则），`intro` 不出现；`试一试 / 导出给 operator / 管理会话 / 定时任务` 仍在顶栏；折叠全部移除，改为面板头摘要。

- [ ] **Step 2:** `createStudioLayout` 对 `operator: false` 放开装配，view.ts 删除参与者旧装配路径与 `va-nav` / 折叠代码（参与者不再使用），保留参与者专属控件与知识库 picker。
- [ ] **Step 3:** 更新参与者测试断言（字段可见性清单不变，只改容器与折叠断言）。
- [ ] **Step 4:** `bun run console:build && bun test tests/console-client && bun run typecheck && bun test`
- [ ] **Step 5:** 真实浏览器参与者端走查 + 截图（同上标注）。
- [ ] **Step 6: Commit**

```bash
git add src/admin/console/client tests/console-client src/admin/console/generated.ts
git commit -m "feat(console): align the participant agent editor with the studio layout"
```

---

## Self-Review 记录

- 规格覆盖：分区映射（Task 2/3）、单屏与滚动契约（Task 3/4/6）、脏标记与统一保存（Task 1/3）、校验定位（Task 3）、冲突（Task 3 复用现有 conflictBar，Task 6 视觉验收）、列表（Task 5）、bundle 约束（Task 4）、参与者对齐（Task 7）。
- 类型一致性：`AgentFieldChange{key,label,section,controlId}` 在 Task 1 定义、Task 2/3 使用；`createStudioLayout` 返回 `{ node, nav, panels, tabPanels, activate, activateTab, setDirty, setCounts, setRevision, setSummary, section }`，Task 3 只使用这些名字。
- 已知风险：Task 3 是对 717 行函数的装配重构，必须先让参与者测试原样通过，再做 Task 7 删除旧路径；`changedFieldLabels` 的 kind 拆分会影响冲突条文案，已在 Task 1 显式断言。

## 执行结果（2026-12-05）

| 提交 | 内容 |
|---|---|
| `c0fa1793` | 设计文档 |
| `be863c9b` | 本实施计划 |
| `f90a7b35` | `changedAgentFields`（key / label / section / controlId 单一数据源），Task 1 |
| `e186e7a6` | `studio.ts` + view.ts 分流 + studio 样式 + operator 列表，Task 2-5 |
| `faab4da8` | 参与者端共用 studio 布局，删除旧折叠/锚点装配路径，Task 7 |

偏差与修正：

- Task 2 的独立 DOM 单测改为"纯分区注册表测试（`agent-studio.test.ts`）+ 编辑器集成测试"：`featureHarness` 的工厂签名是 `(ctx, ...args)`，不适合直接驱动无上下文的 `createStudioLayout`。
- Task 4 发现 `.editor-form { max-width: 1000px }`（layout.css:159）把面板右侧压出死空白，studio 下显式解除；并补齐字段密度（29px 控件、muted 标签、无边框开关行）。
- Task 5 需要把 `dataTable` 的 5 列上限放宽到 6（`ui.test.ts` 的抛错用例同步改为 7 列）。
- 桩 DOM 差异：`app-harness` 的节点没有 `classList` / `closest`，studio 改用 `className` 与 `parentNode`；两个 harness 都补了 `section(id)` / `tab(id)` 助手，既有用例改为先导航到目标分区再点按钮。
- Task 6 的真实浏览器验收用两个临时脚本完成（`/tmp/vx-studio-gate.ts` operator 真实后端、`/tmp/vx-participant-gate.ts` + `/tmp/vx-visual-fixture.ts` 参与者只读 fixture），逐分区截图与几何断言全过；参与者端的"创建 Agent"在临时真实后端上因个人账号服务未启动而不可用，故参与者视觉走 fetch 桩，不声称覆盖真实个人后端写流程。

## 追加：a2a / qca 进入默认主线 + 本地部署（2026-12-05 晚）

- 本地更新时发现默认构建不含 `a2a`，会让本地已有的 A2A 数据（连接、会话、Agent）被标记为"本构建未启用"。用户明确"a2a 都默认开"、"qca 也默认开"，故 `src/config/features.ts` 的 `MAIN_LINE` 改为 `a2a / group-memory-basic / outcome-memory / personal-memory / qca`，README 特性表与 `tests/features.test.ts` 同步。
- 本地部署：`~/.local/lib/voxloom/releases/<new>` 下的新二进制被执行时 SIGKILL（EDR），改用已知可运行的 `~/.local/bin/voxloom` 承载两个 launchd 服务。期间 install.sh 的 console 重渲染会丢弃非托管环境键，已从改动前的 plist 备份恢复全部 8 个（含 A2A 凭据路径、QCA endpoint、provider skills 目录等），并逐一与改动前进程环境比对一致；另一个坑是 launchd 里**已加载的作业定义不会随磁盘 plist 更新**，必须 `bootout` 后再 `bootstrap`，否则一直跑旧二进制。
- 重启前查过 `personal_runtime_slots` 活跃 phase（reserved/starting/bound）为 0；`com.voxloom.local-executor` 未动，仍跑原 release。
- 验收：`http://127.0.0.1:47821` 真实本地实例截图（桌面 1600×1000、真实后端）显示新列表与新配置页，`scrollY=0`、无文档溢出、无 JS 异常；`/api/admin/v1/session` 的 features 为 `a2a, group-memory-basic, outcome-memory, personal-memory, qca`。
- 最终定向验证：`bun test tests/console-client tests/features.test.ts tests/features-gating.test.ts tests/deploy-script.test.ts` = 2898 通过 / 0 失败。

