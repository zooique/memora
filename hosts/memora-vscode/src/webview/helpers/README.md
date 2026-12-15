# src/webview/helpers/

Webview 渲染层纯函数 / 工具（时间格式化、工具名映射、上下文信封剥离、滚动等），
多数无副作用、可独立 vitest 测试。

阶段 B（对抗评估 P2-1）后，helpers 统一为**纯函数/纯工具导出**（非「内联脚本字符串」），
由 webview 运行时脚本（settingsView.js）直接 import，经 esbuild 打包。此后新增的
`hostedSession*` 等动作域模块带**注入依赖与副作用**（经 deps 建会话 / 投首轮），
不再都属于纯函数面——能否无副作用复用，看模块自己的头注，不要按目录推。

已实现：
- `fmtTime.ts` — 时间格式化（ISO → HH:MM）与月日缩写，导出 `fmtTime` / `fmtMonthDay`。
- `toolNameMap.ts` — 工具名展示映射（read_file → Read file，值 = 英文源键 / l10n 键，由消费侧过各自 `t()`），导出 `getToolDisplayName`。
- `capabilityLabels.ts` — 角色能力名映射（file:read → Read files，值为英文源键），导出 `capabilityLabel`。
  注意：文件本身不做 l10n。host 侧投递路径（`rolePackListView` / `chatPanel`）只取源键原样推送，
  不做本地化；本地化发生在 webview 侧（`@vscode/l10n` 的 `t()`）——但 `capabilityChips` 的
  `list` 分支尚未过 `t()`（裸取 `c.label`），当前只有 `all` / `residentOnly` 状态文案过 `t()`。
  归入 helpers 因其是「能力名 → 展示文案」的纯映射，与 toolNameMap 同类（无 DOM 副作用，esbuild 各端安全）。
- `strategyKeyMeta.ts` — 角色策略键展示元数据（`STRATEGY_KEY_META`，键名 → label/tip/值映射，
  值均为英文源键，渲染时过 `t()`）
  + 详情值本地化（`formatDetailValue`）。与 `capabilityLabels.ts` 同类（领域无关的展示映射表），
  从 `scripts/rolesView.ts` 抽出。键集由 `__tests__/rolesKeyface.test.ts` 与内核
  `describeStrategyKeys()` **双向锁定**，漏翻译或拼错键名都会红。
- `strategyForm.ts` — 角色策略键表单的收集语义（`collectStrategyFromForm` + `StrategyFormCell`）：
  空格子 / 空多选 / 未勾开关一律不写入（保持「未声明」语义），键面未覆盖的原文键原样并入。
  与 `strategyKeyMeta.ts` 分开是因为两者 `kind` 不同源（本文件是 5 值控件形态
  enum/number/text/multi/switch；元数据表没有 `kind`，`control?: 'switch'` 已由 `b3a12a11`
  删除、改由 `SWITCH_CONTROL_KEYS` 独立判定）。
- `docContext.ts` — 对话上下文信封的构造与剥离：导出 `buildDocContextBlock` +
  `buildInjectedContextEnvelope` + `stripInjectedContextPrefix`（技能块 / 文档块的
  写入与剥离**同文件对偶**，防两侧格式漂移）。
- `scrollToBottom.ts` — 智能吸底滚动（rAF 节流，仅吸底时滚动，上滚阅读不被拽走），
  chatView 共用；导出 `scrollToBottom` + `trackScroll`（滚动事件处理器，更新吸底状态）。
- `cardList.ts` — 列表分区渲染纯函数（`createGroupTitle` + `createEmptyState`），列表级同构
  DOM 构建（分组标题 + 空态引导）的单点：`createGroupTitle` 收敛 configView / rolesView，
  `createEmptyState` 另含 memoryView；卡片本体各面板自建，不入此件。
- `renderMarkdown.ts` — AI 回复 Markdown 渲染（半截子补全 + marked 解析），纯函数；
  消毒不在此 import（Node 端安全），经 `SanitizeFn` 回调注入。
- `sanitizer.ts` — DOMPurify 构造单一真源：`createSanitizer(win)` 仅在 webview 浏览器
  环境创建消毒器，导出 `SanitizeFn` 契约（`renderMarkdown` 的注入类型，仅 `import type` 引用）。

未来扩展：更丰富的时间/日期格式化等。