# 助手形态输入区（现状说明）

> **2026-11-30 订正**：按代码现状重写。原文描述的是「运行时切换形态」方案，引用的
> `src/extension/commands/assistantForm.ts` / `UI_FORM_CONTEXT_KEY` / `registerAssistantFormCommands`
> 与 `ui_form` 消息**均已不存在**（`HOSTED-UI-SEAT-DECOUPLE-1`，2026-11-16 退役）：形态从
> 「侧栏运行时翻面」降为「视图挂载常量」。本文只记录现状，不承载未落地计划。
>
> 路径一律相对仓库根：`hosts/memora-vscode/`。

## 1. 形态是挂载常量

| 事实 | 真源 |
| --- | --- |
| HTML 骨架按形态生成 | `src/webview/panels/chatPanelHtml.ts` 的 `buildHtml(scriptUri, cspSource, form = 'self', textScale)`，写 `<body data-form="…">` |
| 两个挂载点各传一个常量 | 侧栏 `chatPanel.ts` 传 `'self'`；编辑器区助手页 `hostedPanel.ts` 经 `chatHtmlFrame.buildChatHtml(..., 'assistant')` 传 `'assistant'` |
| 打开助手页 | 命令 `memora.openHosted`（`src/extension/commands/openHosted.ts`）→ `MemoraHostedPanel.open()` |
| 运行时切换 | **没有**。无 `ui_form` 消息、无 `memora.form.self/assistant` 命令、无 context key；换形态 = 换一个视图挂载 |

脚本侧 `chatView.createChatView` 启动时**只读一次** `document.body.dataset.form` 调 `applyForm(form)`；
不记形态、不猜、不写本地存储（`chatView.ts` 的 `applyForm` 注释同源）。

## 2. 输入区差异（助手形态）

共用自助输入框的全部能力（技能 / 模型 / 润色 / 图片 / 附件行），只做减法：

| 项 | 落点 | 现状 |
| --- | --- | --- |
| 占位文字 | `chatView.ts` `applyForm` | 自助占位原值只认 HTML；助手换 `Tell the assistant what you want done`（l10n） |
| 左侧助手图标 | `chatPanelHtml` 的 `#inputBox` + `#assistantModeIcon` | `#inputBox` 默认 `display:contents`（自助零影响），助手形态 `display:flex`；图标 `hidden` 由 `applyForm` 收放 |
| 顶部身份条 | `#assistantModeBar`（`#inputWrap` 之外、面板顶部） | 「助手模式」状态签 + 状态位 `#assistantState` + 「工作台」按钮；显隐**走 CSS**（`body[data-form='assistant']`），首帧不闪 |
| 运行控制排 | `chatStyles.ts` 助手段 | `#pauseBtn` 与 `.composer-row--status`（角色徽章 / 占用环 / 分隔线）整体 `display:none!important`；DOM 不删，仅隐藏 |
| 「＋」新建会话 | `chatView.ts` `applyForm` | 助手形态 `hidden`（会话由助手安排）；宿主 `new_session` 分支有同一判据的拒收 |

自助形态没有任何一条选择器被改写：所有助手规则一律 `body[data-form='assistant']` 前缀，
`#inputBox` 在自助下 `display:contents`，`applyForm` 只按常量补齐脚本侧表现。

### 2.1 作答期（ASK-DOCK-1，2026-12-20）

ask 期输入区不再是"原样 + 消息流里的提问卡"，而是"上方复答条 + 输入框就地改派"（`ADR-047`）：
`#askDock` 是 `#inputBar` 前的静态兄弟节点（不出消息流），底部输入框变作答代理，`body.is-asking`
收起加号/润色/图片/附件行。表现层收在 `webview/helpers/composerStateView.ts`（占位文字优先级 =
作答态 > 助手形态 > 自助原文），故本文 §2 表格里「占位文字」一行在作答期让位于作答提示。

## 3. 工作台入口与抽屉

- 顶部「工作台」按钮 `#assistantWorkbenchBtn`：`shouldOpenWorkbench` 判开合，上行
  `assistant_open_workbench`；`hostedPanel` 拦截该消息 → 用宿主 `buildSnapshot` 喂
  `createAssistantWorkbenchDrawer`（就地抽屉 `#assistantWorkbenchDrawer`），**不开 editor tab**。
- 抽屉「在 tab 打开」上行 `open_workbench_tab`（hostedPanel 不拦截 ⇒ 直达 `memora.openWorkbench`）。
- 抽屉动作集：去该会话（`switch_session`）/ **引用会话（读摘要）**（见下）/ 重置助手（`reset_assistant`）/ 在 tab 打开。
- 措辞与状态徽记复用 `workbenchView` 的 `describeStatus` / `seatStateText`，与独立面板逐字同源。

## 4. 会话引用（SESSION-REF-1，2026-11-30 落地）

**用途**：让助手把某条工作会话挂进**下一轮**上下文，按需读取其人话摘要，而不是把整段对话塞进来。

| 环节 | 落点 | 行为 |
| --- | --- | --- |
| 协议 | `src/shared/protocol.ts` | `SessionRef = { sessionId; title? }`；`input` 加可选 `sessionRefs`。**零新消息类型**（守卫计数不变） |
| 挂载 | `assistantWorkbenchDrawer.ts` | 每张会话卡出「引用会话（读摘要）」按钮，回调 `onReference(sid, title)`；不读会话内容 |
| chip | `src/webview/helpers/sessionRefChips.ts` | 标签 = 标题 · sid 尾段（标题首轮后不更新，尾段消歧）+ ✕；按 `sessionId` 去重 |
| 状态 | `chatView.ts` | `currentSessionRefs` 真源；挂载后整行重绘；发送时并入 `input.sessionRefs`；**发送后清空、无钉住** |
| 发送前校验 | `chatPanel.ts` `sendInput` | 以 `sessionStore.listSessions()` 核实 sid 仍存在；失效项剔除并给可见 warning，**不喂死指针** |
| 信封 | `src/webview/helpers/docContext.ts` | `[引用会话]` 成对块，每行指向 `read_memory_summary`（`{ sid }`）并明示「只返回摘要，不含原始对话」；已在 `stripInjectedContextPrefix` 的 paired 登记，回放剥离 |
| 文案诚实 | `l10n/bundle.l10n*.json` | 按钮 =「引用会话（读摘要）」；chip hover 明示只读摘要 |

已知限制（未闭合，见台账 `SESSION-REF-1`）：独立工作台 tab 无法投递引用（跨面板无通道）；
chip 标题是挂载时刻快照（会话改名后 chip 标签不刷新）；失效 sid 的提示文案为整批一条。

## 5. 测试

- `src/webview/__tests__/assistantFormView.test.ts`：形态常量、占位、图标、工作台按钮语义。
- `src/webview/__tests__/chatTextScaleFrame.test.ts` / `panelL10nInjection.test.ts`：骨架与 l10n。
- `src/webview/helpers/__tests__/assistantWorkbenchDrawer.test.ts`：抽屉动作（含引用会话）。
- `src/webview/helpers/__tests__/sessionRefChips.test.ts`：去重 / 标签 / chip 渲染与 ✕。
- `src/webview/helpers/__tests__/docContext.test.ts`：会话块拼接与剥离（含文件引用并存零回归）。
- `src/webview/__tests__/chatPanelInput.test.ts`：发送前 sid 校验（有效 / 失效 / 混合）。
- `src/webview/__tests__/attachmentRowView.test.ts`：成员顺序（会话 chip 不插进引用组）。

## 6. 验证

1. 宿主包：`npm run test`（全量 vitest）、`npm run lint`。
2. 仓库根：`node scripts/local-ci.mjs --preset=fast`、`npm run docs:links:repo`。
3. 真机：`memora.openHosted` 开助手页 → 顶部「工作台」展开抽屉 → 点某会话「引用会话（读摘要）」
   → 输入区出 chip → 发送后 chip 消失、回答按摘要作答（未读原始对话）。
