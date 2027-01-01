/**
 * chatView — 对话面板 webview 运行时脚本
 *
 * 以工厂函数 createChatView 接收依赖（acquireVsCodeApi / window）并初始化全部交互。
 * 消除全局污染（window.__xxx 全局回调 → 模块 import + 显式回调映射），
 * 同时具备可测性（依赖注入，可传入 mock window/jsdom）。
 *
 * 由 esbuild 以 browser/iife 打包为 dist/webview/scripts/chatView.js，经
 * webview.asWebviewUri 在 HTML 中 <script src> 引用（CSP script-src 'self'）。
 */
import type {
  ActiveFileProjection,
  ChatRef,
  ExtensionToWebviewMessage,
  InjectionSource,
  PendingQuestionDto,
  RoundView,
  SessionRef,
  UiForm,
  WebviewToExtensionMessage,
} from '../../shared/protocol.js';
// 引用身份键与去重判据：**必须**与宿主缓冲共用同一实现——同文件不同选区是两条引用，
// 若各自按 path 判等，chip 的锁 / 移除会误伤同 path 的另一条（见 shared/refKey.ts）。
import { dedupeRefs, normalizeRefRange, refKeyOf } from '../../shared/refKey.js';
// 中断轮复制源 = 过程叙述按序拼接：单点在 shared（宿主崩溃打捞派生消费同一份，禁各写一遍）
import { deriveNarrateText } from '../../shared/narrateText.js';
// ProcessEvent 纯类型导入（ProcessThinkingPhase 随 phaseLabel 迁 helpers/processEventText）：仅编译期用，esbuild 剥离，不引入运行时依赖
import type { ProcessEvent } from '@zooique/memora';
// 错误文案映射单一真理源（与 Node 侧 chatPanel 实时提示条共用，防文案双源漂移）
// 输入长度上限（INPUT-LIMIT-1）：值真源 = shared/constants.ts，两侧输入口同源消费
import {
  isInternalSeedSender,
  MAX_INPUT_CHARS,
  MAX_PENDING_INTERJECTIONS,
  MAX_QUEUED_INPUTS,
} from '../../shared/constants.js';
import { bindSingleTrackRow, syncRowEdges } from '../helpers/chipRow.js';
// 主动汇报的身份标注（PROACTIVE-REPORT-1；外置守 max-lines，判据仍由调用方单点算）
import { markProactiveReport, markLiveProactiveReport } from '../helpers/proactiveReportMark.js';
// 托管气泡的来源标签（盖章呈现单点；外置守 max-lines）
import { appendHostedOriginTag } from '../helpers/originTag.js';
import { createQuoteDraft } from '../helpers/quoteDraft.js';
// 会话引用（工作台抽屉「引用会话（读摘要）」）：去重单点在 helper，本文件只持真源与接线
import { appendSessionRef } from '../helpers/sessionRefChips.js';
// 附件行（活动文件 chip / 注入 chip / 引用回复胶囊 + 引用 chip 编排 + 注入回执）渲染域外置：
// 本文件只传状态快照与回流回调，附件状态真源仍在本闭包（边界见 attachmentRowView.ts 模块头）
import { createAttachmentRowView, type RefChip } from './attachmentRowView.js';
import { createClampUserBubble } from '../helpers/userBubble.js';
import { createImageCapture } from '../helpers/imageCapture.js';
import { renderAttachmentStrip, type UserAttachmentView } from '../helpers/attachmentStrip.js';
import { fmtMonthDay, fmtTime } from '../helpers/fmtTime.js';
import { copyText, installSelectionCopyGuard } from '../helpers/selectionClipboard.js';
import {
  forceScrollToBottom,
  followIfPinned,
  jumpToBottom,
  scrollToBottom,
  trackScroll,
} from '../helpers/scrollToBottom.js';
import { renderMarkdown } from '../helpers/renderMarkdown.js';
import * as l10n from '@vscode/l10n';
import { getToolDisplayName } from '../helpers/toolNameMap.js';
import { diffNewProviderNames } from '../helpers/modelPickerNews.js';
import {
  buildMetricsLines,
  buildRoundSummaryText,
  countReviews,
  isPlanItemBoundaryEvent,
  narrateDisplayText,
  phaseLabel,
  planTagText,
  processSectionTitle,
  qaKindTag,
  runningToolText,
  toDateKey,
  toolStartNames,
} from '../helpers/processEventText.js';
// 会话大纲导航条（HOST-NAV-1）：逻辑收口于 helpers/roundNav.ts（SSOT），本文件只接线
import { createRoundNav, focusRoundById, focusRoundByText } from '../helpers/roundNav.js';
// 重放时间线交织（正文段 × 交互行按时间升序）：纯函数外置，本文件只消费
import { buildReplayTimeline } from '../helpers/replayTimeline.js';
// 骨架（会话控件）语义派生纯函数层：矩阵与状态容器在 turnUiState.ts，
// 输入区呈现（取数 → 派生 → 施加）在 composerStateView.ts；
// 容器写入只走 skeletonFromTurnState（真源 = turn_update.state）
import {
  deriveSessionUiState,
  skeletonFromTurnState,
  type SkeletonState,
} from '../helpers/turnUiState.js';
import { initDropdowns } from '../components/dropdown.js';
import { initContextMenu } from '../components/contextMenu.js';
// 右键菜单项表（数据面外置：8 条 when/run 长在视图函数体里会与 prettier / max-lines 顶牛）
import { createContextMenuItems } from '../components/contextMenuItems.js';
// 轮级动作底栏（ACTIONS-SSOT-1）：底栏呈现 + 锚点读取收口于 roundFooterView，
// 动作文案/判据/执行收口于 components/roundActions；chatView 只接线与锁态刷新
import {
  buildRoundGroupFooter,
  refreshRoundActionButtons,
  settleRoundGroupFooter,
} from './roundFooterView.js';
import { createCodeBlockEnhancer } from './codeBlockView.js';
import { applyIcon, createIcon, getIconSvg, populateIcons } from './icons.js';
import { createSanitizer } from '../helpers/sanitizer.js';
// 计划常驻条（任务看板）：渲染与状态收口于 planBarView（HOST-SPLIT-1 chatView 首刀）
import { createPlanBarView } from './planBarView.js';
import { insertBeforeBody } from '../helpers/insertBeforeBody.js';
import { setCursorStatus, setTerminus, type CursorStatus } from '../helpers/statusAttrs.js';
// 正文不完整（轮证据 output_truncated / step_limit_reached）：判据/文案/投影各归其模块，视图只接线
import { projectIncompleteReplyMark } from '../helpers/incompleteReplyMark.js';
import {
  buildMemoryHitsEvidenceResolver,
  buildSearchEvidenceResolver,
  findRunningTool,
  groupThoughtBuckets,
  groupToolBatches,
  planItemStatesFromEvents,
  stopReasonLabel,
  thoughtLabel,
  type MemoryHitEntry,
} from '../helpers/processFlowModel.js';
import { createMemoryHitsBlock } from './memoryHitsBlock.js';
import { removeDispatchCards } from '../helpers/dispatchSessionCard.js';
import { initDispatchCardClicks } from '../helpers/dispatchCardClicks.js';
import { createDispatchCardProjection } from '../helpers/dispatchCardProjection.js';
import { projectDispatchReceiptInRound } from '../helpers/dispatchReceiptHint.js';
// 每轮文件改动清单（只读）：助手正文底部、过程折叠块之外；点击复用既有 open_ref
import { renderRoundChangedFiles } from '../helpers/roundChangedFilesView.js';
import { createAssistantWorkbenchDrawer } from '../helpers/assistantWorkbenchDrawer.js';
import { hideWorkbenchDrawer, shouldOpenWorkbench } from '../helpers/workbenchDrawerToggle.js';
import {
  appendInterruptedRow,
  createProcessFlowCells,
  insertPlanItemInOrder,
  updateToolRowState,
  visibleInputTs,
} from './processFlowCells.js';
import { createPickerView } from './pickerView.js';
import { createSkillPickerView } from './skillPickerView.js';
import { createQaRowView } from './qaRowView.js';
import { createEmptyStateView } from './emptyStateView.js';
import { createHostedStatusView } from './hostedStatusView.js';
import {
  createRoleBadgeView,
  roleBadgeAria,
  roleBadgeText,
  roleBadgeTitle,
  roleFallbackDiffText,
  teamMeetingTitle,
  traitScorePair,
} from './roleBadgeView.js';
// 性格特征名唯一定义处（角色管理面板与本文件徽章共用，禁各持副本）
import { traitLabel } from '../helpers/traitLabels.js';
import { createToolRowView } from './toolRowView.js';
// 历史菜单（会话记录/留存区）：渲染与分组状态收口于 historyMenuView（HOST-SPLIT-1 chatView 第 2 刀）
import { createHistoryMenuView } from './historyMenuView.js';
// 上下文占用（圆环/构成条/明细）：渲染与防误清零状态收口于 contextOccupancyView（HOST-SPLIT-1 chatView 第 3 刀）
import { createContextOccupancyView } from './contextOccupancyView.js';
// 活动抽屉（活动条/时间线/指标/未读位）：渲染与未读判定收口于 activityDrawerView（HOST-SPLIT-1 chatView 第 4 刀）
import { createActivityDrawerView } from './activityDrawerView.js';
import { createSendReceiptNotice } from '../helpers/sendReceiptNotice.js';
// StatusDock 裁决器（ADR-037 形态宪法）：状态/归位/抽屉入口态收口于 helpers/statusDock.ts
import { createStatusDock } from '../helpers/statusDock.js';
import { createStatusBarsView } from './statusBarsView.js';
// 回答等待指示器（相位 + 已等待秒数）：元素/计时/缺省相位收口于 pendingWaitView（C-2 域外置）
import { createPendingWaitView } from './pendingWaitView.js';
// 问答复用条：题面/选项/逐题答案与提交按钮收口于 askDockView（ASK-DOCK-1 域外置）
import { createAskDockView, type AskFocusState } from './askDockView.js';
// 输入区呈现层（按钮语义施加 / 作答态 / 占位文字）：HOST-SPLIT-1 外置，兼守 max-lines
import { createComposerStateView } from '../helpers/composerStateView.js';
// 确认审批卡：内容填充 / 末段倒计时 / 按钮裁决收口于 writeConfirmCardView（C-3 域外置）
import { createWriteConfirmCardView } from './writeConfirmCardView.js';

/** chatView 依赖（依赖注入：隔离 webview 环境，单测可注入 mock） */
export interface ChatViewDeps {
  /** 获取 webview 通信 API（仅 webview 上下文合法） */
  acquireVsCodeApi: () => { postMessage(msg: WebviewToExtensionMessage): void };
  /** webview window 对象（脚本在浏览器环境运行） */
  window: Window;
}

/**
 * 初始化对话面板 webview 交互
 *
 * @param deps 运行时依赖（acquireVsCodeApi + window）
 */
export function createChatView({ acquireVsCodeApi, window }: ChatViewDeps): { dispose(): void } {
  const document = window.document;
  const vscode = acquireVsCodeApi();

  // 在 webview（浏览器）环境构造消毒器：createSanitizer 是 DOMPurify 构造的唯一真源
  // （sanitizer.ts）。DOMPurify 依赖浏览器 window，在 Node 环境可达的模块顶层构造会抛
  // ReferenceError，故只能在 createChatView（webview 唯一初始化入口）内绑定一次。
  // 渲染函数 renderMarkdown 通过注入 sanitize 回调使用，职责分离：渲染逻辑纯函数化。
  const sanitize = createSanitizer(window);

  // 代码块增强工厂（CHATVIEW-SLIM-3 后续腾行批：域外置 scripts/codeBlockView.ts，
  // COPY-2 行数账同批腾行）。const 须在首个调用点（流式渲染链）之前实例化。
  const codeBlockEnhancer = createCodeBlockEnhancer({ document, copyText });

  // 统一图标填充：将 HTML 中 data-icon 属性的元素替换为 Trae 风格 SVG 图标
  populateIcons(document.body);

  const messages = document.getElementById('messages') as HTMLElement;
  // 盖章会话卡（DISPATCH-CARD-INLINE-1）：状态与投影外置到 helpers/dispatchCardProjection，
  // 按触发轮穿插进 #messages（非顶部固定卡区）。快照/锚点/投影 4 个接线点见下方调用。
  const dispatchCards = createDispatchCardProjection(
    () => document.body.dataset.form === 'assistant',
  );
  const emptyState = document.getElementById('emptyState') as HTMLElement;
  // 空状态标题/提示（空状态角色化）：随激活角色包动态生成，切换角色不产生定位错位
  const emptyTitle = document.getElementById('emptyTitle') as HTMLElement;
  const emptyHint = document.getElementById('emptyHint') as HTMLElement;
  // 空状态示例提问容器（showcase 角色特化引导）：由脚本按激活角色动态填充
  const emptySuggestions = document.getElementById('emptySuggestions') as HTMLElement;
  // 会话标题条——顶部展示当前会话标题，
  // 主动可见识别当前会话；左侧改名笔、右侧新建「＋」+ 历史下拉（会话导航全量收敛于此）
  const sessionTitleText = document.getElementById('sessionTitleText') as HTMLElement;
  const renameSessionBtn = document.getElementById('renameSessionBtn') as HTMLButtonElement;
  const newSessionBtn = document.getElementById('newSessionBtn') as HTMLButtonElement;
  // 历史记录下拉：复用 treedd 组件（trigger=历史按钮），
  // 菜单容器为渲染目标，开合/外部关闭/Escape 由 initDropdowns 管理（无遮罩、轻量）
  const historyBtn = document.getElementById('historyBtn') as HTMLButtonElement;
  const historyMenu = document.getElementById('historyMenu') as HTMLElement;
  // 历史浮层分组切换器（会话记录 / 留存区 / 助手建的）：与条目容器同级，不受条目重建影响
  const historyTabRecent = document.getElementById('historyTabRecent') as HTMLButtonElement;
  const historyTabArchived = document.getElementById('historyTabArchived') as HTMLButtonElement;
  const historyTabHosted = document.getElementById('historyTabHosted') as HTMLButtonElement;
  const historyArchivedCount = document.getElementById('historyArchivedCount') as HTMLElement;
  // FD-3-A 元数据搜索框（标题 / 主题 / 摘要）：独立于 #historyMenu，重建条目不影响本框
  const historySearch = document.getElementById('historySearch') as HTMLInputElement;
  const input = document.getElementById('input') as HTMLTextAreaElement;
  const send = document.getElementById('send') as HTMLButtonElement;
  // 助手形态输入区（ASSISTANT-FORM）：输入框左图标 + 工作台入口。
  // 自助形态图标恒 hidden（无显隐切换成本，也不参与任何布局） ⇒ 自助面零影响。
  // 标识条（assistantModeBar）显隐走 CSS（chatStyles 基线 + body[data-form] 作用域），
  // 不进 JS——首帧（脚本未跑）即正确形态不闪，hidden 属性机制已退役。
  const assistantModeIcon = document.getElementById('assistantModeIcon') as HTMLElement;
  const assistantWorkbenchBtn = document.getElementById(
    'assistantWorkbenchBtn',
  ) as HTMLButtonElement;
  // ASSISTANT-UI-DECLUTTER-1：重置入口已收进工作台抽屉，由抽屉 onReset 注入同一上行出口；
  // 身份条不再持有该按钮（低频危险操作不占常驻位）。
  /**
   * 自助形态的输入占位原文（**只在这里取一次**）
   *
   * 真源 = HTML 里那一份（l10n 在宿主侧已翻好）；切到助手形态前记下，切回时逐字还原。
   * 任何「在脚本里再写一份自助占位文案」的做法都会立刻产生第二语言真源并漂移。
   */
  const selfPlaceholder = input.placeholder;
  // 暂停按钮（Gap A：用户主动暂停入口，仅生成中可见，与「停止」并列的软暂停控制）
  const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement | null;
  // 「补到本轮」可用性（宿主算好下发）：输入框旁**不再有**独立补充键——
  // 输入口只有回车一个动作，改主意在排队记录上做（A8）。本布尔只供排队区渲染消费。
  let canSupplement = false;
  // 润色按钮（输入框旁，对当前输入内容进行润色）
  const polishBtn = document.getElementById('polishBtn') as HTMLButtonElement | null;
  // 只认本视图最新一次请求：同会话双视图 / 切走再切回时，旧回执不得改写当前输入框。
  const polishViewNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let polishRequestSeq = 0;
  let activePolishRequestId: string | undefined;
  // 上传图片按钮（常驻，D27）：绑定/置灰态归 imageCapture（Q3），这里只递元素
  const imageAttachBtn = document.getElementById('imageAttachBtn') as HTMLButtonElement | null;
  // Skill 选择器：菜单宿主已内联进加号面板（COMPOSER-PLUS-FLAT-1），根 = 加号 treedd。
  // trigger 传 null：加号触发器的 title / aria / 染色归 dropdown 与自身语义，技能域不覆写。
  const composerPlus = document.querySelector<HTMLElement>('.composer-plus');
  const skillPickerView = createSkillPickerView({
    document,
    root: composerPlus,
    menu: composerPlus ? composerPlus.querySelector<HTMLElement>('.skill-picker') : null,
    trigger: null,
    // 附件行（选择态行）：输入盒内、文字上方展示当前已选 Skill（名称 + × 可移除）
    chipRow: document.getElementById('skillChips') as HTMLElement | null,
    input, // 斜杠触发观测主输入框（`/` 在行首或空白后打开选择器）
    // 钉住清单变更 → 即时上报宿主落盘（锁是动作，动作即持久，不等发送）
    onPinnedChange: () => persistPins(),
  });
  // 引用行（右键「添加到对话」挂的文件/目录，与 #skillChips 同构复用样式；file/folder 二态）
  // pinned = 会话级钉住（锁）：缺省 false = 发完即清；锁定后写进会话元数据、跨重启接得上。
  // skill 同语义（缺省 false，同为发完即清；该态随域在 `skillPickerView` 内持有）。
  // 两类 chip 共用同一 pinned 语义，不另建钉住集数组（SSOT：钉住集与上下文集同源）。
  // missing = 宿主下发的失效投影（文件已删）：灰显「已失效」，不静默丢弃。
  const refChipRow = document.getElementById('refChips') as HTMLElement | null;
  // 引用回复快照草稿（COPY-2 形态优化）：文本快照 ≠ 文件指针，消费链独立（发送时展开引用块），
  // 状态单点在工厂；chip 渲染编排归 renderAttachmentRow（refChipRow 全清重绘单点）
  const quoteDraft = createQuoteDraft({ document, onRemove: () => renderAttachmentRow() });
  // 长输入气泡折叠（外置 helpers/userBubble.ts，COPY-2 行数账同批腾行）；吸底滚动绑定消息容器
  const clampUserBubble = createClampUserBubble({
    document,
    scrollToBottom: () => scrollToBottom(messages),
  }).clamp;
  let currentRefs: RefChip[] = [];
  /**
   * 当前挂载的会话引用（SESSION-REF-1，真源）——助手页工作台抽屉「引用会话（读摘要）」写入。
   *
   * 语义 = **下一轮的指针**：只带 sessionId（+ 标题显示快照），模型按需经
   * `read_memory_summary` 读摘要，不读原始对话；**无钉住**，发送后即清。
   * 去重按 sessionId（单点在 `appendSessionRef`），同一会话重复点击不产生第二枚 chip。
   */
  let currentSessionRefs: SessionRef[] = [];
  /**
   * 活动文件投影（宿主推送，**纯显示**）：当前打开文件会不会进本轮上下文
   *
   * ⚠️ 只渲染，不据此推断注入——判据与投影同源在宿主（`chatPanel.resolveActiveFile`），
   * webview 侧任何「看 chip 状态猜要不要读文件」的写法都是第二真理源。
   * 初值 `none`：宿主 ready 后必推一次（`handleWebviewReady` ⑦），故无需前端猜。
   */
  let activeFile: ActiveFileProjection = { kind: 'none' };
  /**
   * 本轮挂载的**注入型**上下文来源（HOST-CTX-4）
   *
   * 与 `currentRefs` 的关键差别（④ 采集时机）：引用挂载即定值，注入类是**瞬态数据**——
   * 这里只记「用户要哪几个通道」的标记，**宿主收到 send 后在发送时刻才取数**
   * （`getDiagnostics()`），保证模型看到的是最新一份。宿主不镜像这份状态（无第二真理源）。
   *
   * 生命周期（③）：**发送后无条件清**，且**没有 🔒 常驻锁**——常驻意味着「每轮都悄悄塞一份
   * 诊断进信封」，与硬约束④「不泛化」直接冲突；要再用就重新挂（一次点击）。
   */
  let currentInjections: Exclude<InjectionSource, 'active-file'>[] = [];
  /**
   * 圆环 hover 卡片底部「本轮注入」回执行（HOST-CTX-4 ② 的呈现落点；发送后一次性回执）
   *
   * 2026-10-21 由状态行徽记迁入（真机反馈）：状态行是稳定身份徽章（角色 / 能力）的行，
   * 一枚随挂载忽隐忽现的数字 pill 混在其中突兀；而它是**预算归因数**，与圆环同属预算域——
   * 圆环「常驻一瞥 + hover 精确」，回执归「精确」层，分项明细同屏可见（不再藏 title）。
   * ⚠️ 圆环本体在选中 Provider 前 hidden ⇒ 回执行同理不显示：无「当前模型窗口」可依托时，
   * 预算数没有可证参照（迁移前徽记在状态行恒可见，此差异有意接受）。
   */
  const injectionReceipt = document.getElementById('occInjection') as HTMLElement | null;
  /**
   * 活动文件 chip 徽记上的本轮注入量（`injection_summary` 里 active-file 分项的投影）
   *
   * ⚠️ 两段式（预备 → 认领）不是冗余：`injection_summary` 与 `active_file` 同批发且汇总
   * 在先，收到汇总时本轮投影还没到 ⇒ 只能先预备；紧随其后的投影推送来认领，数字才归位。
   * 认领后常驻到下一轮发送 / 复位（chip 期内可能因删引用重渲染多次，不能消费即焚）。
   * 中途推送（编辑器切换等，不带汇总）的投影 ⇒ 认领落空、清零：**不把上一轮的数字按到
   * 新文件 chip 上**——数字错配比不显示更坏（CTX-6② 归因的意义正在于「这轮贵在哪」可信）。
   */
  let pendingActiveFileTokens: number | undefined;
  let activeFileTokens: number | undefined;
  // 活动状态条（瞬态单条：error/info 通知，info 2500ms / error 8000ms 自动撤）
  const activityBar = document.getElementById('activityBar') as HTMLElement;
  // 状态抽屉（C1，2026-10-05）：静态骨架，入口 chip + 下拉体 panel（内含控件段 controls
  // 与时间段 #activityDetail）。#activityDetail 是纯静态容器（列表/指标各有元素引用），
  // 脚本无需持有它——不参与任何搬运与显隐，可见性纯粹随 #dockPanel.hidden。
  const dockChip = document.getElementById('dockChip') as HTMLButtonElement | null;
  const dockPanel = document.getElementById('dockPanel') as HTMLElement | null;
  const dockControls = document.getElementById('dockControls') as HTMLElement | null;
  // 状态入口主载体（ENTRY-ON-RING-1，2026-12-20）：上下文占用环 + 透明命中面 + 角标 + 提示行。
  // 只在此取引用、交 dock 裁决（显隐/文案/aria 全部归 statusDock.resolve 单点）。
  const occRing = document.getElementById('contextOccupancy') as HTMLElement | null;
  const occDockEntry = document.getElementById('occDockEntry') as HTMLButtonElement | null;
  const occDockBadge = document.getElementById('occDockBadge') as HTMLElement | null;
  const occEntryHint = document.getElementById('occEntryHint') as HTMLElement | null;
  const toastSlot = document.getElementById('activityToastSlot') as HTMLElement | null;
  const inputBar = document.getElementById('inputBar') as HTMLElement;
  const inputWrap = document.getElementById('inputWrap') as HTMLElement | null;
  // 问答复用条的固定槽（ASK-DOCK-1）：静态骨架里的 #askDock，恒贴输入区上方；
  // 显隐只由 askDock 单点裁决（旧 #clarifyBar 兜底条与此同族，已随本批次退役）
  const askDockEl = document.getElementById('askDock') as HTMLElement | null;
  // INPUT-LIMIT-1：主输入框使用长档；ask 作答期由 applyAskComposerState 换成短档
  // （ask 回答 = 短档，值真源 shared/constants.ts）。程序化赋值（润色回填等）不受
  // maxLength 约束，属可接受残留（输入源本身已截，输出同量级）。
  input.maxLength = MAX_INPUT_CHARS;
  // 确认审批卡（命令/脚本执行确认，写文件已退役为直接落盘）：元素查询、渲染、倒计时与
  // 按钮裁决收口于 writeConfirmCardView（C-3 域外置）；本文件只接线 Dock 与协议消息。
  // 当前角色显示名（AI 消息头部标签 + 空状态标题共用；由 chat_role_pack 填充）
  let currentRoleName = '';
  // 会话记录里请求但已不可用的角色包名（非空 ⇒ 徽章常驻显示回落差异，不靠反复弹窗）
  let currentUnavailableRolePack = '';
  // 当前模型名（AI 消息头部标签显示；由模型选择变化时更新）
  let currentModelName = '';
  // 当前角色性格特征（traits，可选；由 chat_role_pack 填充，供徽章/顶栏展示）
  let currentRoleTraits: Record<string, number> | undefined;
  // 底部模型下拉框（用 extraClass=model-picker 修饰）
  const modelPicker = document.querySelector<HTMLElement>('.model-picker');
  const modelPickerMenu = modelPicker
    ? modelPicker.querySelector<HTMLElement>('.treedd__menu')
    : null;
  const modelPickerTrigger = modelPicker
    ? modelPicker.querySelector<HTMLElement>('.treedd__trigger')
    : null;

  // 当前角色徽章（输入区状态行，展示角色名让用户感知当前定位）。
  // 可点跳转：点击 → open_settings_tab(roles) → host 打开设置面板「角色」选项卡（导航单点；切换执行仍走角色视图
  // 「设为当前」→ roles_set_active → agent.switchRolePack 单路径，本徽章不承载切换逻辑）。
  const roleBadge = document.getElementById('currentRoleBadge') as HTMLButtonElement | null;
  // 工具权限徽章（输入区角色徽章旁，展示工具模式与能力列表）
  const capabilityBadge = document.getElementById('currentCapabilityBadge') as HTMLElement | null;
  // 当前角色队伍快照（小组会议启动图标用；由 chat_role_pack.team 填充）
  let currentActiveTeam: { leader: string; members: readonly string[] } | null = null;
  // 小组会议启动图标单例（懒创建，同计划常驻条的惰性单例范式（planBarView 模块））：身份即本引用。
  // 不得改用字符串键（getElementById/querySelector）复查找回——创建键与查找键一旦不一致
  // 就会每次推送各新建一个，表现为重复图标（SSOT：单例身份只有这一个声明）。
  let teamMeetingIcon: HTMLElement | null = null;

  // 流式锚点（SSOT）：当前正在流式接收的 assistant 消息元素。
  // 追加目标用「不变锚点」而非 messages 最后一个元素——工具卡片/其他节点插入
  // 不会改变锚点，避免一次回复（含工具调用）被拆成多条消息。
  let activeAssistantEl: HTMLElement | null = null;
  // 暂停块锚点（resume 原位续接）：pause 时记录当前流式 assistant 块；
  // 无输入 continue 的首个 text chunk 若同闭环（roundId 相等）→ 复用该块原位续写，
  // 而非 beginStreaming 新建第 2 个 assistant 块（否则视觉上成为「一次输入、两个独立 LLM 回答」）。
  let pausedAssistantEl: HTMLElement | null = null;

  // 流式状态（Markdown 渲染 + 光标）：
  //   streamingActive — 是否正在接收本轮流式（首个 chunk 置 true，done/interrupted 复位）；
  //   streamingRaw — 本轮流式累积的原始文本（流结束后一次性渲染 Markdown + 供复制）。
  // 用独立状态而非复用 activeAssistantEl：区分「流式进行中」（需光标 + 结束时渲染）
  // 与「一次性 assistant 消息」（历史回放，直接渲染 Markdown）。
  let streamingActive = false;
  let streamingRaw = '';

  // 问答闭环可视化（纯展示层）：
  //   lastAssistantRoundId — 上一个 assistant 块的 roundId（同轮结构归位唯一依据：chunk 到达时判骨架留原容器 /
  //                          新轮建新容器）。宿主透传 chunk.roundId，运行时与重放统一走「roundId 相等」判定，无独立时序标志。
  //   resumePending        — 问答/补充续跑期待：交互输入（qa/supplement）或内联提问提交后置位，下一个 process_event
  //                          meta 消费为「同闭环续跑的 meta」而非新轮——保留 currentEvents 与 round-block 锚点
  //                          （折叠留在闭环首块），避免 resume 二次 runFlow 的 meta 被当新轮重置出第二个运行时折叠。
  let lastAssistantRoundId: string | undefined;
  let resumePending = false;
  /** 运行时/重放同环容器：同 roundId 的 AI 段收进 .round-group，
   *  操作上移容器级 footer（复制整链/分叉/删除）；user 主输入在容器外，与 AI 作答单元分离 */
  let roundGroupEl: HTMLElement | null = null;

  // 当前 Provider 列表（由 chat_providers 消息填充）；limitTokens = 宿主经内核
  // resolveContextWindow 解析的上下文窗口上限（用户 per-LLM 配置值，未配置回落内核默认）
  interface ChatProviderItem {
    name: string;
    displayName: string;
    contextWindow?: number;
    limitTokens: number;
    /** 该 Provider 是否声明视觉能力（宿主 DTO supportsVision 的投影，Q3 上传按钮置灰判据） */
    vision?: boolean;
  }
  let currentProviders: ChatProviderItem[] = [];
  let currentActive: string | undefined;
  // 模型菜单「新出现项」差集快照（MODEL-PICKER-NEW-1）：只记上一份 name 列表，
  // 差集 = diffNewProviderNames(prev, next)，首次快照不标。派生态，不进协议、不跨面板。
  let previousProviderNames: string[] = [];
  let justAddedProviderNames: ReadonlySet<string> = new Set();
  /** 激活 Provider 查找单点（find 模式第 4 处收口：模型名 / 置灰态 / IMG-8 预检共用） */
  function findActiveProvider(): ChatProviderItem | undefined {
    return currentProviders.find((p) => p.name === currentActive);
  }

  // 计划常驻条（任务看板，单轨呈现）：渲染、缓存与开合态收口于 planBarView
  // （HOST-SPLIT-1 chatView 首刀）。三条设计约束（≥3 常驻门槛与内核判定无关 / 缓存保持
  // 「最近一次非空 plan」/ 浮层懒构建）随域迁移至该模块头，此处不再重述。
  // ⚠️ `#planBar` 是 `#messages` 的**同级**节点，不得插进滚动容器内部（一滚即滚出视野）。
  // 数据源仍为 plan_update 协议消息（webview 只消费不写，零新增协议字段）。
  const planBar = createPlanBarView({ document });
  // 过程流单元格与记忆命中块（CHATVIEW-SLIM-2 第 5 刀）：零状态 DOM 构造，deps 注入
  const memoryHitsBlock = createMemoryHitsBlock({ document, vscode });
  // 工具行成功态文件链接（TOOL-FILE-LINK-1）：只上报既有 open_ref 意图，路径守卫归宿主 refPath
  const openToolFile = (path: string): void =>
    vscode.postMessage({ type: 'open_ref', ref: { path, kind: 'file' } });
  const cells = createProcessFlowCells({
    document,
    memoryHits: memoryHitsBlock,
    onOpenFile: openToolFile,
  });
  // 助手页内嵌工作台抽屉：点击出口复用既有 switch_session（与派活会话卡同款，零新 type）
  const workbenchDrawer = createAssistantWorkbenchDrawer({
    document,
    openSession: (sessionId) => vscode.postMessage({ type: 'switch_session', sessionId }),
    // UI-SEAT-AUDIT：抽屉「在独立 tab 打开」入口——上行 open_workbench_tab，宿主执行
    // memora.openWorkbench 开 editor tab（与身份条按钮同命令、选座判据同源）
    openInTab: () => vscode.postMessage({ type: 'open_workbench_tab' }),
    // ASSISTANT-UI-DECLUTTER-1：与原身份条按钮同一出口（协议 type 与宿主确认链零改动）
    onReset: () => vscode.postMessage({ type: 'reset_assistant' }),
    onClose: () => hideWorkbenchDrawer(document),
    // 引用会话（SESSION-REF-1）：只挂指针，不读内容；真源在本闭包，点一下整行重绘
    onReference: (sessionId, title) => {
      currentSessionRefs = appendSessionRef(currentSessionRefs, { sessionId, title });
      renderAttachmentRow();
    },
  });
  // 下拉选择器与问答回顾行（CHATVIEW-SLIM-3 首刀）：零状态 DOM 构造，deps 注入
  const pickerView = createPickerView({ document });
  const qaRowView = createQaRowView({ document });
  // 角色徽章行（CHATVIEW-SLIM-3 第三刀）：零状态 DOM 构造，deps 注入两个徽章节点
  const roleBadgeView = createRoleBadgeView({ document, roleBadge, capabilityBadge });
  // 空状态呈现域（空态外置）：开关 / 角色化文案 / 示例 chips / 未配置模型引导。
  // getForm 注入形态真源（applyForm 是唯一写点）——域内单点裁决自助/助手空态口径
  const emptyStateView = createEmptyStateView({
    document,
    emptyState,
    emptyTitle,
    emptyHint,
    emptySuggestions,
    messages,
    postMessage: (msg) => vscode.postMessage(msg as WebviewToExtensionMessage),
    getForm: () => (document.body.dataset.form === 'assistant' ? 'assistant' : 'self'),
  });

  // StatusDock 裁决器（self-contained 状态机，外置于 helpers/statusDock.ts）。
  // 🔴 创建须早于 statusBarsView / writeConfirmView：两者注册与上报都走它。
  // getDockState / onDrawerOpened 懒读后声明的 activityDrawerView——初始化期无人调用
  // resolve（窗口内只有 register，而 register 只写 Map、不裁决），故无 TDZ 风险。
  const dock = createStatusDock({
    document,
    anchor: inputBar,
    composer: inputWrap,
    chip: dockChip,
    panel: dockPanel,
    controls: dockControls,
    toastSlot,
    ring: occRing,
    ringTrigger: occDockEntry,
    ringBadge: occDockBadge,
    ringHint: occEntryHint,
    getDockState: () => activityDrawerView.getDockState(),
    onDrawerOpened: () => activityDrawerView.markDrawerOpened(),
  });
  dock.register('activity', activityBar);

  /**
   * 排队项撤回 → 回填输入框（**唯一实现**，两处消费：排队条上的 × 撤回、停止撤回 A9）
   *
   * 追加而非覆盖：用户可能在排队后又敲了新字，覆盖即吞文本（与「不静默丢输入」同纪律）。
   * 程序化写入不触发 input 事件 ⇒ 高度 / 发送可用性 / 按钮语义 / 宿主已知四件事都要手动同步。
   */
  function restoreQueuedText(text: string): void {
    input.value = input.value ? `${input.value}\n${text}` : text;
    input.style.height = 'auto';
    autoResize();
    syncComposer();
    reportComposerState();
    input.focus();
  }

  // StatusDock 挂载条域容器（待发送 / 文件改动 / 后台任务三条件，第 6 刀外置，见 statusBarsView.ts）
  const statusBars = createStatusBarsView({
    document,
    inputBar,
    setDockActive: (id, active) => dock.setActive(id, active),
    registerDockEntry: (id, el) => dock.register(id, el),
    // 撤回排队项：乐观回填输入框（投影自带 text，不等宿主回执）
    restoreQueuedText,
    appendInteractiveInput: (text, ts, kind, roundId, question, options) => {
      // 助手形态补充已由入队回执即时上屏；队列消费只撤待发送条，不画第二颗气泡
      if (document.body.dataset.form === 'assistant' && kind === 'supplement') return;
      appendInteractiveInput(text, ts, kind, roundId, question, options);
    },
    postMessage: (msg) => vscode.postMessage(msg as WebviewToExtensionMessage),
  });

  // 当前角色包列表（由 chat_role_packs 消息填充；description 供空状态提示副文案）。
  // 角色切换在独立「角色」视图，本面板仅消费角色名用于展示，不承载切换。
  let currentRolePacks: { name: string; displayName: string; description?: string }[] = [];

  // ─── 过程事件（ProcessEvent）渲染（单形态）──────────────
  // 渲染真理源 = 当前轮 events[]（currentEvents）：运行时 process_event 增量与重放
  // turn_update（replay:true）RoundView.processEvents 整批都汇入同一数组，由 renderRoundBlock
  // 统一渲染（SSOT：无第二套卡片 DOM）。
  // round-block 挂在本轮首个 assistant 块上（插话产生的后续同 roundId 块不挂）。

  /** 本轮过程事件缓冲（渲染唯一真相源，运行时与重放同源） */
  let currentEvents: ProcessEvent[] = [];
  /**
   * 实时任务项状态累加（webview 侧运行态真源）：plan_item_boundary 置 active /
   * plan_update 与 plan_snapshot 全量重建。renderProcessFlow 增量刷新尾部统一投影——
   * 调和两个时序问题：① 组由内容事件（narrate/tool）触发创建，boundary 先到时组尚未建，
   * 「到达瞬间置图标」会丢；② plan_update 宣告 done 后，后续内容事件若「从事件序推导」
   * 会把绿勾抹回 active。finalize 后由 renderRoundBlock 的 planItemStatesFromEvents
   * 接管（事件序推导，语义与实时累加同源）。新轮 meta 重建时清空（与 currentEvents 同点）。
   */
  let livePlanStates = new Map<string, string>();
  /** 本轮身份（meta 事件写入）：该轮 AI 消息挂的角色/模型标签（与会话级 chat_role_pack 分离） */
  let currentRoundMeta: { role: string; llm: string } | undefined;
  /** 当前轮 round-block 容器（挂在本轮首个 assistant 块；null = 正文块尚未创建） */
  let roundBlockEl: HTMLDetailsElement | null = null;
  /** round-block 已挂载的 assistant 块（重放去重判定：roundId 首次出现才挂） */
  let roundBlockHostEl: HTMLElement | null = null;

  /**
   * 本轮记忆命中·**按调用分组**（MEM-EVENT-2 落位收口）：toolCallId → (记忆 id → 命中项)。
   *
   * 归属判据单一真源 = 内核 memoryRecalled.toolCallId（源自 tool_call 唯一 ID），宿主不猜、
   * 不按 query 文本或行序配对。一块 = 一次 search_memories 调用，块内按 id 去重（同一次
   * 调用里重复命中同一记忆只列一次）；跨调用不去重（各调用各自的事实，不互相吞并）。
   * 消费面两处共用同一模型：① 实时 `toolRowView.attachMemoryHits` 增量挂载；
   * ② finalize/中断重建时 `renderToolRow` 经 resolver 回填（DOM 全量重建后明细不丢）。
   * 实时专属：重放轨（processEvents）无此事件 ⇒ 重放历史轮不渲染（诚实降级，本次迁移不变）。
   * 新轮 meta / 复位清空（与 currentEvents 同点）；已成轮的明细随该轮 DOM 固定。
   */
  const currentMemoryHitsByCall = new Map<string, Map<string, MemoryHitEntry>>();
  /**
   * 本轮记忆命中·**无配对对象的兜底聚合**（id → 命中项）：一轮合并为一行「本轮参考了 N 条记忆」。
   *
   * 仅在「无 toolCallId（老内核 / 直调）」或「配对目标工具行尚未在 DOM」时承接数据——
   * 宁可退回旧落位也不丢信息（不带伤）。有配对键且行就绪的数据**不进这里**，避免同一批
   * 命中同时出现在工具块和轮次行两处（双写 = 用户看到重复）。
   */
  const currentMemoryHits = new Map<string, MemoryHitEntry>(); // Map 原地清空（clear），引用不换
  /** 兜底命中行 DOM 引用（聚合更新复用同一元素，防重复插入） */
  let memoryHitsEl: HTMLDetailsElement | null = null;
  /** 运行时过程平铺容器：运行时**无 round-block 大折叠壳**——
   *  过程（narrate 冒号行 / 工具折叠行 / 思考状态）按任务项时序平铺此容器（挂 label 与
   *  body 之间，透明无边框）；done/interrupted 时 finalize 全量重建 round-block 并移除本容器。
   *  任务表例外：有 plan_item_boundary 时，平铺内容归入对应「任务项 N · 标题」折叠块（任务收纳）。 */
  let flowEl: HTMLElement | null = null;
  /** 流式骨架块（TTFT 前即时反馈，吸收 Claude Code #81659 / 骨架屏最佳实践）
   *
   * meta 到达即创建「AI 回复骨架」：标签（角色·模型）+ round-block 运行状态，
   * 首 token 到达前用户即可见「谁在回答 + 正在做什么」；首个 text chunk 复用此块，
   * 不新建第二条消息（正文流入同一块）。
   */
  let flowShellEl: HTMLElement | null = null;
  // 一键到底按钮：用户上滚阅读时浮现，点击回到底部
  const scrollToBottomBtn = document.getElementById('scrollToBottomBtn') as HTMLButtonElement;
  // 会话大纲导航条（HOST-NAV-1）：右缘按轮锚点（外壳 #roundNav 静态骨架，条列动态构建）。
  // sync/refresh 的挂点在下方 MutationObserver rAF 拍子与 scroll 监听——与吸底同一通道同一节拍
  const roundNavController = createRoundNav(
    messages,
    document.getElementById('roundNav') as HTMLElement,
  );
  // 工具行动作面（定位 / 注销预告行 / 记忆命中挂载）：只读消费 currentMemoryHitsByCall
  const toolRow = createToolRowView({
    messages,
    memoryHits: memoryHitsBlock,
    memoryHitsByCall: currentMemoryHitsByCall,
  });
  // 消息区滚动监听：更新吸底状态 + 一键到底按钮显隐 + 大纲条当前轮高亮
  messages.addEventListener('scroll', () => {
    const atBottom = trackScroll(messages);
    scrollToBottomBtn.hidden = atBottom;
    roundNavController.refresh();
  });
  // 内容高度变更自动吸底：MutationObserver 统一订阅消息区任意高度变更（展开/收起折叠块、
  // 工具流式增删、长气泡展开、中断轮重建……），rAF 去抖后 delegate 到 followIfPinned——
  // 闭合「高度变化不派发 scroll 事件 → 吸底标记与实际位置脱节」整类缺口，逻辑仍收口于
  // helpers/scrollToBottom.ts（SSOT），此处只做接线（不复制吸底逻辑、不碰 DOM 模板）。
  // 大纲条全量重建挂同一拍子（HOST-NAV-1）：结构变更（轮次增删）后重建条列——
  // 与渲染同源（不在各渲染路径埋点），签名比对防流式期每帧重建（roundNav.ts 内部裁决）。
  let followRaf = 0;
  function scheduleFollow(): void {
    if (followRaf) return;
    const win = messages.ownerDocument.defaultView;
    if (!win) return;
    followRaf = win.requestAnimationFrame(() => {
      followRaf = 0;
      scrollToBottomBtn.hidden = followIfPinned(messages);
      roundNavController.sync();
    });
  }
  const followObserver = new MutationObserver(scheduleFollow);
  followObserver.observe(messages, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'class', 'style', 'hidden'],
  });
  // 一键到底点击：滚到底 + 按实际结果重算吸底标记并据此显隐按钮。
  // 滚动实现收口于 helpers/scrollToBottom.ts 的 jumpToBottom（SSOT）——此处不裸写
  // scrollTop、不复制吸底逻辑。语义要点（勿改回裸写）：不预设 sticky，按滚动后的实际
  // 几何重算；显式调用点保证不依赖「scrollTop 变化会派发 scroll 事件」这一不确定行为。
  scrollToBottomBtn.addEventListener('click', () => {
    scrollToBottomBtn.hidden = jumpToBottom(messages);
  });
  // 日期分隔线：跨天合并视图在日期交界插入分组
  let lastShownDate: string | undefined;

  /**
   * 创建流式骨架块（meta 到达即调用，TTFT 前即时反馈）
   *
   * 骨架 = 空正文的 assistant 块（label 已用本轮身份 currentRoundMeta）+ round-block（运行状态）。
   * 首个 text chunk 到达时由正文流复用此块，不新建第二条消息（见 chunk 分支）。
   */
  function prepareFlowShell(opts?: { mountAfter?: HTMLElement }): void {
    // 清理异常路径可能残留的旧骨架（正常路径下 meta 每次新轮都会先清除引用）
    flowShellEl?.remove();
    const div = document.createElement('div');
    div.className = 'msg assistant';
    // 身份标签直连角色名——运行时补充/问答有独立交互条目行分隔，不存在同轮多段，
    // 骨架空转至 done 时即为普通轮（无续接视觉残留，运行时形态与重放一致）。
    // 流式未完成：容器底栏以 is-pending 隐藏（建栏时传 pending=true），定稿后由
    // settleRoundFooter 显形。骨架此刻无 roundId（meta 不带），roundId 由首个 chunk
    // 到达时回填（dataset + 归位判定）
    buildAssistantShell(div, new Date().toISOString());
    activeAssistantEl = div;
    streamBodyRendered = false;
    // 挂载点：交互续跑插到交互行之后（保持 [块A]→[问/答]→[块B] 顺序）；新轮骨架落消息流尾
    if (opts?.mountAfter?.parentNode) opts.mountAfter.after(div);
    else messages.appendChild(div);
    flowShellEl = div;
    // 挂载运行时过程平铺容器（meta 已在 currentEvents 首条）：过程按任务项时序平铺（无大折叠壳）
    renderProcessFlow(currentEvents);
    // 骨架期暂存条目迁移：骨架建立（flowEl 就绪）后，把 meta 前补充/回答
    // 的 fallback 条目从消息流尾归位进过程容器（按 ts 重排序），消除「补充选项卡贴输入框下方」错位
    flushSkeletonPendingItems();
    scrollToBottom(messages);
    emptyStateView.update();
  }

  /**
   * 确保当前轮**过程平铺容器**存在（运行时）
   *
   * 常规挂载规则与 ensureRoundBlock 同源（label 之后、正文 body 之前——「过程在上 · 报告在下」），
   * 挂在当前 assistant 块（activeAssistantEl）上。`orphan` 模式：当前仅服务 `tool_pending` 兜底
   * （renderPendingToolRow——运行时平铺容器恰缺时把「准备中」行挂消息流尾，防丢预告；
   * 重放中断轮不走孤儿平铺，走孤儿折叠宿主 renderInterruptedRound）。
   *
   * @param opts.orphan 是否以孤儿模式挂载（无 assistant host 时挂消息流尾）
   * @param opts.roundId 所属轮 ID（孤儿模式记录 data-round-id，防跨轮串扰；常规模式非必需）
   * @returns 平铺容器（无 host 且非孤儿、或无过程事件时返回 null）
   */
  function ensureProcessFlow(opts?: { orphan?: boolean; roundId?: string }): HTMLElement | null {
    if (flowEl && flowEl.isConnected) return flowEl;
    const host = activeAssistantEl;
    const orphan = !!opts?.orphan;
    if ((!host && !orphan) || currentEvents.length === 0) return null;
    // 既有容器（含随骨架壳拆离而游离的）重挂复用：行身份与用户展开态随容器存活；
    // 整树重建会把已展开的折叠块归零收起。复用恒属同一 turn——新轮/清空路径已显式
    // `flowEl = null`（resetForNewClosedLoop / resetChatView / finalizeRound）。
    const flow = flowEl ?? document.createElement('div');
    flow.className = 'process-flow';
    if (!host) {
      // 孤儿模式：本轮无 assistant 块 → 平铺容器挂消息流尾 + 记录所属轮（防跨轮串扰）
      if (opts?.roundId) flow.dataset.roundId = opts.roundId;
      messages.appendChild(flow);
      flowEl = flow;
      return flow;
    }
    const label = host.querySelector(':scope > .msg-ai-label');
    const msgBody = host.querySelector(':scope > .msg-body');
    if (msgBody) {
      host.insertBefore(flow, msgBody);
    } else if (label) {
      label.after(flow);
    } else {
      host.prepend(flow);
    }
    flowEl = flow;
    return flow;
  }

  /**
   * 确保当前轮 round-block（任务过程折叠区）容器存在并挂在本轮首个 assistant 块上
   *
   * 挂载规则（插话场景）：同一 roundId 可能对应多个 assistant 块（生成中插话），
   * round-block 只挂首个——roundBlockHostEl 记录已挂载宿主，host 变更（新轮次）才重建。
   * 挂载位置：身份标签之后、报告正文（.msg-body）之前——任务过程在上、报告在下。
   *
   * @returns 存在则返回 round-block 容器；正文块未创建（meta 已到）时返回 null
   */
  function ensureRoundBlock(): HTMLDetailsElement | null {
    if (roundBlockEl && roundBlockEl.isConnected) return roundBlockEl;
    const host = activeAssistantEl;
    // 无过程事件（纯问答轮 / 无 processEvents 的老数据）不产生空块；无助手块也暂不挂载
    if (!host || roundBlockHostEl === host || currentEvents.length === 0) return null;
    // 先摘旧容器（上一轮残留）；挂载点 = 报告正文前（「过程在上 · 报告在下」，语义见 insertBeforeBody）
    roundBlockEl?.remove();
    const rb = document.createElement('details');
    rb.className = 'round-block';
    rb.open = false;
    const summary = document.createElement('summary');
    summary.className = 'round-block__summary';
    rb.appendChild(summary);
    const body = document.createElement('div');
    body.className = 'round-block__details';
    rb.appendChild(body);
    insertBeforeBody(host, rb);
    roundBlockEl = rb;
    roundBlockHostEl = host;
    return rb;
  }

  /**
   * 工具意图预告行：LLM 流式生成 tool_call 参数期间提前渲染的「准备中」行。
   *
   * 与 renderToolRow 同构（summary = 工具名 + 状态），但参数未成形——无叙述生成、无 seq：
   * append 到 process-flow 流尾（流式期间"新的在最下"语义正确，finalize/重放全量重建时
   * 天然消失，不落盘不占 seq）。tool_start 到达后经 renderProcessFlow 升级路径转执行态。
   *
   * @param pending 工具意图预告消息（toolCallId 可能为空串——provider 未发 id 的降级）
   */
  function renderPendingToolRow(
    pending: Extract<ExtensionToWebviewMessage, { type: 'tool_pending' }>,
  ): void {
    const flow = ensureProcessFlow({ orphan: true, roundId: pending.roundId ?? undefined });
    if (!flow) return;
    // 幂等：同工具已渲染（含升级后的正式行）不重复创建；无 id（降级）时按 name 去重
    const selector = pending.toolCallId
      ? `.round-block__tool[data-tool-call-id="${pending.toolCallId}"]`
      : `.round-block__tool[data-tool-pending-name="${pending.name}"]`;
    if (flow.querySelector(selector)) return;
    const row = document.createElement('details');
    row.className = 'round-block__tool is-tool-pending';
    if (pending.toolCallId) row.dataset.toolCallId = pending.toolCallId;
    else row.dataset.toolPendingName = pending.name;
    row.open = true; // 准备中默认展开——让「正在准备工具」直接可见
    const summary = document.createElement('summary');
    summary.className = 'round-block__tool-name';
    // 工具类型标：与 renderToolRow 同构（升级转执行态不重建 DOM，icon 随行保留）
    const iconSpan = document.createElement('span');
    iconSpan.className = 'round-block__type-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = getIconSvg('tool', 12, 12); // 静态 SVG，无外部输入
    const labelSpan = document.createElement('span');
    labelSpan.className = 'round-block__tool-label';
    // 参数未成形，无法生成行动叙述 → 直显工具展示名（与 toolActionLabel 兜底同源：toolNameMap 持英文源键）
    labelSpan.textContent = l10n.t(getToolDisplayName(pending.name));
    const statusSpan = document.createElement('span');
    statusSpan.className = 'round-block__tool-status';
    statusSpan.textContent = ` (${l10n.t('Preparing')})`;
    summary.append(iconSpan, labelSpan, statusSpan);
    row.appendChild(summary);
    flow.appendChild(row);
  }

  /**
   * 渲染当前轮 round-block（任务过程折叠区）——过程事件唯一投影，运行时与重放共用。
   *
   * SSOT 单一容器：思考相位 + 工具调用 + 召回/已沉淀/自审查/执行指标全部收敛于此，
   * 报告正文（.msg-body）保持干净连续不被工具切碎。
   * - 进行中（finalize=false）：折叠区自动展开，实时相位行 + 工具行增量追加（任务过程实时可见）
   * - 收场（finalize=true，done/interrupted/异常同族）：折叠区自动收起，只留摘要（工具×N · 耗时），
   *   全量小节供展开查阅（§九二订：中断轮与完成轮同构收起，可见=有记录可查）
   *
   * 形态甲：finalize 全量重建从**合并流**渲染——processEvents 行 + 运行时输入
   * 条目（interactiveInputs）按统一时间键（ts）归位到对应任务项分组；运行时输入不搬家、
   * 不追加末尾，位置唯一确定（修复「QA 位置飘忽」根因）。
   *
   * @param events    当前轮全部过程事件
   * @param finalize  是否为本轮收尾
   * @param interactiveInputs 运行时输入缓存（finalize 传；重放路径 QA 经 appendInteractiveInput
   *                          增量插入 round-block，不重复渲染）
   * @param evidence  本轮裁决证据（重放路径传 RoundView.evidence；运行时收场经 done 消息透传；
   *                  web_search 归因与 memory_hits 明细两条证据面都从它取。证据轮末才落盘）
   * @param liveMemoryHits 实时命中模型（仅 `finalizeRound` 传 currentMemoryHitsByCall）：
   *                  比证据**更新**（含本轮删除反馈），故优先于证据；重放/中断重建不传，
   *                  由 evidence 的 memory_hits 变体独立供数（MEM-EVENT-3）。
   */
  function renderRoundBlock(
    events: ProcessEvent[],
    finalize: boolean,
    interactiveInputs?: RuntimeInteractiveInput[],
    evidence?: RoundView['evidence'],
    liveMemoryHits?: Map<string, Map<string, MemoryHitEntry>>,
  ): void {
    // 每次重建都现建解析器（闭包持消费游标）：同一轮多次重放各自从头消费，结果确定不累积
    const resolveSearchEvidence = buildSearchEvidenceResolver(evidence);
    // 命中明细两条源：实时模型（收场时最新）> 证据副本（重放唯一源）。同源同键（toolCallId），
    // 一份渲染——不按来源分叉出两种形态（`??` 是唯一裁决点，勿在别处再判一次）。
    const byEvidence = buildMemoryHitsEvidenceResolver(evidence);
    const resolveMemoryHits = (toolCallId: string): Map<string, MemoryHitEntry> | undefined =>
      liveMemoryHits?.get(toolCallId) ?? byEvidence.get(toolCallId);
    const rb = ensureRoundBlock();
    if (!rb) return; // 正文块未创建（meta 先到）：挂载推迟到正文块出现时再补一次（beginStreaming）
    const summary = rb.querySelector('.round-block__summary') as HTMLElement;
    if (summary) {
      // 重置前先清掉旧 stats span 的 baseStats 缓存（textContent 清空会移除子节点，
      // 残留 dataset 会让 refresh 拼接旧基准——每次重建重设一半，幂等）
      const oldStats = summary.querySelector<HTMLElement>('.round-block__stats');
      if (oldStats) delete oldStats.dataset.baseStats;
      summary.textContent = '';
      const dot = document.createElement('span');
      dot.className = 'round-block__dot';
      dot.setAttribute('aria-hidden', 'true');
      summary.appendChild(dot);
      const reviews = countReviews(events);
      const metrics = events.find(
        (e): e is Extract<ProcessEvent, { type: 'metrics' }> => e.type === 'metrics',
      );
      const label = document.createElement('span');
      label.className = 'round-block__stats';
      // 摘要文案（工具叙述 → 审查次数 → 耗时，空则「任务过程」）唯一形成点 = processEventText
      label.textContent = buildRoundSummaryText({
        toolNames: toolStartNames(events),
        reviews,
        durationMs: metrics?.payload.durationMs,
      });
      summary.appendChild(label);
      rb.classList.toggle('is-running', !finalize);
    }
    // round-block 任务项标签——如果有 active 任务项，在 summary 上方显示"📍 执行任务项 N: xxx"
    // 从计划栏只读快照读（plan_update 消息写入缓存，零新增协议）；每次重建保证始终正确
    const existingTag = rb.querySelector(':scope .round-block__plan-tag') as HTMLElement | null;
    const planItems = planBar.getItems();
    if (planItems.length > 0) {
      const activePlanItem = planItems.find((s) => s.status === 'active');
      if (activePlanItem) {
        const brief =
          activePlanItem.description.length > 36
            ? `${activePlanItem.description.slice(0, 36)}…`
            : activePlanItem.description;
        const tagText = planTagText(activePlanItem.order + 1, brief);
        if (existingTag) {
          // 只改文本节点：图标节点保持稳定，且 brief 源自 LLM → 必须走 textContent（防注入）
          const textEl = existingTag.querySelector('.round-block__plan-tag__text');
          if (textEl) textEl.textContent = tagText;
        } else {
          const tag = document.createElement('div');
          tag.className = 'round-block__plan-tag';
          const tagIcon = document.createElement('span');
          tagIcon.className = 'round-block__plan-tag__icon';
          tagIcon.setAttribute('aria-hidden', 'true');
          tagIcon.innerHTML = getIconSvg('target', 11, 11); // 静态 SVG，无外部输入
          tag.appendChild(tagIcon);
          const tagLabel = document.createElement('span');
          tagLabel.className = 'round-block__plan-tag__text';
          tagLabel.textContent = tagText;
          tag.appendChild(tagLabel);
          rb.prepend(tag);
        }
      } else if (existingTag) {
        // 无 active 任务项（全部 done 或 pending）→ 移除标签
        existingTag.remove();
      }
    } else if (existingTag) {
      // 计划缓存为空 → 移除旧标签
      existingTag.remove();
    }
    // 展开态判据（本处为唯一裁决点；§九二订：收场轮统一收起——「可见」= 有记录可查，
    // 记录随折叠块展开回查；终态身份由底栏终态标签承载，折叠条不重复信号）：
    //   进行中（finalize=false） → 展开（任务过程实时可见）
    //   收场（done/interrupted/异常，finalize=true） → 收起（只留摘要，报告干净）
    rb.open = !finalize;
    const details = rb.querySelector('.round-block__details') as HTMLElement;
    if (!details) return;
    // renderRoundBlock 仅 finalize（done/interrupted/重放）调用，
    // 运行时交由 renderProcessFlow（process-flow 平铺）承载。
    // ── 完成（finalize=true）：全量渲染所有小节（展开供查阅） ──
    // 实时相位行是进行中专属（details 直接子元素，非小节），收尾先移除
    details.querySelector('.round-block__phase')?.remove();
    // 全量重建前清理增量产物：section（轨迹/召回等）、narrate、tool、thought、任务项容器等增量元素，避免重复渲染。
    // 形态甲：运行时输入条目**快照保留**（重放 seg 消息触发的重建跨轮保留已插入 QA，
    // 重建后按 ts 重插归位——否则任务项分组清理会连根拔起 QA 致重放丢失）。
    const existingInputs = Array.from(details.querySelectorAll<HTMLElement>('.round-block__input'));
    details
      .querySelectorAll(
        '.round-block__section, .round-block__narrate, .round-block__tool, .round-block__tool-batch, .round-block__thought, .round-block__plan-item',
      )
      .forEach((el) => el.remove());
    // § 过程叙述 + 工具调用（扁平化：narrate 与 tool 按 seq 平铺；有 plan_item_boundary 时归入任务项折叠块）
    const narrates = events
      .filter((e): e is Extract<ProcessEvent, { type: 'narrate' }> => e.type === 'narrate')
      .sort((a, b) => a.seq - b.seq);
    for (const n of narrates) {
      const { host } = cells.planItemContainerFor(details, events, n.ts, n.seq);
      insertPlanItemInOrder(host, cells.createNarrateRow(n), n.ts);
    }
    // § 工具批（toolBatch）：相邻连续工具合并为批块——分组判据单一真源 groupToolBatches
    // （三渲染上下文共用：此处 finalize 重建 / renderProcessFlow 流式 / pending 行升级，禁内联三份）。
    // 单工具批 = 行即批（data-tool-batch 挂行、不包裹）——视觉等价现状、零回归；
    // 多工具批 = 批块（块标题 = 轮收尾摘要同款工具叙述句），失败/被拒留段内、块级标红（口径②）。
    // 断面 ts 取「已在 DOM 的快照条目 + 本次待插的 interactiveInputs」（BATCH-SPLIT-1：卡片须切开前后两段工具）
    const batches = groupToolBatches(
      events,
      visibleInputTs(
        details,
        (interactiveInputs ?? []).map((q) => q.ts),
      ),
    );
    for (const batch of batches) {
      const multi = batch.entries.length > 1;
      // 归组定位与逐条插入同锚（段内首个 tool_start 的 ts/seq）——批块不越任务项边界
      const { host } = cells.planItemContainerFor(details, events, batch.anchorTs, batch.segId);
      if (!multi) {
        const row = cells.renderToolRow(
          batch.entries[0]!.start,
          events,
          resolveSearchEvidence,
          resolveMemoryHits,
        );
        // 行即批：批容器 key（段 id）挂行自身（口径③：批 key = 段 id，非 toolCallId）
        row.dataset.toolBatch = String(batch.segId);
        insertPlanItemInOrder(host, row, batch.anchorTs);
        continue;
      }
      const block = cells.createToolBatchBlock(batch, false);
      const body = block.querySelector('.round-block__tool-batch-body') as HTMLElement;
      for (const entry of batch.entries)
        body.appendChild(
          cells.renderToolRow(entry.start, events, resolveSearchEvidence, resolveMemoryHits),
        );
      insertPlanItemInOrder(host, block, batch.anchorTs);
    }
    // § 思考（per-step 聚合折叠块）：**一个 step 一个折叠块**（同 step 碎片原样连续拼接，
    // 不同 step 各自独立），按各自最早 seq 与 narrate/tool 平铺（finalize 默认收起）；
    // 有任务表时随 anchor 归入任务项分组（边界切组语义不变）。
    const thoughtBuckets = groupThoughtBuckets(events);
    for (const b of thoughtBuckets) {
      const { host } = cells.planItemContainerFor(details, events, b.anchorTs, b.anchorSeq);
      insertPlanItemInOrder(
        host,
        cells.createAggregatedThought(
          b.items.map((i) => i.content),
          false,
          b.anchorTs,
          b.anchorSeq,
          thoughtLabel(b.stepIndex),
        ),
        b.anchorTs,
      );
    }
    // § 运行时输入（形态甲）：跨重建快照条目 + finalize 合并流条目统一按时间键归位任务项分组
    //   （不搬家不追尾）；去重按身份键（qaDedupKey）——按 ts 单键会丢同批第 2..N 条。
    // ASSISTANT-WECHAT-UX-1：助手形态下整个 details 被 CSS 收起，交互行的唯一可见终位是
    // appendInteractiveInput 落在消息流里的那条（上屏）。此处若再从缓存建一份进 details
    // 就是「同一事实两处登记」（隐藏副本 + 可见副本），且重放回收删除会误删可见那条。
    // 故助手形态跳过这两段重建；self 形态逐字不变。
    if (document.body.dataset.form !== 'assistant') {
      const renderedInputTs = new Set<string>();
      for (const el of existingInputs) {
        const tsKey = el.dataset.ts ?? '';
        const key = qaDedupKey(el.dataset.inputId, tsKey);
        if (!tsKey || renderedInputTs.has(key)) continue;
        renderedInputTs.add(key);
        const { host } = cells.planItemContainerFor(details, events, tsKey);
        insertPlanItemInOrder(host, el, tsKey);
      }
      for (const qa of interactiveInputs ?? []) {
        const tsKey = qa.ts ?? '';
        const key = qaDedupKey(qa.id, tsKey);
        if (!tsKey || renderedInputTs.has(key)) continue;
        renderedInputTs.add(key);
        const item = qaRowView.renderQaItem(qa.text, qa.kind, qa.question, qa.options);
        item.dataset.ts = tsKey;
        if (qa.id) item.dataset.inputId = qa.id;
        const { host } = cells.planItemContainerFor(details, events, tsKey);
        insertPlanItemInOrder(host, item, tsKey);
      }
    }
    // § 过程轨迹（thinking 阶段：聚合计数，去噪——同一相位 N 条 thinking 事件
    //  压缩为一行「相位 ×N」，避免「调用模型中…」重复 12 次平铺成视觉噪点；保序：按首次出现序）
    const thinking = events.filter(
      (e): e is Extract<ProcessEvent, { type: 'thinking' }> => e.type === 'thinking',
    );
    if (thinking.length > 0) {
      const { listEl } = cells.sectionOf(details, 'trace', processSectionTitle('trace'));
      const labelCount = new Map<string, number>();
      const order: string[] = [];
      for (const e of thinking) {
        const label = phaseLabel(e.payload.phase);
        if (!labelCount.has(label)) {
          labelCount.set(label, 0);
          order.push(label);
        }
        labelCount.set(label, labelCount.get(label)! + 1);
      }
      for (const label of order) {
        const row = document.createElement('div');
        row.className = 'round-block__row';
        // 计数 > 1 显示「×N」；计数 1 省略（单次相位直接显名，不赘 ×1）
        row.textContent = labelCount.get(label)! > 1 ? `${label} ×${labelCount.get(label)}` : label;
        listEl.appendChild(row);
      }
    }
    // § 已沉淀 (N)
    const added = events.filter(
      (e): e is Extract<ProcessEvent, { type: 'memory_added' }> => e.type === 'memory_added',
    );
    if (added.length > 0) {
      const { listEl } = cells.sectionOf(
        details,
        'memoryAdded',
        processSectionTitle('memoryAdded'),
      );
      added.forEach((e) => {
        const row = document.createElement('div');
        row.className = 'round-block__row';
        row.textContent = e.payload.name || e.payload.id;
        listEl.appendChild(row);
      });
    }
    // 后台任务收尾（后台任务跨轮存活方案·定案修订）：内核 turn 终态**脱管**（存活任务转后台常驻、
    // 进程不被杀）后产（无存活后台任务则无此事件、小节不出现——纯问答常态零块）。与 plan_snapshot
    // 同型：实时仅入缓冲，finalize/重放在此单点消费（实时/重放同源，规避「实时建行 → finalize
    // 重建删行」的双形态维护）。⚠️ 小节标题**不得**写「收割」——脱管定案下进程并未被杀，沿用旧标题会当着用户的面说反话（真机 2026-10-04 用户截图即此症状）。
    const bgReports = events.filter(
      (e): e is Extract<ProcessEvent, { type: 'background_report' }> =>
        e.type === 'background_report',
    );
    if (bgReports.length > 0) {
      const { listEl } = cells.sectionOf(details, 'background', processSectionTitle('background'));
      for (const rep of bgReports) {
        // 多行报告按 \n 拆行渲染（textContent 防注入；格式化单点在内核，宿主零猜测）
        for (const line of rep.payload.content.split('\n')) {
          const row = document.createElement('div');
          row.className = 'round-block__row';
          row.textContent = line;
          listEl.appendChild(row);
        }
      }
    }
    // § 自审查输出
    const reviews = events.filter(
      (e): e is Extract<ProcessEvent, { type: 'self_review' }> => e.type === 'self_review',
    );
    const reviewTexts = events.filter(
      (e): e is Extract<ProcessEvent, { type: 'text_self_review' }> =>
        e.type === 'text_self_review',
    );
    if (reviews.length > 0 || reviewTexts.length > 0) {
      const { listEl } = cells.sectionOf(details, 'selfReview', processSectionTitle('selfReview'));
      reviews.forEach((_e) => {
        const row = document.createElement('div');
        row.className = 'round-block__row';
        row.textContent = l10n.t('Self-review verdict');
        listEl.appendChild(row);
      });
      reviewTexts.forEach((e) => {
        const row = document.createElement('div');
        row.className = 'round-block__row';
        row.textContent = e.payload.content;
        listEl.appendChild(row);
      });
    }
    // § 已停止（aborted 标记）
    const aborted = events.find(
      (e): e is Extract<ProcessEvent, { type: 'aborted' }> => e.type === 'aborted',
    );
    if (aborted) {
      const { listEl } = cells.sectionOf(details, 'stopped', processSectionTitle('stopped'));
      const row = document.createElement('div');
      row.className = 'round-block__row';
      // TS-12b：stopReason 语义映射（与 error.category→友好文案同构）——不把「如何结束」写死成
      // 用户取消；无 stopReason（旧数据）回退 reason 原文
      row.textContent = stopReasonLabel(aborted.payload);
      listEl.appendChild(row);
    }
    // § 执行指标（metrics 事件）
    const metrics = events.find(
      (e): e is Extract<ProcessEvent, { type: 'metrics' }> => e.type === 'metrics',
    );
    if (metrics) {
      const { listEl } = cells.sectionOf(details, 'metrics', processSectionTitle('metrics'));
      // 未解析文本工具意图：>0 表示「想调用工具却未走原生协议」，
      // 不得显示为成功收尾——与 success 判据（流程跑完）正交，这是新增的诚实信号。
      const unparsed = metrics.payload.unparsedToolIntentCount ?? 0;
      // 空响应兜底：>0 表示末段正文是兜底文案而非模型产出——同族诚实信号
      const emptyResp = metrics.payload.emptyResponseCount ?? 0;
      // 截断救回：>0 表示本轮曾截断但被换策略重试救回——观测信号（正文是真实产出，不参与否决）
      const truncRecover = metrics.payload.truncationRecoveryCount ?? 0;
      const finalSuccess = metrics.payload.success && unparsed === 0 && emptyResp === 0;
      // meta 事件携带本轮**生效**输出上限（内核 buildChatOptions 裁决后的值；取证面不重算）
      const roundMeta = events.find(
        (e): e is Extract<ProcessEvent, { type: 'meta' }> => e.type === 'meta',
      );
      // undefined = 请求未传 max_tokens，回服务端默认（0-哨兵/未声明侧均落到此）
      const effectiveLimit = roundMeta?.payload.maxTokens;
      // 指标多行文案（含口径注释）唯一形成点 = processEventText.buildMetricsLines
      const lines = buildMetricsLines({
        durationMs: metrics.payload.durationMs,
        tokenIn: metrics.payload.tokenIn,
        tokenOut: metrics.payload.tokenOut,
        effectiveLimit,
        toolFailureCount: metrics.payload.toolFailureCount,
        unparsedToolIntentCount: unparsed,
        emptyResponseCount: emptyResp,
        truncationRecoveryCount: truncRecover,
        finalSuccess,
      });
      lines.forEach((line) => {
        const row = document.createElement('div');
        row.className = 'round-block__row';
        row.textContent = line;
        listEl.appendChild(row);
      });
    }
    // § 收起态摘要补 QA 计数（形态甲）：从合并流（快照 + interactiveInputs）统计——
    // 替代旧 refreshRoundBlockQaStats 的 DOM 扫描；stats span 已在函数开头重建，此处追加幂等。
    // 独立去重集合（不读 renderedInputTs——渲染循环已消费该集合，读它会误跳过本次计数）
    if (finalize) {
      const statsSpan = rb.querySelector('.round-block__stats');
      if (statsSpan) {
        const qaCount = new Map<string, number>();
        const countedTs = new Set<string>();
        // 快照条目：tag 取内容行（.input-row .input-tag），避免误取「问」回顾行 tag
        for (const el of existingInputs) {
          const tag =
            el.querySelector<HTMLElement>('.round-block__input-row .round-block__input-tag')
              ?.textContent ?? '';
          if (!tag) continue;
          const elTs = el.dataset.ts ?? '';
          const key = qaDedupKey(el.dataset.inputId, elTs);
          if (elTs && countedTs.has(key)) continue;
          if (elTs) countedTs.add(key);
          qaCount.set(tag, (qaCount.get(tag) ?? 0) + 1);
        }
        // 合并流条目：按 kind 映射 tag（身份键去重，与渲染循环同源；tag 文案同源 qaKindTag）
        for (const qa of interactiveInputs ?? []) {
          const tag = qaKindTag(qa.kind);
          const key = qaDedupKey(qa.id, qa.ts);
          if (!tag || !qa.ts || countedTs.has(key)) continue;
          countedTs.add(key);
          qaCount.set(tag, (qaCount.get(tag) ?? 0) + 1);
        }
        const qaParts: string[] = [];
        for (const [tag, n] of qaCount) qaParts.push(`${tag}×${n}`);
        if (qaParts.length > 0) {
          const base = statsSpan.textContent ?? '';
          statsSpan.textContent = base ? `${base} · ${qaParts.join(' · ')}` : qaParts.join(' · ');
        }
      }
    }
    // § 任务项状态（finalize/重放消费点）：从 plan_snapshot 快照建 map 应用状态图标。
    // 先补建组：组由 narrate/tool 消费 planItemContainerFor 时触发创建——boundary 之后
    // 无内容事件跟随的尾部任务项（真机实证：中断轮最后 boundary / 快照后新 boundary）
    // 组不存在，状态图标无处安放。与 renderProcessFlow 尾部建组循环同构（幂等，复用既有组）。
    const planBounds = events.filter(isPlanItemBoundaryEvent);
    for (const b of planBounds) cells.getOrCreatePlanItemGroup(details, b, planBounds);
    // 存量历史轮无快照 → planItemStatesFromEvents 无快照分支（最后 boundary 项 active，
    // 其余无图标——诚实降级，不伪造绿勾）。
    cells.applyPlanItemStates(details, planItemStatesFromEvents(events));
  }

  /**
   * 运行时过程平铺渲染：**无 round-block 大折叠壳**——
   * 过程事件按任务项时序平铺在 process-flow 容器里：
   *   narrate → 平铺文本行（结束补「：」——「AI 说什么：」后接工具块的叙述冒号形态）；
   *   tool  → 独立折叠行（复用 .round-block__tool 视觉，data-tool-call-id 去重）；
   *   thinking → 轻量状态行（phaseLabel，呼吸点，随最新相位更新）；
   *   任务表例外：有 plan_item_boundary 时 narrate/tool 归入「任务项 N · 标题」折叠块（offset：任务收纳）。
   * 增量幂等：data-seq / data-tool-call-id 去重防重复渲染；narrate 平铺行按 seq 有序插入。
   * finalize（done/interrupted）时不再调此函数：全量重建 round-block + flow 容器移除（见 finalizeRound
   * ——foldPendingQaIntoRoundBlock 只折 QA；narrate/tool 已由 renderRoundBlock finalize 分支全量承载，
   * 不物理搬运，仅删平铺容器，避免重复 DOM 与「折也不重插」的搬运成本）。
   */
  function renderProcessFlow(events: ProcessEvent[]): void {
    // 顶部状态与过程相位同源同拍：过程一到就重算，避免消息区已「推进」而顶栏仍「思考」
    hostedStatusView.refresh();
    const flow = ensureProcessFlow();
    if (!flow) return;
    // 1) 轻量状态行：单条，优先级 = 进行中工具（「正在执行：xxx」行动叙述）> 最新 thinking 相位；
    //   （无则移除；TS-11 同构：工具执行中相位提供实时行动反馈，用户定案「显示」）
    const runningTool = findRunningTool(events);
    const thinking = [...events].reverse().find((e) => e.type === 'thinking') as
      Extract<ProcessEvent, { type: 'thinking' }> | undefined;
    let phaseRow = flow.querySelector<HTMLElement>('.process-flow__phase');
    if (runningTool) {
      if (!phaseRow) {
        phaseRow = document.createElement('div');
        phaseRow.className = 'process-flow__phase process-flow__phase--tool';
        flow.prepend(phaseRow);
      }
      phaseRow.classList.add('is-tool');
      phaseRow.textContent = runningToolText(runningTool.payload.name, runningTool.payload.args);
    } else if (thinking && thinking.payload.phase !== 'archiving') {
      if (!phaseRow) {
        phaseRow = document.createElement('div');
        phaseRow.className = 'process-flow__phase';
        flow.prepend(phaseRow);
      }
      phaseRow.classList.remove('is-tool');
      phaseRow.textContent = phaseLabel(thinking.payload.phase);
    } else {
      phaseRow?.remove();
    }
    // 2) narrate 平铺行 + 工具折叠行：按 seq 平铺（plan_item_boundary 时归入任务项折叠块，任务收纳例外）
    const narrates = events
      .filter((e): e is Extract<ProcessEvent, { type: 'narrate' }> => e.type === 'narrate')
      .sort((a, b) => a.seq - b.seq);
    for (const n of narrates) {
      if (flow.querySelector(`.process-flow__narrate[data-seq="${n.seq}"]`)) continue;
      const row = document.createElement('div');
      row.className = 'process-flow__narrate';
      row.dataset.seq = String(n.seq);
      row.dataset.ts = n.ts; // 时间键（统一排序）
      // 叙述冒号：结尾无标点时补冒号（用户定案「AI 说什么：」后接工具块）——文本防注入；
      // 冒号字符的中文版式由 zh 译文给（唯一形成点 = narrateDisplayText）
      row.textContent = narrateDisplayText(n.payload.content);
      // 任务表例外：有 plan_item_boundary 归入任务项折叠块（复用 getOrCreatePlanItemGroup 容器）
      const { host } = cells.planItemContainerFor(flow, events, n.ts, n.seq);
      insertPlanItemInOrder(host, row, n.ts);
    }
    // 2.5) thought 思考折叠（per-step 聚合）：**一个 step 一个折叠块**（同步内碎片原样连续
    //   拼接，不同 step 各自独立）；每个块维护自己 data-merged-seq 防重复拼接。
    const thoughtBuckets = groupThoughtBuckets(events);
    for (const b of thoughtBuckets) {
      // 复用任务项容器定位 → 与最终分桶位置一致，流式与 finalize 不偏移
      const { host } = cells.planItemContainerFor(flow, events, b.anchorTs, b.anchorSeq);
      // 查找或创建本 step 的折叠块（key = stepIndex 字符串，无归属为 'root'）
      const selector = `.process-flow__thought[data-step-bucket="${b.key}"]`;
      let row = host.querySelector<HTMLDetailsElement>(selector);
      if (!row) {
        row = document.createElement('details');
        row.className = 'process-flow__thought';
        row.dataset.stepBucket = b.key;
        row.dataset.mergedSeq = '0';
        row.dataset.ts = b.anchorTs; // 时间键（统一排序）
        row.dataset.seq = String(b.anchorSeq); // seq 兜底比较（同 ts/空串回落）
        const summaryEl = document.createElement('summary');
        // 思考类型标：thought icon 前置（与 createAggregatedThought 同构，增量/重建不偏移）
        const thoughtIcon = document.createElement('span');
        thoughtIcon.className = 'round-block__type-icon';
        thoughtIcon.setAttribute('aria-hidden', 'true');
        thoughtIcon.innerHTML = getIconSvg('thought', 12, 12); // 静态 SVG，无外部输入
        const thoughtLabelSpan = document.createElement('span');
        thoughtLabelSpan.textContent = thoughtLabel(b.stepIndex);
        summaryEl.append(thoughtIcon, thoughtLabelSpan);
        row.appendChild(summaryEl);
        const bodyEl = document.createElement('div');
        bodyEl.className = 'process-flow__thought-body';
        row.appendChild(bodyEl);
        insertPlanItemInOrder(host, row, b.anchorTs);
      }
      const body = row.querySelector('.process-flow__thought-body') as HTMLDivElement;
      let last = Number(row.dataset.mergedSeq ?? '0');
      for (const item of b.items) {
        if (item.seq <= last) continue;
        // 原样追加（不 trim、不加换行）：增量片段的天然间隔保留 → 连贯
        body.textContent += item.content;
        last = item.seq;
        row.dataset.mergedSeq = String(item.seq);
      }
    }
    // 2.6) 工具批（toolBatch）：相邻连续工具并块——分组判据单一真源 groupToolBatches
    //   （与 finalize 重建 / pending 行升级共用，禁内联三份）。幂等增量：行按 toolCallId
    //   配对键去重/升级，批块按段 id（data-tool-batch）寻址复用；批从单变多时旧平铺行
    //   并入批块（批 key 随迁，行不再持有）。流式按事件到达序推进，段只增不减。
    // 断面 ts 取容器内已上屏的问答卡（BATCH-SPLIT-1）
    const batches = groupToolBatches(events, visibleInputTs(flow));
    for (const batch of batches) {
      const multi = batch.entries.length > 1;
      // 归组定位与逐条插入同锚（段内首个 tool_start 的 ts/seq）——批块不越任务项边界
      const { host } = cells.planItemContainerFor(flow, events, batch.anchorTs, batch.segId);
      // 行的目标容器：多工具批 = 批块 body；单工具批 = 任务项容器（行即批，视觉等价现状）
      let body: HTMLElement = host;
      if (multi) {
        let block = host.querySelector<HTMLDetailsElement>(
          `:scope > .round-block__tool-batch[data-tool-batch="${batch.segId}"]`,
        );
        if (!block) {
          block = cells.createToolBatchBlock(batch, true);
          insertPlanItemInOrder(host, block, batch.anchorTs);
        } else {
          // 已有批块（增量期间结果/新工具到达）→ 叙述句与失败提示随批内容重算
          cells.refreshToolBatchSummary(block, batch);
        }
        body = block.querySelector('.round-block__tool-batch-body') as HTMLElement;
      }
      for (const entry of batch.entries) {
        const callId = entry.start.payload.toolCallId;
        // 既有行定位（toolCallId = 行配对键，updateToolRowState 同键消费；批容器寻址只用段 id）：
        // pending「准备中」行升级后并入所在批（口径③）/ 已渲染行幂等迁移
        const existing = flow.querySelector<HTMLDetailsElement>(
          `.round-block__tool[data-tool-call-id="${callId}"]`,
        );
        let row: HTMLDetailsElement;
        if (existing) {
          // pending 行（renderPendingToolRow 已建）→ 转执行态，不重建 DOM（参数此刻完整，
          // 叙述/状态/高亮同步复位）；正式行（非 pending）保持跳过
          if (existing.classList.contains('is-tool-pending')) {
            cells.upgradePendingToolRow(existing, entry.start);
          }
          row = existing;
        } else {
          row = cells.renderToolRow(entry.start, events);
        }
        if (multi) {
          // 并入所在批：批 key（段 id）唯一归属批块，行不再持有（防一键双主的死 key）
          delete row.dataset.toolBatch;
          if (row.parentElement !== body) body.appendChild(row);
        } else {
          // 行即批（单工具批）：平铺行保持现状形态，批 key（段 id）挂行自身
          if (row.parentElement !== host) insertPlanItemInOrder(host, row, batch.anchorTs);
          row.dataset.toolBatch = String(batch.segId);
        }
      }
    }
    // 3) tool_result 到达更新工具行状态（详情/展开态/等待时长）
    for (const e of events) {
      if (e.type === 'tool_result') {
        updateToolRowState(flow, e as Extract<ProcessEvent, { type: 'tool_result' }>, openToolFile);
      }
    }
    // 3.5) 任务项组建组 + 状态投影（真机反馈 2026-10-01：运行中无 active 靶心）：
    //   boundary 事件本身不建组（组由 narrate/tool/thought/batch 消费 planItemContainerFor
    //   时创建）——boundary 先于一切内容事件到达时（真机实证：LLM 建表后立刻宣告任务项，
    //   下一事件可能长时间未到），组必须由 boundary 自行创建，否则靶心无处安放。
    //   幂等：getOrCreatePlanItemGroup 复用既有组，重复调用零成本。
    //   状态投影走 livePlanStates（实时累加真源，含 plan_update 的 done——防被事件序推导
    //   抹掉）；空 map = 无状态信号，不投影（诚实降级，不伪造图标）。
    const planBounds = events.filter(isPlanItemBoundaryEvent);
    for (const b of planBounds) cells.getOrCreatePlanItemGroup(flow, b, planBounds);
    if (livePlanStates.size > 0) cells.applyPlanItemStates(flow, livePlanStates);
    // 4) 光标运行态同步：工具/思考 DOM 刚被本函数更新 → 推导一次（批次二推导单一入口；
    //    仅流式中生效——重放/骨架期调用无活动流式块，guard 内 no-op）
    if (streamingActive) syncRunningCursor();
  }

  /**
   * 重放中断轮孤儿宿主渲染（形态定案：与 done 轮同构——过程折叠 + 停止行平铺）
   *
   * 中断轮无 assistant 正文块（host 只对 complete 轮挂正文，避免半截文本与过程事件同源双份），
   * 但折叠收尾仍需要宿主——孤儿宿主 = 复用 buildAssistantShell 的 label/footer（单一实现）+ 移除
   * body（中断轮不显示半截正文），挂 messages 尾并记 data-round-id；随后临时锚定 activeAssistantEl
   * 让 renderRoundBlock 挂折叠块，再平铺停止行。旧「孤儿 process-flow 平铺 + flagInterruptedMarker」
   * 随之退役，闪烁相位行（process-flow__phase 呼吸点）连根消失。
   *
   * 容器化：「被停止的会话也是正常对话记录」——中断轮与 done 轮同构也收进
   * .round-group 容器建 footer（复制整链/分叉/删除 + 时间戳），支持用户手动删除。ts 用本轮首个
   * 过程事件时间（meta 恒为首条，真实闭环起点，对齐运行时中断块首 chunk ts），**仅喂底栏时间
   * 显示**——轮级动作锚是 roundId，与这个值无关。复制整链的原始文本 = 过程叙述
   * （narrate）拼接（半截正文已随中断丢弃；拼接逻辑在 `shared/narrateText` 单点，重放、运行时
   * 与宿主崩溃打捞共用一份）。
   *
   * @param roundId 本轮 ID（孤儿宿主归属标记）
   * @param evidence 本轮裁决证据（重放透传）：中断轮同样可能有记忆命中/搜索证据，
   *   不传则该轮重放时明细与归因一并丢失（与 done 轮同一缺口，一并补齐）
   * @param fallbackTs 首条带 ts 的过程事件缺失时的起点兜底（重放传本轮 `createdAt`）：
   *   空事件轮只有这一个真实时刻，退到「现在」等于把该轮发生时刻抹掉
   * @param changedFiles 本轮文件改动清单（重放传 `RoundView.changedFiles`；缺省不显示）
   */
  function renderInterruptedRound(
    roundId?: string,
    evidence?: RoundView['evidence'],
    fallbackTs?: string,
    changedFiles?: string[],
  ): void {
    const host = document.createElement('div');
    host.className = 'msg assistant is-interrupted-host';
    const startTs = currentEvents.find((e) => e.ts)?.ts ?? fallbackTs ?? new Date().toISOString();
    buildAssistantShell(host, startTs, roundId);
    host.querySelector('.msg-body')?.remove();
    if (roundId) host.dataset.roundId = roundId;
    // 复制源（与运行时中断轮共用 deriveNarrateText 同源）：正文已随中断丢弃，整链复制 = 过程叙述拼接
    const narrateText = deriveNarrateText(currentEvents);
    if (narrateText) host.dataset.rawText = narrateText;
    messages.appendChild(host);
    const prevAssistant = activeAssistantEl;
    activeAssistantEl = host;
    roundBlockEl = null;
    roundBlockHostEl = null;
    try {
      // 容器化：中断轮与 done 轮同构进 .round-group（建容器 footer），已定稿传 pending=false
      ensureRoundGroup(roundId, host, false);
      renderRoundBlock(currentEvents, true, undefined, evidence);
      appendInterruptedRow(host, currentEvents);
      // 每轮文件改动清单：中断轮也是收场轮（工具可能在中断前已写盘），与完成轮同形
      renderRoundChangedFiles(document, host, changedFiles, openToolFile);
    } finally {
      activeAssistantEl = prevAssistant;
    }
  }

  // 在日期交界插入日期分隔线（跨天合并分组，textContent 构建防注入）。
  // 仅当本条消息日期与上一条不同才插入；divider 先于消息追加，形成「日期 → 消息」分组。
  function renderDateDivider(ts?: string): void {
    if (!ts) return;
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return;
    const key = toDateKey(d);
    if (key === lastShownDate) return;
    lastShownDate = key;
    const today = toDateKey(new Date());
    const yesterday = toDateKey(new Date(Date.now() - 86400000));
    // 月日短格式与「今天/昨天」后缀：中文版式（`{0}月{1}日`）只由 zh 译文给
    const md = fmtMonthDay(d);
    const label =
      key === today
        ? l10n.t('{0} · Today', md)
        : key === yesterday
          ? l10n.t('{0} · Yesterday', md)
          : md;
    const divider = document.createElement('div');
    divider.className = 'date-divider';
    divider.setAttribute('aria-hidden', 'true');
    divider.textContent = label;
    messages.appendChild(divider);
  }

  // ─── 归档停滞兜底 ────────────────────────────────────────────
  // 根因修复：内核 postProcess 已改非阻塞，正常路径 archiving 后立即收到 done 折叠。
  // 此兜底仅覆盖后端异常挂起（归档迟迟不发 done），避免 UI 永久停留在
  // 「归档记忆中…」呼吸动画——答案已完整输出，归档是后台动作，不应让用户无限等待。
  const ARCHIVING_STALL_MS = 15000;

  // 归档兜底定时器句柄（webview 环境 setTimeout 返回 number）
  let archivingFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  /** 清除归档兜底定时器（幂等，done/中断/新轮次时调用） */
  function clearArchivingFallback(): void {
    if (archivingFallbackTimer !== undefined) {
      clearTimeout(archivingFallbackTimer);
      archivingFallbackTimer = undefined;
    }
  }

  /** 调度归档停滞兜底：超时后收起 round-block 呼吸点（与 done 收尾同构，v1.5） */
  function scheduleArchivingFallback(): void {
    clearArchivingFallback();
    archivingFallbackTimer = setTimeout(() => {
      archivingFallbackTimer = undefined;
      if (roundBlockEl && roundBlockEl.isConnected) {
        roundBlockEl.classList.remove('is-running');
      }
    }, ARCHIVING_STALL_MS);
  }

  /**
   * 骨架状态容器：会话控件（暂停/继续 + 发送按钮）的**唯一真源**。
   *
   * 容器由 `turn_update.state`（完整 `TurnState`）直接赋值——
   * `skeletonFromTurnState` 投影剥离 roundId/RoundStatus 后写入，派生链不动。
   * legacy 过渡适配器（`skeletonFromStatus` / `skeletonFromPausePending`）已删除（死代码）。
   * 会话三态与「申请在途」**不是两个独立变量**，一律派生——写入点唯一。
   */
  let skeletonState: SkeletonState = { phase: 'idle' };

  // 顶部运行状态签（托管会话微信化）：读同一份骨架状态 + 本轮过程事件，写身份条状态位。
  // 三处刷新：骨架状态单写点 / 过程事件渲染 / 形态切换——任何一处漏掉都会留下过期文案。
  const hostedStatusView = createHostedStatusView({
    node: document.getElementById('assistantState') as HTMLElement,
    getForm: () => (document.body.dataset.form === 'assistant' ? 'assistant' : 'self'),
    getState: () => skeletonState,
    getEvents: () => currentEvents,
  });

  /**
   * 骨架状态单写点：更新容器 → 重算输入区呈现（语义 + 可用态一次施加）→ 施加导航可用态。
   * 结构锁（updateSessionControlsLock）仍由调用方按各自节奏调用；
   * 导航可用态是本函数负责的施加项（真源 = turn 状态，非 status 锁）。
   */
  function applySkeletonState(next: SkeletonState): void {
    skeletonState = next;
    // disabled 属按钮语义的一部分，须在单写点同步——否则 running/paused/settled 切换后
    // disabled 停留旧值（如 running 空输入仍禁用 → 停止按钮点不出）。
    composer.syncState(next);
    // 导航类控件（历史 / 新建）不参与会话状态门控：宿主侧流中已允许切换与新建（E4 批 2），
    // 可用态在此与发送按钮同点施加（旧实现对 status 的 running 置 disabled，前提已失效）。
    // 重建后 replayed turn_update 也经本函数 → 折叠/展开恢复时不会残留禁用态。
    newSessionBtn.disabled = false;
    historyBtn.disabled = false;
    hostedStatusView.refresh();
  }

  /**
   * 输入区呈现层（HOST-SPLIT-1 第七刀）：按钮语义施加 / 作答态 / 占位文字收口于
   * helpers/composerStateView.ts——矩阵本体仍在 helpers/turnUiState.ts（纯函数）。
   * 本文件只保留骨架容器与本层两处调用节奏：骨架状态变化、输入内容变化。
   */
  const composer = createComposerStateView({
    input,
    send,
    pauseBtn,
    polishBtn,
    getForm: () => (document.body.dataset.form === 'assistant' ? 'assistant' : 'self'),
    applyIcon,
    selfPlaceholder,
  });
  /** 按钮语义重算（骨架状态变了 / 输入内容变了 / 作答态变了）：单一入口 */

  // ── 活动抽屉域（活动条/时间线/指标/未读位）：渲染与未读判定收口于 activityDrawerView
  // （HOST-SPLIT-1 chatView 第 4 刀，模块头见该文件）。Dock 动作面走上方 dock 实例
  // （回调经闭包调用；构造期不触发，运行期才裁决）──
  const activityDrawerView = createActivityDrawerView({
    document,
    activityBar,
    activityList: document.getElementById('activityList') as HTMLElement,
    activityMetrics: document.getElementById('activityMetrics') as HTMLElement,
    activityMetricsEmpty: document.getElementById('activityMetricsEmpty') as HTMLElement,
    setDockActive: (id, active) => dock.setActive(id, active),
    setDockFixed: (id, fixed) => dock.setFixed(id, fixed),
    notifyDockChanged: () => dock.resolve(),
    isDockExpanded: () => dock.isExpanded(),
  });

  // 指标空态指引的「在设置中开启」：只发导航消息，配置读写真源仍是 VS Code 原生设置
  // （对话面板不持有配置写入面，避免与设置面板形成第二套写入路径）
  document.getElementById('activityMetricsEmptyOpen')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'open_setting', key: 'memora.showMetrics' });
  });

  // ── 发送回执看门狗（HOST-WEBVIEW-STALE-SEND-1）──
  // 扩展宿主重启后本 webview 的 postMessage 通道会静默死掉（消息进黑洞、界面零反应，
  // 宿主侧无从察觉）。装配与文案在 helpers/sendReceiptNotice.ts（面板行数贴顶）。
  const sendReceipt = createSendReceiptNotice({
    showError: (text) => activityDrawerView.showActivity('error', text),
  });

  // ─── 底部状态条收纳器（StatusDock）已外置到 helpers/statusDock.ts ───
  // 裁决/归位/抽屉入口态收口于该模块；本文件只保留 dock 实例与注册点。

  // A 类阻断面板（审批卡）接入同一收纳器：显隐与归位自此**只由 dock.resolve 裁决**，
  // 渲染 / 按钮回调一律改走 dock.setActive，禁直写 hidden（散写即回到堆叠）。
  // 工厂内会同步注册卡片元素（register 只写 Map、不触发裁决，初始化期安全）。
  const writeConfirmView = createWriteConfirmCardView({
    document,
    registerDockEntry: (el) => dock.register('confirm', el),
    setDockActive: (active) => dock.setActive('confirm', active),
    postAnswer: (requestId, approved) => {
      vscode.postMessage({ type: 'write_confirm_answer', requestId, approved });
    },
  });

  /**
   * 切换 LLM 运行状态：thinking → 发送按钮切换为「停止」方块（loading 类驱动图标切换），
   * 输入框保持可用（支持插话）；done 恢复发送按钮；paused 切换为「继续」按钮。
   * 按钮语义 = 会话状态 × 输入内容 × 作答态 矩阵驱动（composerStateView 施加）。
   */
  function setStatus(state: 'thinking' | 'done' | 'paused'): void {
    // pauseBtn 图标永远是 pause（‖），UI 不维护 toggle 状态——直接进入状态分发
    if (state === 'thinking') {
      // 生成中：round-block summary 呼吸点 + 计数实时刷新（renderRoundBlock 驱动，无需额外文案）
    } else if (state === 'paused') {
      // 暂停中：停止呼吸（可通过「继续」按钮恢复）
      clearArchivingFallback();
      if (roundBlockEl && roundBlockEl.isConnected) {
        roundBlockEl.classList.remove('is-running');
      }
    } else {
      // 结束：停止呼吸（保留折叠态，不落库不重放）
      clearArchivingFallback();
      if (roundBlockEl && roundBlockEl.isConnected) {
        roundBlockEl.classList.remove('is-running');
      }
    }
    // status 职责收窄为「呼吸点 / 结构写窗口锁 / 焦点恢复」，不参与按钮语义；结构锁仍跟随
    // status:'done' 延后解锁（护 round-summary 写入窗口），与「turn 在跑」不等价。导航类控件
    // （历史 / 新建 / 重命名）不受此锁：宿主流中已允许切换与新建（E4 批 2），可用态由
    // turn_update 单写点施加
    updateSessionControlsLock(state !== 'done');
    // done 态才需要恢复输入焦点（避免强制 focus 打断用户其他操作）
    if (state === 'done' && document.activeElement === document.body) input.focus();
  }

  /**
   * 输入区呈现重算（**唯一入口**）：语义 + 可用态一次施加（族本体在 composerStateView）。
   *
   * 调用点 = 一切输入内容 / 按钮状态变化处：input 事件、程序化预填/清空、骨架状态变化、
   * 作答态进出。曾经的 `syncSendEnabled`（只管 disabled）随本层合并而退役——
   * 语义与可用态出自同一份快照，分两次取数只会让两者在窗口期错位。
   */
  function syncComposer(): void {
    composer.syncInput();
  }

  /** 上次上报给宿主的「输入框有未发送文本」（只在翻转时上行，不做按键级高频） */
  let composerHasText = false;
  /**
   * 输入框里这份未发送文本归属的会话 id（'' = 空白草稿页）
   *
   * 唯一来源 = 宿主 `composer_draft_restore` 下发的 `sessionId`（**原样记住，不推断**）：
   * 防抖窗口内切走时，宿主 `_currentSessionId` 已变，只有回传这份归属才不会把字写进别的会话。
   */
  let draftOwner = '';
  /**
   * 是否已经收到过一次归属（`composer_draft_restore`）
   *
   * 不能只靠 `msg.sessionId !== draftOwner` 判「要不要回填」：空白草稿页的归属两端都是
   * `''`，首次恢复就会被误判成「同一会话的重复回放」而跳过，字放不回输入框。
   */
  let draftOwnerBound = false;
  /**
   * 上报输入框是否有未发送文本
   *
   * 唯一消费方 = 落定汇报的「不抢用户正在打的字」判据（宿主存一个布尔，不参与发送 / 相位）。
   * 只在 true/false 翻转时发：输入框内容每变一次就跨进程发一帧既无必要，也会把宿主的
   * 主动汇报判据变成高频噪声。程序化填框（预填 / 润色 / 引用 chip / 清空）不触发 input 事件，
   * 故这些点要显式调用。
   */
  function reportComposerState(): void {
    // 文本搬运走另一条消息（composer_draft）：这里只负责「有没有字」的翻转，不夹带文本
    scheduleComposerDraftReport();
    const hasText = input.value.trim().length > 0;
    if (hasText === composerHasText) return;
    composerHasText = hasText;
    vscode.postMessage({ type: 'composer_state', hasText });
  }

  /** 草稿文本上报的防抖计时器（250ms；按键级直发会把 workspaceState 写成高频 IO） */
  let composerDraftTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 上报输入框文本给宿主（按会话落盘，供视图重建 / 切会话 / 重启恢复）
   *
   * 与 `reportComposerState` 的分工：这条搬**文本**，那条搬**翻转**。恢复路径（E→W
   * `composer_draft_restore`）刻意不调用本函数——留存的旧草稿不是「用户此刻在打字」。
   */
  function scheduleComposerDraftReport(): void {
    if (composerDraftTimer !== undefined) clearTimeout(composerDraftTimer);
    // 快照**调度时刻**的归属与文本：定时器可能在切会话之后才到点（切会话会用新会话的草稿
    // 替换输入框），晚到时若读「当前框」，上一会话最后 250ms 的字既丢了归属、还会写成新会话的草稿。
    const owner = draftOwner;
    const text = input.value;
    composerDraftTimer = setTimeout(() => {
      composerDraftTimer = undefined;
      vscode.postMessage({ type: 'composer_draft', sessionId: owner, text });
    }, 250);
  }

  /**
   * 会话结构写窗口锁（SSOT）：只约束**会重写会话文件**的动作（截断 / 分叉）；导航类
   * （历史 / 新建 / 切换 / 重命名）不在此列，可用态在 turn_update 单写点施加。
   * 真源 = 宿主 `status`（`done` = summary 落盘窗口关闭）——护的是摘要，不是「turn 在跑」；
   * 锁态优先，unlock 时还原「锚点缺失则禁用」。
   */
  let sessionControlsLocked = false;
  /** 结构锁施加点：写入锁态并刷新轮级动作；判据只在 `roundActions.available` 一处（不触碰导航） */
  function updateSessionControlsLock(locked: boolean): void {
    sessionControlsLocked = locked;
    refreshRoundActionButtons(document, locked);
  }

  // ─── 回答等待指示器（③ 等待反馈）─────────────────
  // 缺口：prepare 阶段（meta 到达前的召回/装配/首 token 等待）仅有 thinking 事件、
  // 无骨架（骨架由 meta 建立）承接 → UI 静默「发送后无反应」。此指示器在该窗口内提
  // 供「相位文案 + 等待秒数」可见反馈；meta 到达（骨架接管）/ 正文开启 / 收尾即移除。
  // 元素 / 起算时点 / 定时器 / 相位文案归 pendingWaitView（C-2 域外置），本文件只接线。
  const pendingWaitView = createPendingWaitView({ document, container: messages });

  // ── TS-11c：工具等待时长（瞬态展示，不落库） ─────────────────────
  // 进行中工具行的「已等待 Ns」秒数：仅 tool_start 已到、tool_result 未达期间实时刷新。
  // 瞬态不参与 eventsByRound（历史只记 tool_start/tool_result，时长属展示时点信息）。
  /** toolCallId → 工具开始时间戳（进程内瞬态，不随过程事件持久化） */
  const toolElapsedStart = new Map<string, number>();
  /** 工具等待秒数刷新的定时器句柄（仅有进行中工具时运行，空转兜底自动清理） */
  let toolElapsedTimer: ReturnType<typeof setInterval> | undefined;

  /** 停止工具计时并清空全部时点记录（流结束 / 新轮开始调用，防定时器泄漏） */
  function clearToolElapsed(): void {
    if (toolElapsedTimer !== undefined) {
      clearInterval(toolElapsedTimer);
      toolElapsedTimer = undefined;
    }
    toolElapsedStart.clear();
    messages.querySelectorAll('.round-block__elapsed').forEach((el) => el.remove());
  }

  /** 首个进行中工具到达时启动秒数刷新（幂等；无进行中工具时由 tick 兜底停止） */
  function ensureToolElapsedTimer(): void {
    if (toolElapsedTimer !== undefined) return;
    toolElapsedTimer = setInterval(tickToolElapsed, 1000);
  }

  /** 每秒刷新所有进行中工具行的「已等待 Ns」标签（elapsed 是个独立 span，不动 summary 文本，避免与状态标签替换冲突） */
  function tickToolElapsed(): void {
    let anyRunning = false;
    messages.querySelectorAll<HTMLElement>('.round-block__tool.is-tool-running').forEach((row) => {
      const id = row.dataset.toolCallId;
      if (!id) return;
      const summary = row.querySelector(':scope summary');
      if (!summary) return;
      const startTs = toolElapsedStart.get(id);
      if (startTs === undefined) {
        // 缺起点（map 被清但行仍在）→ 以当前时刻补记，防显示异常
        toolElapsedStart.set(id, Date.now());
        return;
      }
      let el = row.querySelector(':scope .round-block__elapsed') as HTMLElement | null;
      if (!el) {
        el = document.createElement('span');
        el.className = 'round-block__elapsed';
        summary.appendChild(el);
      }
      const seconds = Math.max(0, Math.floor((Date.now() - startTs) / 1000));
      el.textContent = `${seconds}s`;
      anyRunning = true;
    });
    // 无任何进行中工具 → 兜底停止（防漏挂清理的残留定时器空转）
    if (!anyRunning) clearToolElapsed();
  }

  /**
   * 更新输入区状态行「当前角色」徽章（SSOT：角色名与 AI 消息头/空状态共用 currentRoleName）。
   *
   * 徽章可点跳转：点击打开设置面板「角色」选项卡（open_settings_tab 消息，host 侧 memora.openSettings('roles')），
   * 切换动作仍由角色视图「设为当前」发起——本处只做状态展示与导航，不承载切换执行。
   * 可附加展示性格特征（traits）简要（取最高分 trait 的中文标签），让角色气质一眼可见。
   * 无角色名时隐藏徽章（保持输入区干净）；textContent 赋值防注入。
   */
  function updateRoleBadge(): void {
    if (!roleBadge) return;
    if (!currentRoleName) {
      roleBadge.hidden = true;
      return;
    }
    roleBadge.hidden = false;
    // 回落差异常驻：记录里请求的包不可用 ⇒ 徽章后缀（切走切回仍可见，不靠反复弹窗）
    const { note, spoken } = roleFallbackDiffText(currentUnavailableRolePack);
    // 可访问性：aria-label 优先于按钮内容 ⇒ 须动态拼入角色名（文案单点 = roleBadgeView）
    roleBadge.setAttribute('aria-label', roleBadgeAria(currentRoleName, spoken));
    const traits = currentRoleTraits;
    if (traits && Object.keys(traits).length > 0) {
      // 选择得分最高的 trait 展示，避免徽章过长
      let topKey = '';
      let topScore = -1;
      for (const [key, score] of Object.entries(traits)) {
        if (score > topScore) {
          topScore = score;
          topKey = key;
        }
      }
      if (topKey) {
        roleBadge.textContent = roleBadgeText(currentRoleName, traitLabel(topKey), note);
        roleBadge.title = roleBadgeTitle(
          currentRoleName,
          Object.entries(traits).map(([k, v]) => traitScorePair(traitLabel(k), v)),
          spoken,
        );
        return;
      }
    }
    roleBadge.textContent = roleBadgeText(currentRoleName, '', note);
  }

  /**
   * 小组会议启动图标（角色徽章旁，单图标触发）
   *
   * 形态：Trae 风格 team SVG 图标（icons.ts），无文字。
   * 可见性：currentActiveTeam 存在且 members.length > 0 时显示（roleBadge 旁）。
   * 交互：hover 显示队员名单（title），点击 → 填充「小组会议：」前缀到输入框并聚焦。
   *
   * 数据源：currentActiveTeam 由 chat_role_pack.team 消息填充（SSOT：内核 rolePackManager.getActiveTeam 截断过滤后下发）。
   * 实现：单例引用 teamMeetingIcon（懒创建，同计划常驻条的惰性单例范式（planBarView 模块））+ 复用 icons.ts 统一图标管理。
   *      幂等：chat_role_pack 可能多次到达（replaySession 与装配后补推各一次），
   *      重复调用只切换显隐，不重复创建。
   */
  function updateTeamMeetingIcon(): void {
    if (!roleBadge) return;
    const team = currentActiveTeam;
    // 无队伍 / 非组长 → 隐藏（未创建则无需任何操作）
    if (!team || team.members.length === 0) {
      if (teamMeetingIcon) teamMeetingIcon.hidden = true;
      return;
    }
    // 首次显示才创建（lazy create，避免无队伍时白占 DOM）
    if (!teamMeetingIcon) {
      teamMeetingIcon = roleBadgeView.createTeamMeetingIcon();
    }
    // 更新队员 tooltip（角色切换时队员名单可能变；文案单点 = roleBadgeView）
    teamMeetingIcon.title = teamMeetingTitle(team.leader, team.members);
    teamMeetingIcon.hidden = false;
  }

  // 滚动到底部（rAF 节流，helpers/scrollToBottom 单一实现）：流式渲染时每 chunk 都可能
  // 触发滚动，用 requestAnimationFrame 合并为每帧一次，避免强制 reflow。此处统一以 messages
  // 为滚动容器；scrollToBottom + scrollRafPending 只存在于 helpers，本地不持副本。

  // 渲染模型下拉框选项
  function renderModelPicker(): void {
    pickerView.renderPicker(modelPickerMenu, modelPickerTrigger, currentProviders, currentActive, {
      emptyText: l10n.t('No model configured'),
      labelFallback: l10n.t('Select model'),
      ariaLabel: l10n.t('Select model'),
      // MODEL-PICKER-ADD-1：固定尾项，id 含 `+`（alias 仅许 letters/digits/.-_）⇒ 不与任何 provider name 冲突
      footerAction: { id: '+add-provider', label: l10n.t('Add model') },
      // MODEL-PICKER-NEW-1：刚出现的模型加独立角标，与 is-active（已切换）正交
      justAddedNames: justAddedProviderNames,
      newLabel: l10n.t('Newly added model'),
    });
  }

  // 追加一条消息：role 决定样式，ts 显示时间戳；AI 消息底部加「复制」（主动可见）。
  // 返回创建的 .msg 元素，供调用方作为流式锚点。
  // 跨天合并时先插入日期分隔线；AI 消息带头像身份。

  function append(
    role: 'user' | 'assistant' | 'error',
    text: string,
    ts?: string,
    roundId?: string,
    att?: UserAttachmentView,
    /**
     * 输入来源标记（仅用户气泡消费）：hosted 才渲染「由 X 发送」；名字取消息上的
     * `userMessage.name`（托管轮 = 助手身份名，2026-11-20 拍板盖章统一）
     */
    originMeta?: { origin?: RoundView['origin']; senderName?: string },
  ): HTMLElement {
    // 日期分隔线：仅日期交界插入，先于本条消息（textContent 构建防注入）
    renderDateDivider(ts);
    if (role === 'assistant') {
      const div = document.createElement('div');
      div.className = 'msg ' + role;
      // 同轮第 2+ 段不标记 is-continued / 「↻ 续接」chip：运行时补充与问答
      // 已由独立交互条目行（.round-block__input）上屏分隔，流式断流续跑场景不存在（中断=独立新轮），
      // 且系统从未发布过同轮多段历史数据——续接视觉为零真实场景消费，整体退役（含 CSS 与测试断言）。
      // 同轮归位语义（同 roundId 段进同一 .round-group 容器）仍由 isSameRoundContinue 判——保留
      // roundId 记录为本轮标识（无 roundId 的块不覆盖，重放每轮都有）
      if (roundId) lastAssistantRoundId = roundId;
      // AI 消息：复用骨架构建（label + body），
      // 一次性消息（历史回放）直接渲染 Markdown（代码块/列表/表格可读）
      const body = buildAssistantShell(div, ts, roundId);
      // 原始文本存于 .msg 的 dataset（流式/历史共用，复制按钮据此复制完整原始 Markdown 源）
      div.dataset.rawText = text;
      body.innerHTML = renderMarkdown(text, sanitize);
      // 历史回放同样做代码块增强（语言标签 + 复制按钮）
      codeBlockEnhancer.enhance(body);
      // 流式锚点跟随最新 assistant 消息（SSOT：单一锚点，append/chunk 共用）
      activeAssistantEl = div;
      messages.appendChild(div);
      // 容器化：归位到所属 .round-group（同 roundId 段收进容器；无 roundId 留消息流）
      ensureRoundGroup(roundId, div);
      scrollToBottom(messages);
      emptyStateView.update();
      return div;
    } else {
      // 用户消息：外层包裹（气泡 + hover 操作按钮）
      const wrapper = document.createElement('div');
      wrapper.className = 'msg-wrapper';
      const div = document.createElement('div');
      div.className = 'msg ' + role;
      // 轮身份：user 条与 assistant 段同锚 roundId（删除 = 轮级动作，锚是身份不是时间）。
      // ts 只保留给时间显示；分叉仍只由 assistant 段提供（MENU_SCOPE 限 assistant，
      // 不在 user 条开第二入口——用户 2026-10-31 定案）。
      div.dataset.ts = ts ?? '';
      if (roundId) div.dataset.roundId = roundId;
      // 托管输入来源标签：气泡右上角（flex 行首 + align-self:flex-end），不参与正文排版。
      // 仅 hosted 渲染；用户输入与旧数据（undefined）零标记——不造「用户」第二语义。
      appendHostedOriginTag(div, originMeta);
      const body = document.createElement('div');
      body.className = 'msg-body';
      body.textContent = text;
      div.appendChild(body);
      if (att) renderAttachmentStrip(div, att);
      wrapper.appendChild(div);
      // 用户消息 hover 操作区：复制图标 + 时间戳
      // （引用此气泡按钮见下方 assistant 形态差异段；整条正文 = text，复用 applyQuote 出口）
      const actions = document.createElement('div');
      actions.className = 'msg-user-actions';
      const copyBtn = createIcon('copy', l10n.t('Copy message'), 'msg-copy-icon');
      copyBtn.addEventListener('click', () => copyText(text));
      actions.appendChild(copyBtn);
      // 微信心智（BUBBLE-QUOTE-1）：助手窗的用户气泡 hover 栏加「引用此气泡」整条按钮。
      // 仅 assistant 形态加，self 逐字不变；落点同右键引用出口 applyQuote，不另造引用逻辑。
      if (document.body.dataset.form === 'assistant') {
        const quoteBtn = createIcon('quote', l10n.t('Quote this message'), 'msg-quote-icon');
        quoteBtn.addEventListener('click', () => applyQuote(text));
        actions.appendChild(quoteBtn);
      }
      const t = fmtTime(ts);
      if (t) {
        const timeEl = document.createElement('span');
        timeEl.className = 'msg-time';
        timeEl.textContent = t;
        actions.appendChild(timeEl);
      }
      wrapper.appendChild(actions);
      messages.appendChild(wrapper);
      clampUserBubble(body, div);
      scrollToBottom(messages);
      emptyStateView.update();
      return wrapper;
    }
  }

  /**
   * 用户输入恒可见兜底（SSOT 单实现）：
   * 普通 user 气泡与 qa/supp 交互行渲染失败时共用——异常不静默（console.warn 取证，复现时
   * 浏览器 Console 即定位堆栈），且以最小文本块降级渲染保证用户输入不丢。
   *
   * @param text 输入全文
   * @param err  渲染异常（仅取证，不阻断降级渲染）
   */
  function ensureUserInputVisible(text: string, err: unknown): void {
    console.warn('[memora] 用户输入渲染失败（兜底降级）', err);
    const fallback = document.createElement('div');
    fallback.className = 'msg user msg-user-fallback';
    fallback.textContent = text;
    messages.appendChild(fallback);
  }

  /**
   * 续接骨架插入锚（连环 ask：单轮多 ask = 正常需求）
   *
   * 运行时同轮可多次 ask_user（连环确认）。resume 续接骨架（prepareFlowShell 建的空正文段）
   * 在用户下次回答提交时被 user(kind) 分支移除 → activeAssistantEl 悬空，需回退到
   * 「最后 .msg.assistant」再插。
   *
   * ASK-DOCK-1 后，轮内不再有挂在消息流的交互元素（提问卡固定在输入区上方），
   * 旧「沿兄弟链跳过 .ask-inline 找末位」的遍历随之退役——链上已没有可跳的交互元素。
   * 保留函数形态而非内联：连环 ask 的锚语义（新段渲染后 activeAssistantEl 自身即新锚）
   * 仍是这处唯一职责，后续若再出现轮内交互元素，只需改这一处。
   */
  function resolveInteractionAnchor(): HTMLElement | null {
    const all = messages.querySelectorAll<HTMLElement>('.msg.assistant');
    return (
      (activeAssistantEl && activeAssistantEl.isConnected ? activeAssistantEl : null) ??
      (all.length > 0 ? all[all.length - 1] : null)
    );
  }

  /** 运行时输入条目缓存（形态甲）：finalize 合并流重建 QA 的数据源（落盘分源、渲染合并投影） */
  interface RuntimeInteractiveInput {
    text: string;
    ts?: string;
    // 与内核 InteractiveInputKind 同值面（'unanswered' = 崩溃收场转化的「问了没答」行）
    kind: 'question-answer' | 'supplement' | 'timeout' | 'unanswered';
    roundId?: string;
    question?: string;
    options?: string[];
    /** 条目身份（去重键真源；ts 只作归位键）：运行时=协议 inputId，重放=内核
     *  RoundInteractiveInput.id；缺省退化按 ts 去重（单条无碍，同批共享 ts 会丢第 2..N 条） */
    id?: string;
  }
  /** 本轮运行时输入累积（新闭环重置）；finalize 由 renderRoundBlock 从合并流重建归位 */
  let runtimeInteractiveInputs: RuntimeInteractiveInput[] = [];
  /** 交互输入去重键（单点判据，渲染与统计全部消费点共用）：身份优先、缺省退化时间键。
   *  禁按 ts 单键——同批 N 条共享 ms 级 ts，第 2..N 条会被当双轨重复吃掉（ASK-MULTI-Q-1 真机实锤） */
  const qaDedupKey = (id: string | undefined, ts: string | undefined): string => id ?? ts ?? '';
  /** 骨架期交互行暂存：过程容器（flowEl/round-block）尚未建立时
   *  fallback 渲染的补充/回答行 —— 先落消息流尾保「用户输入恒可见」，待骨架建立后
   *  由 flushSkeletonPendingItems 迁移进过程容器，修复「补充选项卡贴输入框下方」
   *  的视觉错位（重启重放正常 = 重放路径容器已建，根因是运行时骨架期挂载点缺失）。 */
  let skeletonPendingItems: HTMLElement[] = [];

  /**
   * 折叠态「程序强制展开」的唯一裁决点（优先级：用户输入恒可见 > 用户意图闩）。
   *
   * 交互条目（补充/回答）归位进收起的任务项分组时强制展开——用户自己的输入被折叠
   * 隐藏 = 「发了没反应」类体验事故，可见性在此让意图闩（data-user-toggled）让位；
   * 除此之外一切程序默认值（工具行成功收起/失败展开等）一律让位意图闩（消费点 =
   * updateToolRowState）。**程序侧写 open 只允许三类：创建期默认值 / 轮块 running→finalize
   * 生命周期转换（rb.open = !finalize，一次性）/ 本点强制展开**，其余（尤其反复覆盖型
   * 状态写）必须让位意图闩。
   */
  function openForUserVisibility(el: HTMLElement): void {
    if (el.tagName === 'DETAILS' && el.classList.contains('round-block__plan-item')) {
      (el as HTMLDetailsElement).open = true;
    }
  }

  /**
   * 交互输入渲染（QA 回答 / 补充 / 超时未答）统一入口（形态甲）：
   * - 渲染为**过程条目行**（renderQaItem），按 ts 插入 process-flow / round-block 对应任务项分组
   *   （与 thought/tool 同源同序，统一时间键）；无过程容器（纯问答轮）降级消息流。
   * - 同步缓存 runtimeInteractiveInputs（finalize 合并流重建 QA 的数据源）。
   * - 异常兜底降级（ensureUserInputVisible）——交互输入即便渲染失败也恒可见。
   *
   * @param text 输入全文（timeout 时为超时通知文案，与内核落盘 content 同值）
   * @param ts 时间戳（排序键；缺失时兜底当前时刻）
   * @param kind 交互类型（question-answer=提问回答 / supplement=补充 / timeout=提问超时未答 /
   *        unanswered=「问了没答」：appendInterrupted 收场转化或 runResume 批次内跳过题）
   * @param roundId 所属轮（随 user(kind) 消息透传）
   * @param question 提问原文（qa/timeout/unanswered 携带时，条目上方渲染只读「问」回顾行）
   * @param options 候选选项（静态文本随回顾行展示）
   * @param inputId 条目身份（批内唯一去重键；缺省退化按 ts 去重，单条形态无碍）
   */
  function appendInteractiveInput(
    text: string,
    ts: string | undefined,
    kind: 'question-answer' | 'supplement' | 'timeout' | 'unanswered',
    roundId?: string,
    question?: string,
    options?: string[],
    inputId?: string,
  ): void {
    // 显示逻辑统一：supplement / question-answer / timeout / unanswered 同为
    // 「闭环内用户交互」（数据同构 interactiveInputs.kind），共用过程条目行形态，
    // 仅 tag 文案区分语义：补充 →「你补充」；回答 →「你答」；超时/中断未答 →「未回答」。
    //
    // 提问等待结束 ⇒ 先收起复答条（#askDock），避免「复答条 + 交互行」同屏残留。
    // 判据 = **该交互行是否终结了一次提问**：question-answer（已答）/ timeout（超时未答）/
    // unanswered（中断未答）都终结；supplement 是暂停态补充，不终结。
    // ⚠ 此前只判 `timeout`：`unanswered` 原只由崩溃恢复重放产生（那时屏上无卡），
    // ADR-044 后停止路径也在运行时产生它 ⇒ 强制中断后「提问框 + 三条未回答」同屏（真机实证）。
    if (kind !== 'supplement') {
      // 收起是幂等的：非作答期调用为 no-op（不触发 onFocusChange，不会误改占位文字）
      askDock.clear();
    }
    // 缓存（finalize 合并流重建 QA 的数据源；重放路径同源累积，最终态一致）
    runtimeInteractiveInputs.push({ text, ts, kind, roundId, question, options, id: inputId });

    // ASSISTANT-INPUT-BUBBLE-1（2026-11-22 真机）：助手形态（微信心智）里「用户说的话」
    // 只有一种形态 = 普通用户气泡。运行时补充 / 提问回答都是用户亲口输入，走 append('user')
    // 同一入口（含引用 / 复制 / 时间戳 / 轮归位），不再显示工作模式专属的「你补充」过程行。
    // 作用域只用既有形态真源 document.body.dataset.form；工作模式逐字保留过程行形态
    // （任务表内按 ts 归位、带 tag）。timeout / unanswered 是系统占位而非用户发言，
    // 不并入气泡——它们仍走下方过程行，避免把 [ASK_ABORTED] 冒充成用户说的话。
    // 重放与运行时共用本入口（buildReplayTimeline 各分支都调它），故历史补充也同形。
    const assistantForm = document.body.dataset.form === 'assistant';
    if (assistantForm && (kind === 'supplement' || kind === 'question-answer')) {
      const bubble = append('user', text, ts, roundId);
      if (inputId) bubble.dataset.inputId = inputId;
      return;
    }

    try {
      const item = qaRowView.renderQaItem(text, kind, question, options);
      const tsKey = ts ?? new Date().toISOString();
      item.dataset.ts = tsKey;
      if (inputId) item.dataset.inputId = inputId;
      // 目标容器：运行时 process-flow > 完成态/重放 round-block 详情区 > 降级消息流（纯问答轮无过程容器）。
      // 中断轮不走特例——收场轮统一收起（rb.open 单点判据），交互行随详情区留档、展开可回查，
      // 不靠换容器：容器一旦分叉，「这条数据属于哪」就变成对 DOM 连接态的运行时嗅探。
      // ASSISTANT-WECHAT-UX-1：助手形态（微信心智）把过程容器整段 CSS 收起，
      // 交互输入行（你的补充 / 你答）若挂进 .process-flow / .round-block__details
      // 就被连坐隐藏 = 用户以为「连续输入被吞」。形态是挂载常量，读 body[data-form]
      // 与 applyForm / getForm 同源；助手形态下挂载根置空 ⇒ 统一走下方消息流兜底
      // （上屏为可见的用户输入行，恢复 user-select 后可右键「引用回复」到输入区）。
      const flow = !assistantForm && flowEl?.isConnected ? flowEl : null;
      const rbDetails =
        !assistantForm && roundBlockEl?.isConnected
          ? roundBlockEl.querySelector('.round-block__details')
          : null;
      const root = (flow ?? rbDetails) as HTMLElement | null;
      if (root) {
        const { host } = cells.planItemContainerFor(root, currentEvents, tsKey);
        insertPlanItemInOrder(host, item, tsKey);
        // 归位宿主为任务项分组（details）时展开该分组：任务项分组默认收起，
        // 交互条目（补充/回答）被归位进收起分组内用户看不到——「任务表运行中输入补充内容不可见、
        // 结束后才见」即此因。插入即展开，保证用户输入恒可见（裁决点 = openForUserVisibility）。
        openForUserVisibility(host);
      } else {
        // 兜底：无过程容器（重放纯 QA 轮正文块未建 / 纯问答轮无过程 / 骨架期 meta 未到）落消息流。
        // 有 roundId 时打归属标记——正文块建立后经 assistant 分支的合并流重建清理回收（标记
        // 不跨重建存活，避免孤儿标记挂消息流）；否则条目散落「用户提问 ↔ 最终回答」之间且无搬运时机
        if (roundId) item.dataset.roundId = roundId;
        messages.appendChild(item);
        // 本轮容器已在（空事件中断轮：无过程折叠块，但有容器与底栏）⇒ 归位容器内、footer 之前。
        // 容器是本轮内容的边界：行落在容器外、底栏之下会被读成下一轮的内容。只在「同 roundId
        // 容器已在」时归位——绝不在此新建容器（ensureRoundGroup 的新建分支会连带长出空底栏）。
        // 归位即终位，不再进骨架期迁移队列（否则后续轮的容器会把它当「暂存条目」搬走）。
        if (roundId && roundGroupEl?.isConnected && roundGroupEl.dataset.roundId === roundId) {
          ensureRoundGroup(roundId, item);
        } else if (
          // ASSISTANT-WECHAT-UX-1：助手形态永不暂存——暂存的唯一目的就是「骨架建好后迁回
          // 过程容器」，而该容器在本形态被 CSS 收起，迁回 = 再次吞输入。条目留在消息流即终位。
          !assistantForm &&
          !flowEl?.isConnected &&
          !roundBlockEl?.isConnected
        ) {
          // 骨架期暂存：此刻 round-block/flowEl 尚未建立（meta 首 token 未到），
          // 条目只会落消息流尾——「补充选项卡贴输入框下方」的视觉错位即由此来。暂存引用，
          // 待 meta 骨架建立时由 flushSkeletonPendingItems 迁移进过程容器（重放路径容器已建，
          // 序号入 flow 不暂存，故重启重放正常）。DOM 已落消息流保「用户输入恒可见」，
          // 暂存仅作迁移引用，不重复持有 DOM。
          skeletonPendingItems.push(item);
        }
      }
    } catch (err) {
      // 交互行渲染兜底：异常不静默 + 文本降级，"用户输入恒可见"纪律统一
      ensureUserInputVisible(text, err);
    }
    scrollToBottom(messages);
    emptyStateView.update();
  }

  /**
   * 骨架期暂存条目迁移
   *
   * meta 骨架建立（prepareFlowShell 内 renderProcessFlow 后）调用：把 meta 到达前 fallback
   * 落消息流尾的交互行（skeletonPendingItems）按 ts 归位进过程容器——修正「补充选项卡直接
   * 显示在输入框下方」的骨架期挂载错位，同时保留「补充输入早于首 token」的排队语义
   * （不砍插话，只是搬到正确的容器）。
   *
   * 迁移目标与 appendInteractiveInput 正常路径同源（flow > round-block details），
   * 复用 planItemContainerFor + insertPlanItemInOrder 按 tsKey 排序插入，不破坏既有事件时序。
   * 容器仍不可用（纯 QA 轮始终无过程容器）时静默保持消息流现状——条目已渲染可见，
   * 迁移是增强不是必需，不影响「用户输入恒可见」纪律。
   */
  function flushSkeletonPendingItems(): void {
    if (skeletonPendingItems.length === 0) return;
    const flow = flowEl?.isConnected ? flowEl : null;
    const rbDetails = roundBlockEl?.isConnected
      ? roundBlockEl.querySelector('.round-block__details')
      : null;
    const root = (flow ?? rbDetails) as HTMLElement | null;
    if (!root) return; // 无过程容器：条目留在消息流（fallback 已保证可见）
    for (const item of skeletonPendingItems) {
      if (!item.isConnected) continue; // 防御：条目已被其他路径（如折叠清空）移除
      const tsKey = item.dataset.ts ?? new Date().toISOString();
      const { host } = cells.planItemContainerFor(root, currentEvents, tsKey);
      insertPlanItemInOrder(host, item, tsKey);
      // 归位进任务项分组（details）时展开该分组，保证用户输入恒可见（裁决点 = openForUserVisibility）
      openForUserVisibility(host);
    }
    skeletonPendingItems = [];
  }

  /**
   * 运行时输入条目行（形态甲）：question-answer / supplement / timeout 统一形态，
   * 对齐 thought/tool 过程行样式（非独立折叠块）。条目 = 提问回顾行（可选）+ 内容行，
   * 来源以 tag 区分（「你答 / 你补充 / 未回答」）。textContent 构建防注入。
   *
   * @param text 输入全文
   * @param kind 交互类型
   * @param question 提问原文（qa/timeout 携带时渲染「问」回顾行）
   * @param options 候选选项（随回顾行展示）
   */
  /**
   * 同轮判定：是否有 roundId 且与上一 assistant 段同轮（同一问答闭环归位判定）
   *
   * 续接**视觉**已整体退役（is-continued / 「↻ 续接」chip 全剪，见 append 注释）；
   * 本判定仅剩**结构归位**用途——chunk 到达时判骨架所属容器：
   * 同轮 → 骨架留在原 .round-group；新轮 → 建新容器（L3666 骨架归位分支）
   *
   * @param roundId 待判 roundId（chunk/消息携带；undefined 一律非同轮）
   */
  function isSameRoundContinue(roundId: string | undefined): boolean {
    return !!roundId && roundId === lastAssistantRoundId;
  }

  /**
   * 问答闭环容器：把 AI 段归位到所属 .round-group
   *
   * 同 roundId 的所有 assistant 段收进同一容器（视觉一体 + 操作整体），
   * 四路归位共用：append（重放/一次性）、beginStreaming（运行时首块）、
   * chunk 骨架复用、prepareFlowShell 骨架随 chunk 归位。无 roundId 时不建容器
   * （骨架/异常兜底直接留消息流）。
   *
   * @param roundId 该段 turn ID；无则不入容器
   * @param el      待归位的 assistant 块（如已在消息流，则搬迁进容器）
   * @param pending 是否内容未定稿（流式创建传 true，回放/一次性传 false；
   *                仅新容器首次创建时生效——已有容器的 footer 幂等跳过）
   * @returns 容器元素或 null
   */
  function ensureRoundGroup(
    roundId: string | undefined,
    el: HTMLElement,
    pending = false,
  ): HTMLElement | null {
    if (!roundId) return null;
    if (roundGroupEl?.isConnected && roundGroupEl.dataset.roundId === roundId) {
      // 段必须插在容器 footer 之前（footer 恒居容器底部；直接 appendChild 会把段放进 footer 之后）
      if (el.parentNode !== roundGroupEl) {
        const foot = roundGroupEl.querySelector('.round-group__footer');
        if (foot && foot.parentNode === roundGroupEl) roundGroupEl.insertBefore(el, foot);
        else roundGroupEl.appendChild(el);
      }
      return roundGroupEl;
    }
    const g = document.createElement('div');
    g.className = 'round-group';
    g.dataset.roundId = roundId;
    el.before(g);
    g.appendChild(el);
    buildRoundGroupFooter({
      group: g,
      pending,
      locked: sessionControlsLocked,
      // 形态是挂载常量（body[data-form] 由 buildHtml 写死）；ASSISTANT-WECHAT-UX-1：
      // 助手形态底栏只留复制（2026-12-21 用户明确拍板：失败轮也不加重发按钮），
      // self 形态逐字走全集。
      form: document.body.dataset.form === 'assistant' ? 'assistant' : 'self',
      post: (m) => vscode.postMessage(m),
      // BUBBLE-QUOTE-1：底栏「引用此回答」与用户气泡「引用此气泡」共用 applyQuote 出口
      quote: applyQuote,
    });
    roundGroupEl = g;
    return g;
  }

  /**
   * 提问区（ASK-DOCK-2 同体卡）：题面 / 选项 / 逐题草稿收口于 askDockView，
   * 本文件只注入卡片槽、等待态光标、预填与提交/跳过动作、作答态回流（composer 呈现层消费）。
   *
   * 与 ASK-DOCK-1 的差异：提问面不再是输入区上方的独立条，而是 `#inputWrap` 内部的首段；
   * 提交手势只剩输入框发送键（卡内不再有「提交回答」按钮），点选项只把标签预填进输入框。
   */
  const askDock = createAskDockView({
    document,
    root: askDockEl as HTMLElement,
    markWaitingInput: () => setActiveSheetStatus('waiting-input'),
    onSubmit: commitAskAnswers,
    // 退场出口：题干右侧的 ×（tooltip 明写「跳过并停止本轮」）
    onSkip: () => vscode.postMessage({ type: 'stop' }),
    // 预填：点选项 / 换题还原草稿都走这里——输入框是答案的唯一书写面
    onPrefill: (text) => {
      input.value = text;
      autoResize();
      composer.syncInput();
      reportComposerState();
      syncPickedMark();
    },
    // 点选项后的手感交接：焦点与光标落回输入框末尾，回车才落到发送键（单一手势不被打断）
    focusInput: () => {
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(end, end);
    },
    onFocusChange: (state) => applyAskComposerState(state),
  });

  /**
   * 作答态 → 输入区（composer 呈现层单点）
   *
   * 「输入框 = 当前题的作答代理」的**全部**表现都在这里：只读/字数上限/占位文字/按钮语义
   * 由 composerStateView 施加，本函数不碰 DOM——否则同一份作答态会分裂成两处写。
   */
  function applyAskComposerState(state: AskFocusState | null): void {
    composer.setAskFocus(state);
    // 作答态进出都要重算「框里这段字是不是选的」——退出时若不清，普通打字会带着引用色
    syncPickedMark();
  }

  /**
   * 「这段字来自选项」的可见标记（纯视觉，答案真源仍是输入框文本）
   *
   * 判据由 askDockView 单点给出（草稿逐字等于某条选项），本函数只负责把 class 贴到输入框上：
   * 点完选项立刻看见「已选定第 N 条」，手打一个字它就变回正常文字色——用户不需要猜
   * 「框里怎么冒出一段陌生的字」。
   */
  function syncPickedMark(): void {
    input.classList.toggle('is-picked', askDock.isPicked());
  }

  /**
   * 提交多问答聚合回答（ask 提交唯一入口——单/多问统一走数组）
   *
   * 只有复答条一个调用方，置位语义单一（armAskResumeAnchor，SSOT）：
   * answers 与提问按序一对一，内核 answerQuestion(answers[]) 逐条回填 tool result。
   *
   * @param answers 用户回答数组（按提问顺序）
   */
  function commitAskAnswers(answers: string[]): void {
    armAskResumeAnchor();
    // answer 意图恒带 answers 数组（单问=单元素），宿主 waiting(ask) 相位 answerInput 消费
    vscode.postMessage({ type: 'input', kind: 'answer', answers });
  }

  /**
   * ask 回答提交共用置位（SSOT）：resumePending + 原位续写锚
   *
   * 置 resumePending：提问后的 resume 新 runFlow meta 将识别为「同闭环续跑」，保留
   * currentEvents 与 round-block 锚点（折叠留在闭环首块，不在续接块复制）。
   * 原位续写锚对称于 paused 消息的 pausedAssistantEl 置位（单一续写锚语义，两路径同构）——
   * 否则 resume meta 落入 resumePending 分支会新建块，与当前块同 round 并存（复制条 + 锚点悬空）。
   */
  function armAskResumeAnchor(): void {
    resumePending = true;
    if (activeAssistantEl && activeAssistantEl.isConnected) {
      pausedAssistantEl = activeAssistantEl;
    }
  }

  /**
   * 构建 AI 消息骨架（label + body）
   *
   * assistant 一次性消息与流式消息共用骨架，差异仅在 body 内容（markdown 渲染 vs
   * 纯文本 + 光标）。操作行已收口容器底栏（ACTIONS-SSOT-1：段级 footer 退役）——
   * 复制 / 重新生成 / 分叉 / 删除只存在于 `.round-group__footer`，本函数不再建段级操作行。
   *
   * @param div 已创建的空 .msg.assistant 元素
   * @param ts 消息时间戳
   * @param roundId 本轮问答闭环 ID（容器归位 / 分叉锚回填用）
   * @returns body 元素
   */
  function buildAssistantShell(div: HTMLElement, ts?: string, roundId?: string): HTMLElement {
    // 顶部身份标签（极简风格）：[小圆点]角色名[·]模型名
    const label = document.createElement('div');
    label.className = 'msg-ai-label';
    // 「↻ 续接」chip 随 is-continued 视觉整体退役（见 append 注释），身份标签直连
    // 角色名：优先级 = 本轮身份（meta）→ 会话级角色（chat_role_pack），品牌色 + 小圆点
    const roleName = currentRoundMeta?.role || currentRoleName || 'AI';
    const roleEl = document.createElement('span');
    roleEl.className = 'msg-ai-label__role';
    roleEl.textContent = roleName;
    label.appendChild(roleEl);
    // 模型名：灰色小字（可选），优先级 = 本轮身份（meta）→ 会话级模型
    const modelName = currentRoundMeta?.llm || currentModelName;
    if (modelName) {
      const modelEl = document.createElement('span');
      modelEl.className = 'msg-ai-label__model';
      modelEl.textContent = modelName;
      label.appendChild(modelEl);
    }
    div.appendChild(label);
    // 报告正文：label 之后、容器底栏之前（任务过程折叠区由 ensureRoundBlock 挂在 label 与 body 之间，
    // 形成「任务过程在上 · 报告在下」；body 单一连续，不被工具切碎）
    const body = document.createElement('div');
    body.className = 'msg-body';
    div.appendChild(body);
    // 记录消息 timestamp / roundId：容器底栏经 roundFooterView.roundActionCtx 单点读取
    // （轮级动作锚 = roundId；首段 ts 只喂时间戳显示）
    div.dataset.ts = ts ?? '';
    div.dataset.roundId = roundId ?? '';
    return body;
  }

  // ─── 光标状态机（UI-BLOCK-ICON 批次二，方案-过程块视觉辨识-20261001.md §三定案 B）───
  // 双属性两条通道（2026-10-19 SSOT 收敛）：运行/挂起态写 data-status、终态写 data-terminus，
  // 单一语义互不覆盖。文案与样式全由 CSS 承载——
  // 挂容器上不受增量 markdown 重渲染影响（🔴 禁真实 span，会被增量渲染吃掉）。载体契约：
  // 运行态挂 .msg-body；终态有正文轮挂 .msg-body、中断轮（半截正文已删）挂宿主块（运行时
  // .msg.assistant / 重放 .is-interrupted-host）；消费方泛匹配属性，不得只查 .msg-body。

  // 挂起：软暂停/用户暂停（半截正文静态展示）

  // 终态三档均收口底栏（TERMINUS-SSOT-1，2026-10-31：error 分支退役终态写入，
  // done 携 roundStatus 投影盘面收场；detail 通道零写入退役）

  /** 活动正文块运行态写入（实时流路径统一入口：activeAssistantEl 为正文块 SSOT） */
  function setActiveSheetStatus(status: CursorStatus | null): void {
    setCursorStatus(activeAssistantEl?.querySelector<HTMLElement>(':scope .msg-body'), status);
  }

  /**
   * 运行态推导（单一入口）：优先级固定 = 工具在途 > 思考相位 > 默认回答。
   * 判定源与过程渲染同源（DOM 单查询，无第二套状态轨道）：
   * 工具在途 = 活动容器内 .is-tool-running 行 / 相位行 --tool 形态（正在执行：xxx）；
   * 思考相位 = 相位行非工具形态（.process-flow__phase，renderProcessFlow 单条维护）。
   * 挂起/终态不走此函数（paused/ask/done/error 事件分支直接设置）；
   * 仅流式中调用（streamingActive guard 由调用方保证），重放路径显式落终态。
   */
  function syncRunningCursor(): void {
    const body = activeAssistantEl?.querySelector<HTMLElement>(':scope .msg-body');
    if (!body) return;
    const scope = body.closest('.round-group') ?? messages;
    if (scope.querySelector('.round-block__tool.is-tool-running, .process-flow__phase--tool')) {
      setCursorStatus(body, 'running-tool');
      return;
    }
    if (scope.querySelector('.process-flow__phase')) {
      setCursorStatus(body, 'thinking');
      return;
    }
    setCursorStatus(body, 'answering');
  }

  /**
   * 开始一轮流式：创建新的 assistant 消息（纯文本 body + 默认回答态光标），并置流式状态
   *
   * 首个 chunk 到达时调用（streamingActive 为 false 时）。流式期间按 markdown 增量
   * 渲染（节流）+ 八态光标；流结束后由 finalizeStreaming 收敛（清光标态 + 代码块增强）。
   *
   * @param ts 本轮流式第一条 chunk 的时间戳
   * @param roundId turn roundId（chunk 携带；供 D3 同环续接判定与骨架 roundId 回填）
   */
  function beginStreaming(ts?: string, roundId?: string): void {
    renderDateDivider(ts);
    const div = document.createElement('div');
    div.className = 'msg assistant';
    // 同轮续接视觉已整体退役（见 append 注释），此处不标记 is-continued
    if (roundId) lastAssistantRoundId = roundId;
    const body = buildAssistantShell(div, ts, roundId);
    activeAssistantEl = div;
    streamBodyRendered = false;
    messages.appendChild(div);
    // 流式开启即默认回答态（后续工具/思考事件经 renderProcessFlow → syncRunningCursor 修正）；
    // 须在 append 后写入（setCursorStatus 的 isConnected guard 要求载体已入树）
    setCursorStatus(body, 'answering');
    // 容器化：运行时首块归位到所属 .round-group（chunk 携带 turn roundId）
    // 流式未定稿 → 容器 footer 初始隐藏（pending=true），done/interrupted 后 finalizeStreaming 展示
    ensureRoundGroup(roundId, div, true);
    // 挂载运行时过程平铺容器（meta 已先到）：过程按任务项时序平铺（无大折叠壳）
    renderProcessFlow(currentEvents);
    scrollToBottom(messages);
    emptyStateView.update();
  }

  // ─── 流式增量 Markdown 渲染（吸收养分：对齐 TraeWork 对话流实时格式化） ───
  // 首 chunk 立即渲染（TTFT 即时反馈），后续节流重渲染（避免每 chunk 全量重绘 O(n²)）。
  // 半截子补全由 renderMarkdown 内部 fixIncompleteMarkdown 承担（代码围栏/粗体闭合），
  // 故流式期间列表/代码块实时成形，用户不再看到 **、``` 等原始记号。

  /** 流式节流重渲染间隔：>1 帧，平衡「实时感」与「重绘成本」 */
  const STREAM_RENDER_INTERVAL_MS = 150;
  /** 流式重渲染节流定时器句柄 */
  let streamRenderTimer: ReturnType<typeof setTimeout> | undefined;
  /** 本轮是否已渲染过 body（首个 chunk 立即渲染的标志） */
  let streamBodyRendered = false;

  /**
   * 把当前累积的流式原文渲染为 Markdown（消毒后安全）。
   *
   * 单容器结构：正文 = 该轮唯一 .msg-body（报告正文），整段实时增量渲染，不被工具事件切碎。
   */
  function renderStreamBody(): void {
    if (!streamingActive || !activeAssistantEl || !activeAssistantEl.isConnected) return;
    const body = activeAssistantEl.querySelector(':scope .msg-body') as HTMLElement | null;
    if (!body) return;
    body.innerHTML = renderMarkdown(streamingRaw, sanitize);
    streamBodyRendered = true;
  }

  /** 调度流式重渲染（节流：已有挂起任务则跳过，避免频繁重绘） */
  function scheduleStreamRender(): void {
    if (streamRenderTimer) return;
    streamRenderTimer = setTimeout(() => {
      streamRenderTimer = undefined;
      renderStreamBody();
    }, STREAM_RENDER_INTERVAL_MS);
  }

  /**
   * 流式结束：收敛渲染 Markdown + 清光标态 + 代码块增强 + 更新复制源
   *
   * done / interrupted 消息统一调用（幂等：无流式时 no-op）。流式期间已按节流增量渲染，
   * 此处做最终收敛：清定时器 + 终渲染 + 清光标态（终态「已完成」由 done 分支随后设置，
   * 中断轮正文块整块移除无需态）+ 代码块增强；复制按钮的原始文本源同步更新为完整流式文本。
   */
  function finalizeStreaming(): void {
    // ① 段级 footer 已退役（ACTIONS-SSOT-1）：定稿显形由 settleRoundFooter 单点承载
    // （容器底栏 + roundId 锚），此处不再触碰任何操作行
    const el = activeAssistantEl;
    // ② 流式专属清理（guard 保护：非流式状态下这些动作不该执行）
    if (!streamingActive || !el || !el.isConnected) return;
    if (streamRenderTimer) {
      clearTimeout(streamRenderTimer);
      streamRenderTimer = undefined;
    }
    // 单容器结构：正文 = 该轮唯一 .msg-body（报告正文），收尾一次终渲染 + 清光标态 + 代码块增强
    const body = el.querySelector(':scope .msg-body') as HTMLElement | null;
    if (body) {
      setCursorStatus(body, null);
      body.innerHTML = renderMarkdown(streamingRaw, sanitize);
      codeBlockEnhancer.enhance(body);
    }
    // 复制源更新为完整原始文本（.msg.dataset.rawText 供复制按钮读取）
    el.dataset.rawText = streamingRaw;
    streamingActive = false;
    streamingRaw = '';
    streamBodyRendered = false;
    // 定稿终渲染会增高（代码块增强给每个 <pre> 补一行 header）⇒ 收尾补一次吸底，
    // 把视野对齐到定稿后的底部。是否真滚由 helpers/scrollToBottom 的吸底标记裁决——
    // 用户上滚阅读历史时静默，不被拽走。
    scrollToBottom(messages);
  }

  /**
   * 本轮问答闭环结束后回填 roundId（fork 按钮数据锚点）。
   *
   * 流式创建时 roundId 未知 → 按钮初始禁用；host 在 done / interrupted 消息上携带本轮 roundId，
   * 此处只回填 dataset.roundId（disabled 状态由 updateSessionControlsLock 统一管理——
   * SSOT：全局锁根据 sessionControlsLocked + dataset.roundId 存在与否判定，commitRoundId 不越权）。
   * 分叉按钮点击读 dataset（SSOT 单一读取点），回填即生效。
   */
  function commitRoundId(roundId?: string): void {
    if (!roundId || !activeAssistantEl) return;
    activeAssistantEl.dataset.roundId = roundId;
    // 形态甲：QA 条目在过程容器（process-flow / round-block）内，天然归属本轮
    // assistant 块，无需消息流扫描回填（旧 .msg-qa 消息流体系已删）。
    // 回填后立即让全局锁重新评估 disabled 状态（commitRoundId 不直接设 disabled，
    // 统一走 updateSessionControlsLock 的「locked || !dataset.roundId」判定）
    updateSessionControlsLock(sessionControlsLocked);
  }

  /** 链路上 done/interrupted 共用收尾：收起任务过程折叠区（已完成态）+ 关流式光标。
   *  形态甲：finalize 全量重建（合并流含运行时输入）+ 移除运行时平铺容器——
   *  QA 已由 renderRoundBlock 从合并流归位到对应任务项分组，无需再搬运（foldPending 已删）。
   *  evidence 随收场消息透传（done/interrupted 各带一轮证据）：重建时补渲 web_search 归因
   *  三件套——运行时证据轨不进 processEvents，故必须由收场消息补入（缺口补齐）。
   *  changedFiles 同 evidence：收场消息携带的盘面快照，画在正文底部（只读）。 */
  function finalizeRound(evidence?: RoundView['evidence'], changedFiles?: string[]): void {
    // renderRoundBlock 曾在 plan_item_boundary 嵌套场景抛 NotFoundError，导致后续
    // 「移除 flowEl / 收敛 QA / 关流式光标」全部不执行（过程不折叠 + 光标不消失，且异常在事件
    // 监听器内被静默吞掉）。收口三步放 finally：即便渲染失败，流式态也必收敛（不再带伤共存）。
    // 异常本身继续向上抛（由 onMessage 兜底 console.error 观测）——兜底观测，不掩盖根因。
    try {
      // 命中明细随收场一起回填：finalize 会全量重建工具行（运行时增量挂的 DOM 被丢弃），
      // 交实时模型比证据更新（含本轮删除反馈）；同一 toolCallId 实时缺位时渲染器回退证据副本。
      renderRoundBlock(
        currentEvents,
        true,
        runtimeInteractiveInputs,
        evidence,
        currentMemoryHitsByCall,
      );
      // 每轮文件改动清单：正文底部、折叠块之外（折叠块默认收起，放进去等于看不见）
      renderRoundChangedFiles(document, activeAssistantEl, changedFiles, openToolFile);
    } finally {
      flowEl?.remove();
      flowEl = null;
      finalizeStreaming();
    }
  }

  /** 最近一次新闭环用户输入时间戳（**仅**底栏时间显示回填源；'user' 无 kind 分支记录，追问/回放同源） */
  let lastUserTs: string | undefined;

  /**
   * 回填容器首段的 dataset.ts（done/interrupted 后调用，与 commitRoundId 同族对齐）。
   *
   * 运行时流式轮的容器首段（骨架转正块）dataset.ts 恒空 → 底栏时间戳缺失。回填值 = 本轮
   * 用户输入 ts。**本值只喂 `roundFooterView` 的 fmtTime 显示**：轮级动作（删除 / 重发 /
   * 分叉）锚是 roundId，回填与否都不改可用性（DELETE-ANCHOR-1 后 ts 已退出锚点域）。
   * 只回填数据不改 disabled，统一走 updateSessionControlsLock 的既有判定（SSOT）。
   */
  function commitTurnTs(): void {
    if (!lastUserTs) return;
    const container = activeAssistantEl?.closest<HTMLElement>('.round-group');
    const firstSeg =
      (container ? container.querySelector<HTMLElement>('.msg.assistant') : null) ??
      activeAssistantEl;
    if (firstSeg && !firstSeg.dataset.ts) firstSeg.dataset.ts = lastUserTs;
    updateSessionControlsLock(sessionControlsLocked);
  }

  /**
   * 终态容器 footer 显形（done/interrupted 的唯一收口点）
   *
   * 显形真源 = 终态消息到达，锚 = 终态消息携带的 roundId——不依赖 activeAssistantEl
   * 连通性。旧路径由 finalizeStreaming 顺带移除容器 footer 的 is-pending，前提是正文块
   * 已入容器：中断发生在首 chunk 前（骨架未归位）时 closest('.round-group') 命中 null，
   * 显形信号丢失 → 中断轮只剩停止行、无「复制整链/分叉/删除 + 时间戳」底部栏。
   *
   * - 容器已建（正文流中的 done/中断）：显形与时间戳补建一次交给
   *   `roundFooterView.settleRoundGroupFooter`（同一 `roundActionCtx` 读锚；运行时建栏时
   *   首段 dataset.ts 恒空 → 时间戳从未创建，重放路径无此问题）。
   * - 容器未建（早相位中断）：hostEl 作首段建容器（pending=false 直接显形，与重放
   *   renderInterruptedRound 同构）；hostEl 回填 roundId（骨架期无 roundId，由终态消息补）。
   * - roundId 缺失 / 无载体可挂：诚实降级不建栏——无身份锚的删除/分叉按钮是死的，
   *   不猜不伪造。
   *
   * 调用顺序契约：须在 commitTurnTs 之后（时间戳补建读首段 dataset.ts，先回填再建栏）。
   */
  function settleRoundFooter(roundId: string | undefined, hostEl: HTMLElement | null): void {
    if (!roundId) return;
    // 属性比对而非选择器直拼（roundId 进 CSS 选择器需转义；循环量级 = 可视轮数，可接受）
    const existing = Array.from(messages.querySelectorAll<HTMLElement>('.round-group')).find(
      (g) => g.dataset.roundId === roundId,
    );
    if (existing) {
      // 显形 + 时间戳补建 = roundFooterView.settleRoundGroupFooter 单点（同一 roundActionCtx 读锚）
      settleRoundGroupFooter(existing);
      return;
    }
    if (hostEl?.isConnected) {
      hostEl.dataset.roundId = roundId;
      ensureRoundGroup(roundId, hostEl, false);
    }
  }

  /**
   * 终态 footer 显形 + 其前置 commitTurnTs 收口为单操作
   *
   * commitTurnTs 回填首段 dataset.ts，**仅供底栏时间戳显示**（`roundFooterView` 经
   * `roundActionCtx().startedAt` 读取）；轮级动作可用性只看 roundId，与本值无关。
   * 收口价值在于：对任意「终态」路径保证时间戳随 footer 显形恒有值，消除调用方需记的隐式
   * 顺序，防未来某路径（如早相位中断/暂停续跑）未在建栏前回填 ds 导致时间戳缺失。
   * 属防御性收口，非修复当前已复现 bug（与「单一操作自持其前置不变量」同源）。
   *
   * @see settleRoundFooter 具体显形逻辑
   * @see roundFooterView.roundActionCtx 轮级动作锚点（首段 ts / 容器 roundId）的单一读取点
   */
  function settleRoundWithFooter(roundId: string | undefined, hostEl: HTMLElement | null): void {
    commitTurnTs();
    settleRoundFooter(roundId, hostEl);
  }

  // ── 活动状态区（三合一：P0 错误 / P1 低扰 / P2 指标）已整体外置：活动条/时间线/未读位
  // 收口于 activityDrawerView（HOST-SPLIT-1 chatView 第 4 刀，容器创建见 StatusDock 区块头部）──

  /**
   * 正文首行截断（「已沉淀」提示用）：取首行去空白，超长省略号收尾。
   * 内核 truncate 定案「宿主零消费，不挂公共面」→ 本地私有实现，不 import。
   *
   * @param text 记忆正文（可缺省：老内核 / 历史轮无 content 字段）
   * @param max 最大字符数
   * @returns 截断后的单行文本；无正文返回空串（调用方回退 name / 通用文案）
   */
  function firstLine(text: string | undefined, max: number): string {
    if (!text) return '';
    const line = text.split('\n', 1)[0].trim();
    return line.length > max ? line.slice(0, max - 1) + '…' : line;
  }

  /**
   * 记忆命中兜底行（HOST-S3-1 落位的**降级路径**）：当前轮「本轮参考了 N 条记忆」。
   *
   * 出场条件仅两种：`memory_hits` 缺 toolCallId（老内核 / 测试直调），或配对目标工具行
   * 尚未进 DOM（时序竞态）。有配对键且行就绪的命中走 toolRowView.attachMemoryHits——
   * 两者数据源分离（byCall Map / 本函数读的兜底 Map），同一批命中不会两处同现。
   * 落位 = 当前 assistant 块内正文（.msg-body）之前；聚合更新复用同一元素
   * （isConnected 守卫防翻列表重建后孤儿引用重复插入）。
   */
  function renderMemoryHits(): void {
    const host = activeAssistantEl;
    // 无宿主块 / 聚合为空 → 摘除（新轮清缓存后的兜底，防上一轮行残留引用）
    if (!host || currentMemoryHits.size === 0) {
      memoryHitsEl?.remove();
      memoryHitsEl = null;
      return;
    }
    let el = memoryHitsEl;
    // 首挂或引用失效（块被翻列表重建）→ 新建并挂到正文之前
    if (!el || !el.isConnected) {
      el = document.createElement('details');
      el.className = 'memory-hits';
      const summary = document.createElement('summary');
      summary.className = 'memory-hits__summary';
      const icon = document.createElement('span');
      icon.className = 'memory-hits__icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = getIconSvg('history', 12, 12); // 静态 SVG，无外部输入
      summary.appendChild(icon);
      const label = document.createElement('span');
      label.className = 'memory-hits__label';
      summary.appendChild(label);
      const list = document.createElement('div');
      list.className = 'memory-hits__list';
      el.appendChild(summary);
      el.appendChild(list);
      insertBeforeBody(host, el);
      memoryHitsEl = el;
    }
    // summary 文案（N = 聚合去重后条数，textContent 防注入）
    const label = el.querySelector<HTMLElement>('.memory-hits__label');
    if (label) {
      label.textContent = l10n.t(
        'Referenced {0} memories this round',
        String(currentMemoryHits.size),
      );
    }
    // 列表全量重建（事件量小，简单确定性——与 sectionOf 全量重建同构）
    const list = el.querySelector<HTMLElement>('.memory-hits__list');
    if (!list) return;
    list.textContent = '';
    for (const item of memoryHitsBlock.buildItems(currentMemoryHits)) list.appendChild(item);
  }

  // 指标信号（metricsSignalOf）与指标渲染（renderMetrics）随活动抽屉域外置
  // （HOST-SPLIT-1 chatView 第 4 刀，容器 activityDrawerView，创建见 StatusDock 区块头部）

  // ── 上下文占用域（圆环/构成条/明细）：渲染与防误清零状态收口于 contextOccupancyView
  // （HOST-SPLIT-1 chatView 第 3 刀）；防误清零判据与类型同源取型说明见该模块头 ──
  const occupancyView = createContextOccupancyView({ document });

  /**
   * 新问答闭环锚点复位（运行时 user 无 kind 分支 + 重放 renderReplayRound 共用）
   *
   * 重置同环判定 / 续跑期待 / 输入累积与骨架暂存 / round-block 与 assistant 锚点，防止跨轮挂载串位。
   */
  function resetForNewClosedLoop(): void {
    lastAssistantRoundId = undefined;
    resumePending = false;
    runtimeInteractiveInputs = []; // 新闭环：运行时输入累积重置（形态甲）
    skeletonPendingItems = []; // 新闭环：骨架期暂存重置
    roundBlockEl = null;
    roundBlockHostEl = null;
    flowEl = null; // 新闭环：运行时平铺容器引用失效
    roundGroupEl = null; // 容器化：新闭环容器另行创建
    // 解除旧轮 assistant 块锚定（防跨轮挂载串位）：新闭环后 activeAssistantEl
    // 仍指向上一轮首块，重放首块正文创建前会以它为挂载目标导致折叠区错位；置 null 待建立时重锚。
    activeAssistantEl = null;
    // 清暂停续写锚：残留会让下一轮 meta 误判 pausedResume 原位续写
    pausedAssistantEl = null;
    // 命中聚合复位（HOST-S3-1 复位完整性）：与各复位对称——meta 新轮分支虽也会清，
    // 但复位函数不得依赖「每 turn 必经 meta」这一当前时序不变量兜底（防止未来不经 meta
    // 的复位路径漏清跨会话残留）。byCall / 兜底两份模型同点清（任漏一处 = 跨轮串味）
    currentMemoryHitsByCall.clear();
    currentMemoryHits.clear();
    memoryHitsEl = null;
  }

  /**
   * 清空消息区与全部渲染状态（clear_ok + 重放渲染 renderReplayFromRounds 复用）
   *
   * 不替换 messages 全部子节点（保留 #emptyState 占位）；空态/占位刷新由调用方 emptyStateView.update 负责。
   */
  function resetChatView(): void {
    // 会话复位后，上一会话 / 上一视图代的润色结果只能丢弃，不能回填新输入框。
    activePolishRequestId = undefined;
    if (polishBtn) {
      polishBtn.classList.remove('loading');
      polishBtn.removeAttribute('aria-busy');
    }
    // 清空消息区须同时清 .msg、.msg-wrapper（用户消息外层壳）、.round-block、.date-divider、
    // .followup、.interrupt-divider（行内打断切分条，与 .msg 平级）、.round-group、
    // .process-flow（中断轮重放孤儿平铺容器）——漏清 .msg-wrapper 会在切换/新建会话后残留空壳块。
    // 复答条不在此列（#askDock 已固定到输入区，不随消息流清空，随会话复位单独 clear）。
    messages
      .querySelectorAll(
        '.msg, .msg-wrapper, .round-block, .date-divider, .followup, .interrupt-divider, .round-group, .process-flow',
      )
      .forEach((el) => el.remove());
    // 盖章会话卡随消息流清空（DISPATCH-CARD-INLINE-1）：卡插在 #messages 内，
    // 不在上面选择器中 ⇒ 显式撤掉，防重放投影前短暂闪现旧卡（与 renderDispatchCards 幂等双保险）
    removeDispatchCards(messages);
    // H4：清空/切换会话时移除任务看板（global + inline 双轨 + 缓存，避免旧计划残留污染新会话）
    planBar.removeAll();
    // 引用回复快照（COPY-2 形态优化）随会话语境清：引用挂在对话上，不跨清空/切换残留
    //（同 planBar.removeAll 的跨会话残留清理范式）；重绘 chip 行同步显隐
    quoteDraft.clear();
    renderAttachmentRow();
    // 复答条不在 #messages 内（固定贴输入区上方），消息清空不会带走它；必须随会话复位收起，
    // 否则旧轮问题会跨会话提交。新会话若仍有 pending ask，重放后会经 renderAskPhase 重渲染。
    askDock.clear();
    // 流式锚点失效：清空/重放后由下次 append 重建（排雷 P0-1）
    activeAssistantEl = null;
    pausedAssistantEl = null;
    // 命中聚合复位（HOST-S3-1 复位完整性）：切换/清空会话时旧轮命中不得跨会话残留
    //（DOM 行随 messages 清空已摘，此处清数据侧聚合 + 引用，与 resetForNewClosedLoop 对称）
    currentMemoryHitsByCall.clear();
    currentMemoryHits.clear();
    memoryHitsEl = null;
    // 流式状态复位：清空后不再累积/渲染半截流（下次 chunk 会 beginStreaming 重建）
    streamingActive = false;
    streamingRaw = '';
    if (streamRenderTimer) {
      clearTimeout(streamRenderTimer);
      streamRenderTimer = undefined;
    }
    streamBodyRendered = false;
    // 过程事件状态复位：归档兜底定时器清除 + round-block 引用失效 + 骨架清除 + 本轮缓冲清空
    clearArchivingFallback();
    roundBlockEl = null;
    roundBlockHostEl = null;
    flowEl = null;
    flowShellEl = null;
    currentEvents = [];
    // 续接状态复位：清空/切换会话后上一轮的 roundId/续跑期待/容器不再生效（防跨会话误判）
    lastAssistantRoundId = undefined;
    resumePending = false;
    // 视图复位 = 队列投影清空（新会话无插话排队，防残留长度误拦 sendMessage 预检）
    statusBars.reset(); // 待发送投影缓冲随视图复位清空（防跨会话残留误拦 sendMessage 预检）
    statusBars.updateQueuedInputs([], false); // 默认档排队区同样撤出（空数组 → dock 裁决隐藏）
    canSupplement = false; // 视图级布尔同属旧会话，随复位归零；下一帧 turn_update 重新下发
    // 注入挂载与本轮回执一并复位（HOST-CTX-4 ③）：清空 / 切会话后旧的注入 chip 与本轮
    // 注入量都是上一会话的残留，留着会把「本轮注入 N」按到新会话第一轮头上。
    currentInjections = [];
    currentSessionRefs = [];
    activeFileTokens = undefined;
    pendingActiveFileTokens = undefined;
    attachmentRowView.hideInjectionReceipt();
    renderAttachmentRow();
    // 丢弃缓冲同步清空：跨会话残留会让新会话首帧消费条目被误吞（不上屏 = 内容蒸发）
    // 丢弃缓冲随 statusBars.reset() 一并清空（见上行；原 _pendingDiscardedBuffer = []）
    roundGroupEl = null;
    lastShownDate = undefined;
    // 视图复位 = 吸底标记复位：新会话默认从底部看起。容器清空时高度塌缩未必派发
    // scroll 事件（用户已停在顶部时 scrollTop 无变化），吸底标记只由滚动事件更新，
    // 故此处显式复位，避免上轮的上滚状态残留到新会话首条长回答。
    forceScrollToBottom(messages);
  }

  /**
   * 单轮重放渲染：由 RoundView 重建该轮 DOM（用户输入 → 过程事件整批 → 中间段 → 最终回答）
   *
   * 复用既有 append / renderRoundBlock / renderInterruptedRound / appendInteractiveInput，
   * 重放与运行时共用同一渲染函数；两路轮级语义对拍（4 字段）由 runtimeReplayParity §2 守卫。
   */
  function renderReplayRound(r: RoundView): void {
    // 判据单点（PROACTIVE-REPORT-1）：本轮用户输入是内部种子 ⇒ 这是助手「主动开口」而非回应用户。
    // 一处算、三处用：不画用户气泡 / 助手气泡带身份标注 / 实时与重放同值（同一 r.userMessage）。
    const isProactiveReport = isInternalSeedSender(r.userMessage?.name);
    // 1) 主用户输入：先落气泡，再复位新闭环锚点
    if (r.userMessage?.content) {
      // HOSTED-INTERNAL-SEED-1：内部汇报种子（落定→唤醒助手汇报的触发指令）不画 user 气泡。
      // 它按 Claude Code 主流做法只进模型上下文、不进用户 timeline——否则重启后重放会把
      // "请读通知并汇报"这条系统内部指令伪装成用户输入（真机实锤）。文本/落盘/上下文全不动，
      // 只跳渲染；轮锚点复位与 ts 回填照旧，避免轮结构断裂。真正用户托管输入 name=HOSTED_SENDER_NAME，
      // 不撞本标记。
      // 判据单点 = isInternalSeedSender（实时回声走同一函数，见 sessionRuntime.advanceTurnBoundary）：
      // 两处各写一次裸比较就是第二次漂移的起点。
      if (!isProactiveReport) {
        try {
          const att = { attachments: r.userMessage.attachments, attachmentUris: r.attachmentUris };
          append('user', r.userMessage.content, r.userMessage.timestamp, r.id, att, {
            // 重放路径：origin 来自 Round，senderName 复用 RoundMessage.name
            // （盖章统一 = 助手身份名，来源会话名不再参与）
            origin: r.origin,
            senderName: r.userMessage.name,
          });
        } catch (err) {
          ensureUserInputVisible(r.userMessage.content, err);
        }
      }
      if (r.userMessage.timestamp) lastUserTs = r.userMessage.timestamp;
      resetForNewClosedLoop();
    }
    // 2) 过程事件整批：按轮复位本轮状态 + 中断/普通分流
    //    中断判据 = status，**不是事件条数**：发完即停的轮，内核 aborted chunk 不带 roundId，
    //    宿主收不到任何带轮身份的过程事件（崩溃打捞轮同形：pending→interrupted 无过程数据），
    //    落盘 processEvents 为空。若以事件数为门槛，这类轮建不出容器与底栏（不可删 / 不可复制 /
    //    不可分叉），未回答行还会落到消息流尾、读起来像下一轮的内容。
    const events = r.processEvents ?? [];
    // 每轮状态在轮边界复位：currentEvents / currentRoundMeta 是跨轮共享的渲染状态，空轮若沿用
    // 上一轮的值，就会拿上一轮的过程事件与角色/模型身份渲染本轮（张冠李戴）。
    currentEvents = [...events];
    const metaEv = events.find(
      (e): e is Extract<ProcessEvent, { type: 'meta' }> => e.type === 'meta',
    );
    currentRoundMeta = metaEv ? { role: metaEv.payload.role, llm: metaEv.payload.llm } : undefined;
    if (events.length > 0 || r.status === 'interrupted' || r.status === 'error') {
      pendingWaitView.clear(); // 重放为历史渲染，等待指示器不适用
      if (r.status === 'interrupted' || r.status === 'error') {
        // 单轮自洽：重放由 renderReplayFromRounds 先 resetChatView 再逐轮重建，批内不存在
        // 「上一轮残留」——此处**不得**做跨轮清理（历史事故 INTERRUPT-MULTI-1：删上一轮
        // 中断轮的 .round-group 连其过程块 / 问答行 / 底栏一并抹除，多中断轮会话只剩最后一个）。
        // error 是已收场失败轮（无助手完成正文），沿用中断轮平铺渲染与错误终态行，不冒充普通完成轮。
        renderInterruptedRound(r.id, r.evidence, r.createdAt, r.changedFiles);
      } else if (!r.live) {
        // 普通轮：任务过程折叠区一次性渲染（finalize=true，收起态）；证据随轮透传（web_search 行补归因）
        renderRoundBlock(currentEvents, true, undefined, r.evidence);
      }
    }
    // 3) 中间段：前序 assistant 段 + 交互输入按时间升序交织（还原打断点 / 提问点时序）
    const middle = buildReplayTimeline(r);
    for (const item of middle) {
      if (!item.content) continue;
      if (item.kind === 'seg') {
        // 正文块建立后补挂任务过程折叠区 + 回收同轮 fallback 残留（live 轮统一在第 4 步挂到进行中块）
        const segEl = append('assistant', item.content, item.ts, r.id);
        // 主动汇报的前序段同样带身份（同一判据，不按段另判）
        if (isProactiveReport) markProactiveReport(segEl);
        if (!r.live) renderRoundBlock(currentEvents, true, runtimeInteractiveInputs, r.evidence);
        // ASSISTANT-WECHAT-UX-1：助手形态下消息流里的交互行是「上屏终位」（renderRoundBlock
        // 不再往隐藏 details 建副本），删掉就真丢——故只在 self 形态回收 fallback 残留。
        if (r.id && roundBlockEl?.isConnected && document.body.dataset.form !== 'assistant') {
          messages
            .querySelectorAll<HTMLElement>(`.round-block__input[data-round-id="${r.id}"]`)
            .forEach((el) => el.remove());
        }
      } else if (item.kind === 'unanswered') {
        // 「问了没答」行——两个生产者：appendInterrupted 收场转化 / runResume 作答批次跳过题
        //（ASK-MULTI-Q-1，正文=ASK_ABORTED_RESULT 占位，可与 question-answer 行同批交错）。
        // 只落回顾行——不置 resumePending（轮已收场，无「同闭环续跑」可言）、不收拾打断骨架（无续跑场景）
        appendInteractiveInput(
          item.content,
          item.ts,
          item.kind,
          r.id,
          item.question,
          item.options,
          item.id,
        );
      } else if (item.kind === 'question-answer' || item.kind === 'timeout') {
        resumePending = true;
        appendInteractiveInput(
          item.content,
          item.ts,
          item.kind,
          r.id,
          item.question,
          item.options,
          item.id,
        );
      } else {
        // supplement：删除打断骨架后照常落交互行
        flowShellEl?.remove();
        flowShellEl = null;
        if (pausedAssistantEl && !pausedAssistantEl.isConnected) pausedAssistantEl = null;
        pendingWaitView.clear();
        resumePending = true;
        appendInteractiveInput(
          item.content,
          item.ts,
          item.kind,
          r.id,
          item.question,
          item.options,
          item.id,
        );
      }
    }
    // 4) 最终回答（complete 轮挂正文；live 轮 = 切回时本流进行中轮：半截正文 + 过程容器接手）
    if ((r.status === 'complete' || r.live) && r.assistantMessage?.content) {
      // live 轮与运行时同形重建：beginStreaming 建 label/body 壳 + 平铺过程容器，后续实时事件沿同一容器续写
      if (r.live) {
        streamingActive = true;
        streamingRaw = r.assistantMessage.content;
        beginStreaming(r.assistantMessage.timestamp, r.id);
        // 主动汇报正在进行中也要有身份（实时与重放同一判据）
        if (isProactiveReport && activeAssistantEl) markProactiveReport(activeAssistantEl);
        renderStreamBody();
      } else {
        const finalEl = append(
          'assistant',
          r.assistantMessage.content,
          r.assistantMessage.timestamp,
          r.id,
        );
        // 主动汇报的最终回答带身份（同一判据）
        if (isProactiveReport) markProactiveReport(finalEl);
        // 重放终态：complete 轮直接落「已完成」（与实时 done 收尾同一函数、同一形态）；
        // 变量化判据 = 渲染分流（怎么画光标，非收场判定），isRoundSettled 守卫按此片段豁免
        const settledReplay = r.status === 'complete';
        if (settledReplay) {
          setTerminus(
            activeAssistantEl?.querySelector<HTMLElement>(':scope .msg-body'),
            'completed',
          );
        }
        renderRoundBlock(currentEvents, true, runtimeInteractiveInputs, r.evidence);
        // 每轮文件改动清单（重放）：与实时收场同源同形，挂在最终回答气泡底部
        renderRoundChangedFiles(document, finalEl, r.changedFiles, openToolFile);
        // 派发凭证（DISPATCH-RECEIPT-1）：重放与实时共用同一轮级投影；无回执的轮一字不加
        projectDispatchReceiptInRound(document, messages, r, dispatchCards);
        // 正文不完整标记（ROUND-INCOMPLETE-TERMINUS-1 ③）：重放面与实时面同判据、同文案、同投影
        // 判据复用上面已变量化的 `settledReplay`（不得在此另写 `status === 'complete'`：收场判据单源）
        if (settledReplay) projectIncompleteReplyMark(document, messages, r.id, r.evidence);
        // ASSISTANT-WECHAT-UX-1：同上一处——助手形态上屏行是终位，不回收（删了就丢）。
        if (r.id && roundBlockEl?.isConnected && document.body.dataset.form !== 'assistant') {
          messages
            .querySelectorAll<HTMLElement>(`.round-block__input[data-round-id="${r.id}"]`)
            .forEach((el) => el.remove());
        }
      }
    } else if (r.live) {
      // live 轮尚无正文（切回时首 token 未产出）：仍须先建 assistant 壳——无壳则过程块无宿主、
      // 无身份标签（真机症状：切回空白 / 过程记录迟到且顶部缺角色名）
      streamingActive = true;
      beginStreaming(r.assistantMessage?.timestamp, r.id);
    }
    // 5) 盖章卡锚点（DISPATCH-CARD-INLINE-1）：仅登记，全轮渲染完后统一投影一次（避免逐轮 O(n²)）
    dispatchCards.noteRound(r.id, events);
  }

  /**
   * 整批重放渲染：`turn_update.replay:true` 驱动
   *
   * 先复位（清旧渲染，防跨会话/重建残留，与 clear_ok 同源），再逐轮重建，收尾更新空态。
   */
  function renderReplayFromRounds(rounds: RoundView[]): void {
    resetChatView();
    dispatchCards.reset(); // 锚点跨会话/重建失效（DISPATCH-CARD-INLINE-1）
    for (const r of rounds) {
      renderReplayRound(r);
    }
    dispatchCards.project(messages); // 全轮渲染完后统一投影一次（触发轮归位 / 无锚点落流尾）
    emptyStateView.update();
    scrollToBottom(messages);
  }

  // 处理 extension → webview 消息（流式渲染 / 状态机 / 单一过程事件 / 下拉数据）
  function handleMessage(event: MessageEvent<ExtensionToWebviewMessage>): void {
    const msg = event.data;
    if (msg.type === 'status') {
      setStatus(msg.state);
    } else if (msg.type === 'turn_update') {
      // 2b-2b 换真源：骨架容器改由**完整 TurnState 快照**直接赋值（skeletonFromTurnState 投影
      // 剥离 roundId/RoundStatus/questions——容器不消费）。turn_update.state 即全量状态，无增量
      // 结合前值推演；宿主在流起始（running 投影）、流尾（settled/waiting）、申请在途（waiting
      // pausePending）、重放（idle/settled）等一切 turn 状态变化点推送。legacy pause_pending
      // 消息已删（宿主/webview 双端同步，申请在途统一由 turn_update.state 承载）。
      // 暂停按钮显隐只看相位（running 恒显示）——不再消费 canContinue：该判据在流启动前
      // 采样恒 false，曾导致整轮无暂停按钮（ARCH-GAP-F1，判据已从协议/投影/矩阵单点撤除）。
      applySkeletonState(skeletonFromTurnState(msg.state));
      // 待发送区渲染真源并入 turn_update 单通道（pending_queue_update 已删）。
      // pendingQueue 可选字段，缺省（旧宿主/测试构造）则不刷新待发送区（保持现状）。
      if (msg.pendingQueue) {
        statusBars.updatePendingQueue(msg.pendingQueue);
      }
      // 会话重放快照（replay:true）→ 整批渲染 rounds。
      // ⚠ 顺序契约（必须排在提问渲染之前）：renderReplayFromRounds 首行 resetChatView 会清掉
      // 复答条并复位 composer；而宿主 postTurnUpdate(undefined, true) 一条消息同时携带 replay:true 与
      // state（waiting/ask + questions）——视图重建后的 ready 握手重放、流尾补重放，都在提问
      // 挂起时到达。先渲染复答条会被紧随的重放抹掉 → 用户看不见提问，只面对无反应的「继续」
      // 按钮（resume 被静默丢弃），提问超时后自动续跑、记录留下「未回答」——故重放先、复答条后。
      if (msg.replay === true) renderReplayFromRounds(msg.rounds);
      // 实时路径：主动汇报当场也要带身份（判据与重放同一谓词，见 helper）
      else {
        markLiveProactiveReport(activeAssistantEl ?? flowShellEl, msg.rounds);
        // DISPATCH-CARD-REALTIME-1：助手窗 bubbleOnly 过滤 process_event，实时派活的
        // 工具事件只能从本条 turn_update.rounds（落盘/合并轮）取。与 replay 同用 noteRound
        // 单一真源登记 turn 锚，新增卡才重投影——否则实时阶段 entries 恒空、卡要等关窗
        // 重渲 replay 才出现（真机「安排的工作会话不实时显示」）。seq 去重保幂等。
        for (const r of msg.rounds ?? []) {
          if (dispatchCards.noteRound(r.id, r.processEvents ?? [])) dispatchCards.project(messages);
          // 派发凭证（DISPATCH-RECEIPT-1）：宿主先 done 后 turn_update，凭证只能在这里算；
          // 同一轮多次 turn_update 由投影内部先撤后插（幂等）；无回执的轮一字不加。
          projectDispatchReceiptInRound(document, messages, r, dispatchCards);
        }
      }
      // 提问卡渲染真源 = turn_update.state（waiting/ask + questions）。
      // 位置在重放之后是顺序契约的一部分，勿上移。
      if (
        msg.state.phase === 'waiting' &&
        msg.state.reason === 'ask' &&
        (msg.state.questions?.length ?? 0) > 0
      ) {
        renderAskPhase(msg.state.questions!);
      } else if (askDock.isActive()) {
        // 相位已离开 ask（续跑 / running / done / settled）：复答条必须同帧收起，
        // 不留幽灵槽——否则 composer 仍被锁成「作答代理」（看得见、发不出去）。
        // 正常路径另有一道：终结提问的交互行（已答/超时/未答）到达时也会清（appendInteractive）。
        askDock.clear();
      }
      // 默认档排队区投影（与 pendingQueue 两套语义，F6）：缺省 = 不刷新，空数组 = 撤出。
      // ⚠ 顺序契约（与提问卡同因）：必须排在重放之后——renderReplayFromRounds 首行
      // resetChatView 会 updateQueuedInputs([], false) 撤条；先渲后重放会「同一帧画了又抹」，
      // 宿主队列里还有这条、界面却看不到（排队条与满员预检一起失灵）。实测回归：replay 帧
      // 携带 queuedInputs 时 bar.hidden === true。
      // canSupplement 先赋值再渲（同一帧同时携带两字段时，否则键吃上一帧旧布尔）。
      if (msg.canSupplement !== undefined) canSupplement = msg.canSupplement;
      if (msg.queuedInputs) {
        statusBars.updateQueuedInputs(msg.queuedInputs, canSupplement);
      }
    } else if (msg.type === 'pending_discarded') {
      // 插话丢弃信号：压入缓冲，随下一帧队列快照 diff 消耗（消失条目命中缓冲 = 丢弃不上屏）。
      // 时序契约：宿主保证本事件先于携带新快照的 turn_update 到达（postMessage FIFO）。
      statusBars.pushDiscarded(msg.items);
    } else if (msg.type === 'tool_pending') {
      // 工具意图预告：LLM 流式生成 tool_call 参数期间（name 成形即上报），
      // 工具尚未执行——提前渲染「准备中」工具行。瞬态展示轨：不落 events[]、不参与
      // currentEvents（finalize 全量重建时天然消失），后续 tool_start 按 toolCallId 升级。
      renderPendingToolRow(msg);
    } else if (msg.type === 'step_boundary') {
      // 迭代落盘点（瞬态信号，与 tool_pending 同族）：本步工具宿命已定（started 已升级；
      // 截断批/重试孤儿的 tool_start 永不到达）→ 预告行注销（生命周期契约见 dropStalePendingToolRows）
      toolRow.dropStalePendingToolRows();
    } else if (msg.type === 'process_event') {
      // 运行时单形态渲染投影（v1.5）：一律汇入当前轮 events[] 由 renderRoundBlock 渲染。
      // meta 为本轮首条 → 开新轮（清缓冲 + 挂载就绪）；瞬时「已召回/已沉淀」提示由事件本地派生
      const ev = msg.event;
      if (ev.type === 'meta') {
        // 新轮/续跑判定（三态收敛）：暂停续跑（pausedAssistantEl 有效）> 交互续跑
        //（resumePending）> 真新轮。
        //   pausedResume：pause→resume 的新 runFlow meta——原位续写暂停块（不建新骨架、
        //     不重置 round-block 锚点），后续 text chunk 走 pausedAssistantEl 分支续写同一
        //     assistant 块。宿主每个 runFlow 都会重发 meta，若不处理，骨架 B 会劫持 chunk
        //     走 flowShellEl 分支 ⇒「暂停后继续 = 视觉两个独立 LLM 回答」。
        //   resumePending：交互续跑 meta 兜底（无 paused 锚点）→ 建流式骨架（qa 第 2 段块
        //     既定形态；supplement 主路径不过此——interject 无新 meta，chunk 层单块续写）。
        //   真新轮：清空当前轮缓冲与 round-block 引用，随即建流式骨架（TTFT 前即时反馈）。
        pendingWaitView.clear(); // 骨架接管：移除等待指示器
        clearToolElapsed(); // 切轮清工具等待计时（瞬态，防跨轮残留）
        currentRoundMeta = { role: ev.payload.role, llm: ev.payload.llm };
        // 交互输入（qa/supp/timeout）不制造 turn 分段——
        // ask/补充的 resume 一律原位续写同一回合，最终「单一折叠块 + 单一报告」，与重放整 round 折叠同构。
        // `!interactiveRowInserted` 门控会把交互 resume 改走 resumePending 建续接骨架 B，
        // 把同 turn 在 DOM 上分裂成 [块A][问/答][块B]，折叠块被夹在报告中间（污染两段式），故不设门控。
        const pausedResume = pausedAssistantEl !== null && pausedAssistantEl.isConnected;
        // 有暂停锚 → 原位续写同回合（不建新段，QA/补充行作为 turn 内过程，finalize 随折叠块折入）；
        // 无锚但有续跑期待 → 兜底建骨架（qa 第 2 段块形态）；supplement 正文由 chunk 层单块续写
        if (pausedResume) {
          // 暂停原位续写：锚点（pausedAssistantEl）与 currentEvents/round-block 全保留，
          // 不建骨架——由 chunk 分支的 pausedAssistantEl 原位续写路径消费。
          // 恢复 streamingActive：暂停时置 false 导致 syncRunningCursor 被 L2304 门控挡住；
          // 不恢复则 resume 后首个 thinking/tool 事件期间光标冻结「已暂停」——
          // 必须在此处翻回 true，让 syncRunningCursor 自然放行推导运行三态
          streamingActive = true;
          syncRunningCursor();
          // 必须同时消费 resumePending：暂停态补充输入时前三态
          // 判定 pausedResume 优先、不会走到 else-if resumePending 分支 → resumePending 残留
          // true。诚实定性：当前路径 pausedResume 恒优先，残留是惰性状态（突变验证不红），
          // 但属状态不变量维护——清理纪律与 done/interrupted 对称，防未来新路径引入误判
          // （如骨架期 ask_user 回答后残留被下一个无锚点 runFlow 消费成续接骨架）。
          resumePending = false;
        } else if (resumePending) {
          resumePending = false;
          // 交互续跑 meta 兜底路径：保持建续接骨架（qa 回答后第 2 段块为既定形态，D3 固化；
          // qa 无锚窗口/异常窗口同样落此）。supplement 主路径不经此——interject 不产生新
          // runFlow meta，chunk 直达 chunk 分支的活动块原位续写判定（方案 A 单块统一）。
          // 挂载到交互链末位之后——保持 [问/你答行] → [骨架] 顺序；连环
          // ask：统一 resolveInteractionAnchor，取代全范围「最后 .msg-qa」扫描——
          // 后者在 QA 已折入 rb / 前轮残留时会跨轮误取
          prepareFlowShell({ mountAfter: resolveInteractionAnchor() ?? undefined });
        } else {
          resumePending = false; // 真新轮：清续跑期待——残留 true 会被本分支误消费成续跑（清理纪律与 done/interrupted 对称）
          currentEvents = [];
          // 新轮：命中聚合重置（HOST-S3-1）——旧轮命中行留在旧轮 DOM 随轮固定，引用置 null 防误更新
          currentMemoryHitsByCall.clear();
          currentMemoryHits.clear();
          memoryHitsEl = null;
          livePlanStates = new Map(); // 新轮：实时任务项状态重置（残留会把上轮图标投影进新轮组）
          runtimeInteractiveInputs = []; // 新轮：运行时输入累积重置（形态甲）
          skeletonPendingItems = []; // 新轮：骨架期暂存重置——残留条目已 DOM 落地，清引用即可
          roundBlockEl = null;
          roundBlockHostEl = null;
          flowEl = null; // 新轮：运行时平铺容器引用失效（随 skeleton 重建）
          clearArchivingFallback();
          currentEvents.push(ev);
          prepareFlowShell();
        }
        // 交互（qa/supp/timeout）不制造 turn 分段，resume 一律原位续写同回合
      } else {
        if (ev.type === 'memory_added') {
          // 主句 = 记忆正文首行截断（用户心智：记住了什么）；缺 content（老内核/历史轮）
          // 回退 name，再回退通用文案（不裸显 id）
          activityDrawerView.showActivity(
            'info',
            l10n.t(
              'Memory added: {0}',
              firstLine(ev.payload.content, 48) || ev.payload.name || l10n.t('This round summary'),
            ),
          );
        } else if (ev.type === 'thinking') {
          // 归档停滞兜底：archiving 激活即调度超时收起呼吸点
          if (ev.payload.phase === 'archiving') {
            scheduleArchivingFallback();
          }
          // 回答等待指示器（③ 等待反馈）：meta 前（无骨架无 flow）补可见反馈——文案随
          // 相位更新（召回/处理/规划…）+ 等待秒数，避免「发送后无反应」。
          // 运行时 thinking 相位已由 process-flow 内 .process-flow__phase 行承载，
          // 故仅 flow 未创建（骨架尚未挂载）时才落 pending-wait 兜底，防双显示。
          if (!roundBlockEl && !flowEl && ev.payload.phase !== 'archiving') {
            pendingWaitView.ensure(phaseLabel(ev.payload.phase));
          }
        } else if (ev.type === 'tool_start') {
          // TS-11c：工具开始执行 → 记起点 + 启动秒数刷新（进行中行的「已等待 Ns」）
          toolElapsedStart.set(ev.payload.toolCallId, Date.now());
          ensureToolElapsedTimer();
        } else if (ev.type === 'tool_result') {
          // TS-11c：工具结束 → 移除计时点（行内 elapsed 由 result 后的重渲/清理移除）
          toolElapsedStart.delete(ev.payload.toolCallId);
        } else if (ev.type === 'plan_item_boundary') {
          // 任务项状态实时累加（真机反馈 2026-10-01）：boundary = 内核结构化宣告
          // 「任务项开始执行」（payload.planItemId），置 active。只改本项、不动其他项
          // （未被宣告完成的项不伪造终态）；投影统一归 renderProcessFlow 尾部（单点）。
          if (ev.payload.planItemId) livePlanStates.set(ev.payload.planItemId, 'active');
        } else if (ev.type === 'plan_snapshot') {
          // 收尾终态快照（内核 clearPlanOnTurnEnd yield，先拍后清）：全量重建——终态权威，
          // 覆盖此前累加的 active（运行期从未收 plan_update 时，绿勾在收尾即时点亮而非等 finalize）
          livePlanStates = new Map(ev.payload.items.map((i) => [i.planItemId, i.status]));
        }
        currentEvents.push(ev);
        // turn 卡锚点：实时路径从 chunk 同源 roundId 现场登记，仅新增卡时重投影。
        if (msg.roundId && dispatchCards.noteRound(msg.roundId, [ev])) {
          dispatchCards.project(messages);
        }
        // 运行时过程平铺容器随流同步刷新（增量：narrate 冒号行 + 工具折叠行 + 思考状态）
        renderProcessFlow(currentEvents);
      }
    } else if (msg.type === 'user') {
      // 无缝插话：生成中收到用户补充 → 打断当前流式正文：结清旧块的
      // 流式态（光标/定时器），但保留块引用 —— 打断分条将插在该块之后，后续 chunk 以「续接」
      // 段出现在分条之后（还原内核 interject() 的 abort→续跑语义）
      if (streamingActive) {
        // 打断旧流必须同时清旧块光标态——旧块只是"被打断的半截回答"，此刻既非运行也非终态
        //（后续 chunk 续写时重新推导运行态）；finalizeStreaming 也不会再被调用
        setCursorStatus(activeAssistantEl?.querySelector<HTMLElement>(':scope .msg-body'), null);
        if (streamRenderTimer) {
          clearTimeout(streamRenderTimer);
          streamRenderTimer = undefined;
        }
        streamingActive = false;
        // 🔴 streamingRaw 保留（不随打断清空）：方案 A 单块续写依赖它拼接打断前正文
        // （chunk 复用活动块时增量追加，renderStreamBody 全量重建）。新建块路径不受污染
        // （beginStreaming 自行重置 streamingRaw）；done 时残留值 = 本轮正文，语义自洽。
        streamBodyRendered = false;
        // 注意：不置 activeAssistantEl = null —— 打断点引用保留给打断分条定位（见下）
      }
      // 交互输入/问答：清等待指示器（后续段形态由 chunk/meta 决定）。
      // 🔴 user 消息一律不删骨架（flowShellEl）：骨架是当前轮过程容器宿主（工具行/任务项
      // 折叠块挂其内），删除 = 过程蒸发且运行中无全量重放补回（真机实证：暂停态/插话态补充
      // 输入后运行记录消失、条目散落消息流尾、内核吸收后投影+本地兜底双份）。
      // interject「不 abort 旧流、runFlow 继续」（宿主 sendInput 契约），骨架不是空壳；
      // 骨架清理职责单一路径归 meta（prepareFlowShell 重建时清旧）/ 重放（resetChatView），
      // user 消息处理不参与。补充行归位由 appendInteractiveInput 按 flowEl.isConnected
      // 正常路径进过程容器，无兜底散落。
      pendingWaitView.clear();
      // 在途批宿命已定（用户输入 = 插话打断/新轮起步，[TOOL_ABORTED] 同源）：
      // 未升级预告行注销（生命周期契约见 dropStalePendingToolRows）
      toolRow.dropStalePendingToolRows();
      // 带 kind 的交互输入 → 行内打断分条（supplement）/ 消息流内联子行（qa）。
      // 单轨：后续 assistant 段是否续接由 chunk 携带的 roundId 与 lastAssistantRoundId
      // 相等判定（运行时与重放同一判定源）；resumePending 供下一次 process_event meta
      // 识别「同闭环续跑」（保留 currentEvents 与 round-block 锚点，不重置）。
      // 普通新闭环输入重置同环判定 + 清续跑期待 + round-block 锚点（供新轮首块挂载）
      if (msg.kind) {
        resumePending = true;
        // 入队回执只在助手形态即时上屏；工作形态维持「消费时过程行」逐字不变
        if (msg.echo !== 'enqueued' || document.body.dataset.form === 'assistant')
          appendInteractiveInput(
            msg.text,
            msg.ts,
            msg.kind,
            msg.roundId,
            msg.question,
            msg.options,
            msg.inputId,
          );
      } else {
        // 用户消息渲染兜底（防「重启后首输气泡偶发缺失」）：
        // 异常不再静默——console.warn 暴露堆栈（复制发现场 Console 即可定位），且以最小文本块
        // 降级渲染保证用户输入恒可见（与带 kind 交互行共用 ensureUserInputVisible 单实现）。
        try {
          append('user', msg.text, msg.ts, msg.roundId, msg, {
            // 实时路径：protocol user 事件已平铺 origin / senderName
            // （托管输入的 senderName 恒为 HOSTED_SENDER_NAME：统一助手身份盖章，来源会话名不参与）
            origin: msg.origin,
            senderName: msg.senderName,
          });
          // 记录本轮用户输入 ts（底栏时间戳显示回填源，commitTurnTs 消费）
          if (msg.ts) lastUserTs = msg.ts;
        } catch (err) {
          ensureUserInputVisible(msg.text, err);
        }
        // 新问答闭环开始：重置同环判定 + 清续跑期待 + round-block 锚点（供新轮首块挂载）。
        // 复用抽出的 resetForNewClosedLoop —— 重放渲染（renderReplayRound）同用这套重置语义，
        // 保证「新轮锚点复位」在运行时与重放路径保持一致（防跨轮挂载串位）。
        resetForNewClosedLoop();
      }
    } else if (msg.type === 'chunk') {
      // 主回答流：流式追加：目标 = 活动 assistant 锚点（SSOT），而非 messages 最后一个元素。
      // 自审查输出不再走 chunk（host 已按 text_self_review 过程事件转发，渲染进折叠区）。
      // guardrailBlocked 标记：护栏阻断文案已由内核 content 承载（[输入/输出被护栏阻断：rule]），
      // 此处不再弹硬编码 banner——避免双份提示 + 输入/输出语义错位。
      // 首个 chunk：若骨架已由 meta 建立（TTFT 前即时反馈）→ 复用该块开启正文流，否则新建
      if (!streamingActive) {
        pendingWaitView.clear(); // 正文开启：等待指示器退场（骨架已接管）
        if (flowShellEl) {
          // 复用骨架：正文流入同一块（不新建第二条 assistant 消息）
          // 同轮归位判定（chunk 到达才有 roundId）：同轮骨架继续留在原 round-group、新轮走新容器；
          // is-continued / 「↻ 续接」chip 已随续接视觉整体退役（见 append 注释）
          if (msg.roundId) {
            lastAssistantRoundId = msg.roundId;
            flowShellEl.dataset.roundId = msg.roundId;
          }
          streamingActive = true;
          streamingRaw = '';
          const body = flowShellEl.querySelector<HTMLElement>(':scope .msg-body');
          // 骨架转正文块：运行态推导（此时无工具/思考 → 默认回答态）
          setCursorStatus(body, 'answering');
          // 容器化：骨架随 chunk 归位到所属容器（骨架建时无 roundId）
          // 流式未定稿 → 容器 footer 初始隐藏（pending=true），done/interrupted 后 finalizeStreaming 展示
          ensureRoundGroup(msg.roundId, flowShellEl, true);
          flowShellEl = null; // 已转化为正文块，后续插话/新轮不再特殊处理
        } else if (
          (pausedAssistantEl?.isConnected || activeAssistantEl?.isConnected) &&
          isSameRoundContinue(msg.roundId)
        ) {
          // 同轮活动块原位续写（方案 A 统一单块）：两类来源共用同一判定——
          // ① pause→resume 暂停锚块（无输入 continue）②插话前的活动正文块
          // （interject 补充后 chunk 流回原块，打断分段退役：正文单块连续，
          // 补充行在过程区不丢信息）。roundId 护栏保留：跨轮 chunk（roundId 不等
          // 或缺失）→ 走 else 新建，防跨轮挂载串位（历史事故护栏，不得放宽）。
          // streamingRaw 不重置——打断前已累积文本保留，续写增量拼接（renderStreamBody 全量重建）。
          activeAssistantEl = (
            pausedAssistantEl?.isConnected ? pausedAssistantEl : activeAssistantEl
          )!;
          pausedAssistantEl = null;
          const body = activeAssistantEl.querySelector<HTMLElement>(':scope .msg-body');
          // 暂停锚块原位续写：运行态重新推导（续写点无工具/思考 → 默认回答态）
          setCursorStatus(body, 'answering');
          streamingActive = true;
        } else {
          beginStreaming(msg.ts, msg.roundId);
          streamingActive = true;
          streamingRaw = '';
        }
      }
      // 报告正文持续流式写入：正文 = 该轮唯一 .msg-body（单容器结构，不被工具事件切碎）
      const target = activeAssistantEl
        ? (activeAssistantEl.querySelector(':scope .msg-body') as HTMLElement | null)
        : null;
      if (target) {
        streamingRaw += msg.content;
        // 正文流式 = 最强「正在回答」信号：覆盖思考相位态（相位行随 thinking 事件常驻，
        // 不覆盖会把流式正文误标「思考中」）；工具在途不受影响（chunk 与工具执行不同时发生）
        setCursorStatus(target, 'answering');
        // 流式增量渲染：首个 chunk 立即渲染（TTFT 即时反馈），后续 150ms 节流重渲染。
        // 用户实时看到 markdown 成形（列表/代码块不显示 **、``` 原始记号），对齐 TraeWork 对话流。
        if (!streamBodyRendered) renderStreamBody();
        else scheduleStreamRender();
      }
      scrollToBottom(messages);
    } else if (msg.type === 'narrate_withdraw') {
      // 回抽：首轮工具步的叙述文本会被逐字流式进正文区（消息级分类前无法
      // 预判工具轮）——内核确认工具轮后下发该段原文，此处把它从正文撤出。正文是全量重渲染自
      // streamingRaw，故去掉该后缀 + 重渲染即可（无需移 DOM 节点）；该段随即由 narrate 过程
      // 事件渲染进过程叙述行（撤正文 → 补过程，两次 post 保证顺序）。
      if (msg.text && streamingRaw.endsWith(msg.text)) {
        streamingRaw = streamingRaw.slice(0, streamingRaw.length - msg.text.length);
        renderStreamBody();
      } else if (msg.text && streamingRaw.includes(msg.text)) {
        // 防御：正文含其它文本（多轮复用块等）→ 删除最后一次出现处，防残留窜入正文
        const i = streamingRaw.lastIndexOf(msg.text);
        streamingRaw = streamingRaw.slice(0, i) + streamingRaw.slice(i + msg.text.length);
        renderStreamBody();
      }
    } else if (msg.type === 'retry') {
      // LLM 失败重试 → 低扰提示条（活动透明，对齐 UX 基线）
      activityDrawerView.showActivity(
        'info',
        l10n.t('Retrying LLM call {0}/{1}…', String(msg.attempt), String(msg.maxRetries)),
      );
    } else if (msg.type === 'paused') {
      // Agent 暂停（输入待定/step 边界软暂停）→ 提示条
      activityDrawerView.showActivity('info', l10n.t('Agent paused'));
      // 记录暂停块（resume 原位续接锚）：无输入 continue 的首 text chunk 复用此块
      // 续写，避免 beginStreaming 新建第 2 个 assistant 块（视觉双回答分裂）；块 A 保留静态展示。
      if (activeAssistantEl && activeAssistantEl.isConnected) {
        pausedAssistantEl = activeAssistantEl;
      }
      // 暂停即流暂停：光标切挂起态「已暂停」（静态淡色，不撒运行态）+ 停节流定时器
      //（保留半截正文静态展示，不 finalize 终态）。
      // 提问/补充后 resume 的新 runFlow 由 meta/chunk 建续接块，本暂停块不再闪烁「调用大模型」
      if (streamingActive) {
        if (streamRenderTimer) {
          clearTimeout(streamRenderTimer);
          streamRenderTimer = undefined;
        }
        setActiveSheetStatus('paused');
        streamingActive = false;
      }
    } else if (msg.type === 'capability_badge') {
      // 角色能力徽章 → 更新工具权限展示（第三个参数 = 内核策略投影，只读模式不再被丢弃）
      roleBadgeView.updateCapabilityBadge(msg.toolMode, msg.capabilityState, msg.strategyHint);
    } else if (msg.type === 'metrics') {
      // 活动指标（透明面板 + 指纹可见）：每轮结束后刷新详情折叠区
      activityDrawerView.renderMetrics(msg);
    } else if (msg.type === 'context_occupancy') {
      // ④ 预算可视化：更新输入区常驻上下文占用条
      occupancyView.updateOccupancy(msg.occupancy);
      // 环是状态入口的主载体（ENTRY-ON-RING-1）：它由 hidden → 可见的这一刻，
      // 入口要从 chip 兜底切到环上。显隐改变即重裁一次（判据仍全在 statusDock 内）。
      dock.resolve();
    } else if (msg.type === 'error') {
      pendingWaitView.clear(); // 失败即收尾，等待指示器退场
      // 先清运行态——终态与运行态两通道不得并存（2026-10-19 SSOT 收敛）。
      // 终态写入退役（TERMINUS-SSOT-1）：error 是流内事件非终态，终态归属收场消息（done 携
      // roundStatus 投影盘面）；原因显示面 = 平铺错误行；done 必达（收尾段 catch 无 return）。
      setActiveSheetStatus(null);
      // 错误收尾清理语义：error 属「可恢复流中断」，不清交互行标志——与既有收窄语义一致：
      // 交互行（qa/supp）一旦上屏，后续正文恒分块续接（interactiveRowInserted 门控
      // pausedResume），error 后继续/重试也不例外；清标志会让「交互行已插 → error →
      // resume」退回原位续写、QA 行被顶到续写正文之后（bug 复发）。标志清理归口：done /
      // interrupted / 新闭环 user / meta 消费（均已就位）——主路径 error 后宿主流收尾必发
      // done 紧随清理；error 为末条（宿主异常未发 done）时残留被下一 send 的 user 分支兜底，
      // 且 UI 无 paused 态则无 resume 入口，无触发面。
      append('error', msg.message);
    } else if (msg.type === 'done') {
      // 本轮流式结束：清除归档停滞兜底定时器 + 骨架引用（已定型为正文/异常块）
      pendingWaitView.clear();
      clearArchivingFallback();
      flowShellEl = null;
      pausedAssistantEl = null; // 结束即收尾：暂停续接锚失效
      resumePending = false; // 同节奏清续跑期待（防中断/补充后残留污染下轮判定）
      // 顺序关键：先回填本轮 roundId（commitRoundId 同步给 QA 行补 roundId，fold 按归属过滤）→
      // 收起任务过程折叠区（finalize 全量渲染）→ 收敛 QA 行进折叠块 → 关流式
      // （QA 不留在折叠块与报告之间）
      commitRoundId(msg.roundId);
      finalizeRound(msg.evidence, msg.changedFiles);
      // 终态定格（TERMINUS-SSOT-1）：标签 = 盘面轮收场投影（roundStatus）——complete=淡勾；
      // 其余非 complete（interrupted 中止 / error 运行失败 / pending 未收场）=「异常中断」红字（旧展示词兼容三态，不伪已完成）。
      // 无 roundStatus 且无 failed（无 store/旧消息回放）按已完成兼容。通道分离见 statusAttrs。
      const notCompleted = (msg.roundStatus && msg.roundStatus !== 'complete') || msg.failed;
      setTerminus(
        activeAssistantEl?.querySelector<HTMLElement>(':scope .msg-body'),
        notCompleted ? 'error-interrupted' : 'completed',
      );
      // 回填底栏时间戳 + 容器 footer 显形收口（commitTurnTs 前置契约已内嵌于
      // settleRoundWithFooter，无需调用方记顺序——时间戳补建读首段 ts）
      settleRoundWithFooter(msg.roundId, activeAssistantEl);
      // 正文不完整 → 正文尾一行标记（判据 = 轮证据，见 replyTruncation）：这类轮仍以 complete
      // 收场、终态仍是「已完成」，不标就只剩「半截正文 + 已完成」。投影入口与重放同一份实现。
      projectIncompleteReplyMark(document, messages, msg.roundId, msg.evidence);
    } else if (msg.type === 'interrupted') {
      // 用户主动停止（mvp-scope 打断能力）：清除归档兜底定时器 + 等待指示器同步收尾
      // ③：done/error 均清，唯独中断漏清——残留的 pending-wait 会悬挂
      // 「已等待 Ns」且 1s 定时器空转，直到下次用户输入才被清掉。
      pendingWaitView.clear();
      clearToolElapsed(); // TS-11c：中断同样清工具等待计时（防定时器残留空转）
      clearArchivingFallback();
      flowShellEl = null;
      pausedAssistantEl = null; // 中断即放弃暂停后续写：不残留锚点给下轮
      resumePending = false; // 同节奏清续跑期待（P-1 对称：与 pausedAssistantEl 同一清理纪律）
      // 同 done 顺序纪律：先回填 roundId（供 fold 归属过滤）→ 收起任务过程折叠区 → 收敛 QA → 关流式。
      // 形态定案（与重放同构）：中断 = 掐断运行中的 step 内容（半截正文丢弃）→
      // 过程收进折叠块（保留已完成 step）→ 收尾分化（2026-10-13 终态标签收口底栏）：
      // 用户主动停止不铺行，宿主态 + 底栏「用户中断」标签承接收口；异常/兜底原因句照旧平铺。
      commitRoundId(msg.roundId);
      finalizeRound(msg.evidence, msg.changedFiles);
      const interruptedHost = activeAssistantEl;
      if (interruptedHost?.isConnected) {
        // 丢弃半截正文（运行中 step 的内容因中断作废，与重放中断轮不显示正文同源同形）
        interruptedHost.querySelector<HTMLElement>(':scope > .msg-body')?.remove();
        // 复制源同源化（deriveNarrateText 单点，与重放 renderInterruptedRound 共用）：
        // 半截正文已删，整链复制 = 过程叙述拼接（覆盖 finalizeStreaming 刚写的半截正文 rawText）
        const narrateText = deriveNarrateText(currentEvents);
        if (narrateText) interruptedHost.dataset.rawText = narrateText;
        appendInterruptedRow(interruptedHost, currentEvents);
      }
      // 打断也可能产生部分回答：同样回填 roundId，允许从该轮分叉
      // 容器 footer 显形收口（commitTurnTs 前置契约已内嵌）：正文流中断走「容器已建」分支，
      // 早相位中断（骨架未归位）走「建容器」分支——两相位都保证中断轮有底部栏
      settleRoundWithFooter(msg.roundId, interruptedHost);
      activityDrawerView.showActivity('info', l10n.t('Stopped generating'));
    } else if (msg.type === 'prefill_input') {
      if (msg.append) {
        // 追加模式 = A9「停止撤回排队」：停止 ≠ 丢弃用户已提交的文本，原路送回输入框。
        // 走 × 撤回同一实现（追加不覆盖草稿，含高度/可用性/宿主已知同步）。
        restoreQueuedText(msg.text);
        return;
      }
      // 角色 handoff 上下文传递：填入输入框并聚焦，不自动发送（用户可编辑后回车）
      input.value = msg.text;
      input.style.height = 'auto';
      input.focus();
      autoResize();
      syncComposer(); // 程序化预填不触发 input 事件，须手动同步可用性与按钮语义
      reportComposerState(); // 预填同样要让宿主知道「输入框里已有字」
    } else if (msg.type === 'composer_draft_restore') {
      // 留存的未发送文本（跨视图重建 / 切会话 / 重启）：只填框、不聚焦、不上报
      // ⇒ 翻转基准强制回 false，用户真敲第一下才会重新上行 composer_state，
      //   留存的旧草稿不会把宿主的「落定主动汇报」永久压住。
      //
      // 同一会话的重复回放（截断 / 重新生成 / 反复点同一会话）直接忽略：输入框已经属于这条
      // 会话，用 250ms 前落盘的旧值覆盖会吞掉刚敲的字（并把光标弹到末尾）。
      if (!draftOwnerBound || msg.sessionId !== draftOwner) {
        draftOwnerBound = true;
        draftOwner = msg.sessionId;
        input.value = msg.text;
        autoResize();
        syncComposer();
      }
      composerHasText = false;
    } else if (msg.type === 'focus_input') {
      // HOST-CTX-16：@ 提及 QuickPick 收场后宿主归还焦点——QuickPick 开着时焦点在它那，
      // 收场后 VS Code 不自动还给网页输入框，用户继续打字前得先点一下。只 focus 不改文本
      // （@ 撤不撤归下面 addRef 的 source='mention' 分支，两个关注点不混）。
      input.focus();
    } else if (msg.type === 'addRef') {
      // 右键「添加到对话」：接收宿主推送的文件/目录引用，挂到输入盒上方气泡行
      addRefs(msg.refs);
      // HOST-CTX-1：@ 提及通道（source='mention'）挂载成功 → 撤掉输入框里触发 QuickPick
      // 的那个 '@' 字符（否则键入的 @ 残留在正文里）。其余入口（右键等）不带 source、
      // 不撤——防止误删正文里合法的 @ 字样（如邮箱）。offset 失效（文本被编辑过）则不猜不删。
      if (msg.source === 'mention') removeMentionAt();
    } else if (msg.type === 'active_file') {
      // 活动文件投影（宿主判定结果的单向展示）：整体替换后重绘附件行。
      // 不合并、不推断——状态全是宿主的，webview 只负责画（见 activeFile 变量注释）。
      // 本轮注入数字的「认领」也在此：汇总已预备的数字归位到这一份投影（见变量注释）。
      activeFile = msg.projection;
      activeFileTokens = pendingActiveFileTokens;
      pendingActiveFileTokens = undefined;
      renderAttachmentRow();
    } else if (msg.type === 'add_injection') {
      // 注入型上下文挂载（@ 提及 QuickPick 的关键字项）：**幂等**——身份判据是来源枚举，
      // 同一 source 重复挂载恒一枚（瞬态数据每轮内容都变，按内容判重会把新一轮吞掉）。
      if (!currentInjections.includes(msg.source)) currentInjections.push(msg.source);
      // 与 addRef(source='mention') 同款：撤掉触发 QuickPick 的那个 '@'（只选关键字项时
      // 少了这一步，'@' 会当成正文一起发出去）。
      if (msg.via === 'mention') removeMentionAt();
      renderAttachmentRow();
    } else if (msg.type === 'injection_summary') {
      // 本轮注入汇总（发送后一次性回执）：先预备活动文件分项的数字给紧随的投影认领，
      // 再把合计与分项写进圆环 hover 卡片底部的回执行（分项明细同屏，不再藏 title）。
      pendingActiveFileTokens = msg.summary.segments.find(
        (s) => s.source === 'active-file' && s.injected,
      )?.tokens;
      attachmentRowView.renderInjectionReceipt(msg.summary);
    } else if (msg.type === 'plan_update') {
      // H4 任务驱动多步闭环：LLM 更新任务表 → 刷新任务看板（容器内自建/更新）
      planBar.renderBoard(msg.items);
      // 任务项组状态实时同步（单一写入点 applyPlanItemStates 的实时消费点）：
      // 看板数据即状态真源投影，同步点亮过程区任务项组图标（done 绿勾 / active 靶心）。
      // 全量重建 livePlanStates（LLM 显式表态 = 权威，覆盖 boundary 累加的 active）——
      // 后续内容事件到达时 renderProcessFlow 尾部投影同一 map，绿勾不被事件序推导抹掉。
      livePlanStates = new Map(msg.items.map((s) => [s.id, s.status]));
      // 根选择与 QA 归位同构：运行时 flow 优先，finalize 后 round-block 兜底。
      const stateRoot = flowEl?.isConnected
        ? flowEl
        : roundBlockEl?.isConnected
          ? roundBlockEl.querySelector<HTMLElement>('.round-block__details')
          : null;
      if (stateRoot) {
        cells.applyPlanItemStates(stateRoot, livePlanStates);
      }
    } else if (msg.type === 'polish_input_result') {
      // 只允许发起它的视图、且仍是最新请求的回执认领输入框；其他视图 / 已复位会话直接忽略。
      if (msg.requestId !== activePolishRequestId) return;
      activePolishRequestId = undefined;
      // 输入框润色结果：ok=true 替换输入框内容；ok=false 提示失败
      if (msg.ok && msg.text) {
        input.value = msg.text;
        autoResize();
        syncComposer(); // 程序化回填不触发 input 事件，须手动同步可用性与按钮语义
        reportComposerState(); // 润色回填同样要让宿主知道「输入框里已有字」
      }
      // 恢复润色按钮状态（图标按钮，无需恢复文本）
      // aria-busy 与 loading class 同源同清：读屏用户在旋转图标之外还有语义通道
      //（POLISH-A11Y-1）。结果到达即撤，失败分支同样经过此处，不留「忙」态。
      if (polishBtn) {
        polishBtn.classList.remove('loading');
        polishBtn.removeAttribute('aria-busy');
      }
      if (!msg.ok && msg.message) {
        activityDrawerView.showActivity('info', l10n.t('Polish failed: {0}', msg.message));
      }
    } else if (msg.type === 'clear_ok') {
      // 清空消息区与全部渲染状态（resetChatView，重放渲染 renderReplayFromRounds 复用
      // ——跨会话/重建前同样需要复位，避免旧渲染残留污染新会话）。
      resetChatView();
      emptyStateView.update();
      // 切会话/清空 = composer 回种前置：先把**本会话遗留**的引用与技能清空。
      // 现状 bug（本批修复）：切会话完全不清技能 chip ⇒ A 会话挂的技能会跟到 B 继续发。
      // 清空是**静默**的（不走 persistPins）——回种紧跟其后由宿主按元数据推送，此处上报
      // 会把「清空瞬间」误写成目标会话的钉住清单（先清后种两笔相抵的上行噪音）。
      currentRefs = [];
      renderAttachmentRow();
      skillPickerView.clear();
    } else if (msg.type === 'history_loaded') {
      // 历史消息加载完成 → 强制滚到底部（不走吸底逻辑）
      // 解决多条历史消息 rAF 节流导致滚动位置不正确的问题
      forceScrollToBottom(messages);
    } else if (msg.type === 'focus_round') {
      // turn 卡落点：不冒充 history_loaded，也不滚流尾；找不到目标轮时如实不动。
      // 定位只认派活 text（助手轮 roundId 在目标会话不存在）——DISPATCH-CARD-LOCATE-1；
      // 无 text 的旧调用回退 roundId（同会话 id 空间时仍成立）。
      if (msg.text) focusRoundByText(messages, msg.text);
      else focusRoundById(messages, msg.roundId);
    } else if (msg.type === 'session_title') {
      // 更新会话标题条（ADR-024）：textContent 防注入；切换/改名/清空后由 chatPanel 推送最新标题
      sessionTitleText.textContent = msg.title;
      // 草稿页没有会话 id ⇒ 不可改名：禁用改名笔（否则点了只能得到一个无从落库的失败）
      renameSessionBtn.disabled = msg.draft === true;
      renameSessionBtn.title =
        msg.draft === true
          ? l10n.t('Draft not sent yet; cannot rename')
          : l10n.t('Rename conversation');
      // 草稿页 = 无会话：能力面 / 占用一并归零（只认 draft 标记，不新增消息类型；真实会话不触发）
      if (msg.draft === true) {
        roleBadgeView.hideCapabilityBadge();
        occupancyView.renderLimit(currentProviders, currentActive, true);
        dock.resolve(); // 环在场/离场都改变入口载体（ENTRY-ON-RING-1），重裁一次
      }
    } else if (msg.type === 'session_list_data') {
      // 历史会话列表：渲染到 treedd 历史下拉（全量 + 留存区标记，前端过滤分两组）
      historyMenuApi.renderMenu(msg.sessions, msg.archivedIds ?? []);
    } else if (msg.type === 'session_activity') {
      // 会话活跃度快照：列表条目 + 入口角标同一数据源，统一由历史菜单域投影
      historyMenuApi.setActivity(msg.runningIds, msg.pendingIds, msg.badgeCount);
      // 盖章会话卡（第三信息形态）只归助手会话：self 收到的是同一份全局广播，但不是盖章主体。
      // 缓存快照后按已解析的锚点重投影——卡片穿插在对话气泡之间，不再用顶部固定卡区。
      dispatchCards.setSnapshot(msg.dispatchedSessions, msg.runningIds);
      dispatchCards.project(messages);
    } else if (msg.type === 'workbench_snapshot') {
      // 助手页内嵌工作台抽屉（INLINE-WORKBENCH-1）：宿主按当前助手会话现场构建的快照，
      // 渲染并就地展开；self 形态不渲染该容器（CSS 恒隐藏），零副作用。
      workbenchDrawer.render(msg.snapshot);
      const drawer = document.getElementById('assistantWorkbenchDrawer');
      if (drawer) drawer.hidden = false;
    } else if (msg.type === 'chat_archive_mode') {
      // 归档模式运行时真值：只驱动留存按钮文案（manual 模式按钮兼做归档触发；是否有数据收在容器内）
      historyMenuApi.setArchiveMode(msg.mode);
    } else if (msg.type === 'chat_providers') {
      // MODEL-PICKER-NEW-1：差集先算后换快照；首次快照不标，列表未变的重推自然清空角标。
      // 纯派生态（diffNewProviderNames），不读 cfg_result、不碰 is-active、不进协议。
      const nextNames = (msg.providers || []).map((p) => p.name);
      justAddedProviderNames = diffNewProviderNames(previousProviderNames, nextNames);
      previousProviderNames = nextNames;
      currentProviders = msg.providers || [];
      currentActive = msg.activeName;
      // 更新当前模型名（用于 AI 消息头部标签展示）
      if (currentActive) {
        currentModelName = findActiveProvider()?.displayName || currentActive;
      }
      renderModelPicker();
      // ④ 预算可视化：按当前选中 LLM 的上下文上限实时渲染占用条容量（首轮对话前即有真实上限）
      occupancyView.renderLimit(currentProviders, currentActive);
      dock.resolve(); // 环首次现身（选中模型到达）即接管状态入口，chip 退场（ENTRY-ON-RING-1）
      // ⑤ 上传按钮置灰态（Q3）：唯一来源 = chat_providers 的 vision 投影，本处只转发不判
      imageCapture.setAttachEnabled(findActiveProvider()?.vision === true);
      // 无 Provider 时空态切换为「去配置模型」引导（首次使用关键路径，
      // 避免用户不知道去哪配置而卡在空态）；配置就绪后恢复角色化空态（幂等）
      if (currentProviders.length === 0) {
        emptyStateView.onboarding();
      } else {
        emptyStateView.updateRole(currentRoleName, currentRolePacks);
        emptyStateView.clearOnboardBtn();
      }
      // SSOT 收敛：身份条已删，模型名由输入区 model-picker 触发器单一展示（renderModelPicker 内更新）
    } else if (msg.type === 'chat_role_pack') {
      // textContent 赋值防注入。角色名供 AI 消息头部标签 + 空状态标题 + 输入区角色徽章共用
      // （角色切换已独立到「角色」视图）
      currentRoleName = msg.rolePack;
      currentRoleTraits = msg.traits;
      // 队伍快照：小组会议启动图标数据源（SSOT，内核 rolePackManager.getActiveTeam 截断过滤后下发）
      currentActiveTeam = msg.team ?? null;
      // 输入区左侧徽章：展示当前角色（只读状态，让用户感知当前定位）
      updateRoleBadge();
      // 小组会议启动图标：activeTeam 存在 → 显示，否则隐藏
      updateTeamMeetingIcon();
      // P3（空状态角色化）：角色切换 → 空状态标题/提示随角色生长（避免定位错位）
      emptyStateView.updateRole(currentRoleName, currentRolePacks);
    } else if (msg.type === 'chat_role_packs') {
      // 角色包列表（description 供空状态提示副文案）；切换入口已独立到「角色」视图
      currentRolePacks = msg.packs || [];
      // 回落差异（记录请求名 ≠ 实际激活名）：由宿主单点判定后下发，webview 只显示
      currentUnavailableRolePack = msg.unavailableName ?? '';
      // 若当前角色名未同步到列表（如 displayName 未收录），回退为激活角色的显示名
      if (!currentRoleName && msg.activeName) {
        const activePack = currentRolePacks.find((p) => p.name === msg.activeName);
        if (activePack) currentRoleName = activePack.displayName;
      }
      // 回退补齐后同步徽章（chat_role_packs 可能先于 chat_role_pack 到达）
      updateRoleBadge();
    } else if (msg.type === 'skills_loaded') {
      // 动态技能清单（SSOT 收紧）：与设置面板同一来源，重建下拉列表；整条 DTO 快照透传
      // （含 displayName / disabled / health）——逐字段拷贝会让新字段在第二个消费面静默丢失。
      // 标记只用于显示、**不做拦截**：真源判定在 host（`isSkillDisabled`），webview 拒绝会变假拒绝。
      skillPickerView.setSkills(msg.skills);
      // 会话级钉住回种（单向：元数据 → composer）：宿主在 clear_ok 之后推本消息。
      // 只有 name（不带 DTO）——显示状态按同批 skills 现查（禁用优先），
      // 名字不在清单里 ⇒ 域内渲染灰色「已失效」，**不静默过滤**。
      if (msg.pinnedSkillName) skillPickerView.restorePinned(msg.pinnedSkillName);
    } else if (msg.type === 'file_changes') {
      // 未确认文件改动快照：宿主在**改动集变化**时推 + **webview ready 时补推一次**
      // （两个时机缺一即漏面——只推变化的话，面板重开后常驻条会消失）
      statusBars.updateFileChanges(msg.files);
    } else if (msg.type === 'background_tasks') {
      // 后台任务快照（宿主按事件点推、已内建内容签名去重）→ 空列表即隐藏（无任务零占用）
      statusBars.updateBackgroundTasks(msg.items);
    } else if (msg.type === 'notice') {
      activityDrawerView.showActivity(msg.level, msg.message, undefined, msg.kind);
    } else if (msg.type === 'memory_hits') {
      // HOST-S3-1 / MEM-EVENT-2：记忆命中明细（宿主透明转发内核 memoryRecalled）。
      // 降级单点：hits 缺失/空 = 4.0.x 内核不发明细 → 回落条数提示（notice 同款形态），
      // 宿主不分支（跨 dist 容错收敛在渲染层）。
      if (!msg.hits || msg.hits.length === 0) {
        activityDrawerView.showActivity(
          'info',
          l10n.t('LLM memory lookup matched {0} hits', String(msg.count)),
        );
      } else if (msg.toolCallId) {
        // 主路径：按 toolCallId 收进**对应那次调用**的工具折叠块（一次调用一块，块内按 id
        // 去重——同一次调用重复命中同一记忆只列一次；跨调用各算各的，不互相吞并）。
        const callId = msg.toolCallId;
        const bucket = currentMemoryHitsByCall.get(callId) ?? new Map<string, MemoryHitEntry>();
        for (const h of msg.hits)
          bucket.set(h.id, { name: h.name, source: h.source, contentPreview: h.contentPreview });
        currentMemoryHitsByCall.set(callId, bucket);
        if (!toolRow.attachMemoryHits(callId)) {
          // 目标行尚未进 DOM（时序竞态）→ 数据转入兜底聚合行：信息不丢，位置退回旧行为。
          // 必须把该 callId 在 byCall 里**置空**（不是删键）：删键会让收场重建的
          // `live ?? evidence` 落到证据副本上，同一批命中在工具块与轮次行双写；置空 =
          // 「这次调用的明细已认领，但不在行内渲染」的唯一表达，且空表下 attach 会把
          // 块/徽章一并摘除（幂等重建的空态分支）。
          currentMemoryHitsByCall.set(callId, new Map());
          for (const h of msg.hits)
            currentMemoryHits.set(h.id, {
              name: h.name,
              source: h.source,
              contentPreview: h.contentPreview,
            });
          renderMemoryHits();
        }
      } else {
        // 无配对键（老内核 / 直调）→ 轮次级聚合行（旧落位，不改行为）
        for (const h of msg.hits)
          currentMemoryHits.set(h.id, {
            name: h.name,
            source: h.source,
            contentPreview: h.contentPreview,
          });
        renderMemoryHits();
      }
    } else if (msg.type === 'memory_deleted') {
      // HOST-S3-3 反馈应答：成功 → 全局摘除该记忆（实时聚合 + 已归档轮 DOM——回看时反馈，
      // 只摘当前轮会漏）；失败 → error 提示。宿主侧「取消」不发本消息（settingsPanel 同款契约）。
      if (msg.ok) {
        currentMemoryHits.delete(msg.id);
        // 按调用分组同步摘除：收场重建从 byCall 取数，模型不清则明细会被重新挂回来
        //（表现为「删了又出现」的鬼打墙，用户视角是反馈无效）。
        for (const [callId, bucket] of currentMemoryHitsByCall) {
          if (!bucket.delete(msg.id)) continue;
          // 该调用仍有明细 → 重建块与徽章计数；已清空 → 块与徽章一并摘除（重建器内部处理空态）
          toolRow.attachMemoryHits(callId);
        }
        // 已归档轮的命中行只存在于 DOM（数据随轮固定，不在任何 Map 里）→ 按 id 全局摘除
        document.querySelectorAll<HTMLElement>('[data-memory-id]').forEach((el) => {
          if (el.dataset.memoryId === msg.id) el.remove();
        });
        renderMemoryHits(); // 兜底聚合空则整行摘除（renderMemoryHits 空态分支）
        activityDrawerView.showActivity(
          'info',
          l10n.t('Marked as "not useful"; memory moved to trash (restorable in Memory Management)'),
        );
      } else {
        activityDrawerView.showActivity(
          'error',
          l10n.t('Feedback failed: {0}', msg.message ?? l10n.t('Unknown error')),
        );
      }
    } else if (msg.type === 'image_ingest_result') {
      imageCapture.applyIngestResult(msg); // 图片落盘回执（IMG-2）：chip 换真 / 转拒收态归采集层单点
    } else if (msg.type === 'image_picked') {
      imageCapture.applyPicked(msg); // 文件选择框回执（Q3）：ref 即真相建卡 / 转可见拒收 chip，同归采集层单点
    } else if (msg.type === 'write_confirm_request') {
      // H0 确认审批卡：命令/脚本执行确认（或 guest 写入）→ 渲染卡并回传裁决；多请求已由宿主 FIFO 串行送审（修 S2）
      writeConfirmView.render(msg);
    } else if (msg.type === 'write_confirm_closed') {
      // 请求已终结（裁决 / 超时自动拒绝）→ 收卡；requestId 不匹配即丢弃（当前卡可能已切到更新的请求）
      writeConfirmView.closeIfMatches(msg.requestId);
    }
  }

  /**
   * message 事件监听入口：唯一职责 = 异常兜底 + 可观测输出。
   *
   * 背景：webview 事件监听器内的异常会被宿主**静默吞掉**（既不向 dispatchEvent 传播，也不进
   * 宿主日志），用户只见现象（任务过程不折叠 / 流式光标不消失）不见任何报错——F2 的 NotFoundError
   * 正是这样藏了整轮。此处统一 console.error 暴露堆栈（复制 Extension Host 的 Console 即可定位
   * 现场），纪律同源：既有用户输入渲染兜底「异常不再静默」（见 ensureUserInputVisible 调用点）。
   *
   * 注意：这里只做观测兜底，**不掩盖根因**——根因由 insertPlanItemInOrder 直接子节点限定根治。
   */
  function onMessage(event: MessageEvent<ExtensionToWebviewMessage>): void {
    // 任意下行帧 = 通道活着（判通道而非判内容：帧处理失败另走下面的兜底）
    sendReceipt.noteHostMessage();
    try {
      handleMessage(event);
    } catch (err) {
      // 既有观测兜底保留（根因定位靠 Extension Host Console，不掩盖）——补用户侧非阻断红条，
      // 避免「渲染抛异常 → 冻住/半成品 UI + 零报错」的可见性黑洞（观察点③）。
      console.error('[chatView] 消息处理异常（已兜底，UI 可能不完整）：', err);
      activityDrawerView.showActivity(
        'error',
        l10n.t('UI rendering error; see the developer console for details'),
      );
    }
  }

  window.addEventListener('message', onMessage);
  // 形态是挂载常量：宿主 buildHtml 已把 form 写进 body[data-form]（侧栏恒 self、托管页 assistant）。
  // 这里按骨架补齐同一形态的脚本侧表现（占位 / 图标 / 空态 / 按钮语义 / 状态签）；
  // 无运行时切换消息——形态变化 = 换一个视图挂载，不再原地翻面。
  applyForm(document.body.dataset.form === 'assistant' ? 'assistant' : 'self');

  // 选区复制兜底（Layer A）：挂一次即可，幂等。修复「选中对话记录后 Ctrl+C /
  // 右键 Copy 复制不出」——原生复制在 WebviewView 不可靠，本 guard 在 copy 事件
  // 同步写盘；输入区 <textarea> 选区不计入 getSelection ⇒ 自动放行原生复制。
  installSelectionCopyGuard();

  /**
   * 挂载形态的脚本侧落点（自助 / 助手二选一，随视图挂载调用一次）
   *
   * 三条纪律：
   * - **表现层单点**：两处 hidden（标识图标 / 新建会话按钮）+ 占位文字 + 空态 / 按钮语义 /
   *   状态签，全在这里按挂载形态写入；别在消息分支里各翻一处（漏一处即半套形态）。
   *   标识条与标题条的显隐**不在本函数**：二者走 CSS（body[data-form] 作用域，chatStyles
   *   助手形态段）——首帧即正确形态不闪，等本函数翻 hidden 必闪一帧（0.11.0 首帧纪律）。
   * - **占位原值只认 HTML**：自助占位原文由骨架记下，助手文案由 l10n 取；不另存副本。
   * - **形态是常量**：form 来自骨架的 body[data-form]（宿主 buildHtml 写死），webview 不记、
   *   不猜、不落本地存储，也没有运行时切换消息——换形态 = 换一个视图挂载。
   */
  function applyForm(form: UiForm): void {
    const assistant = form === 'assistant';
    document.body.dataset.form = form;
    // 占位文字唯一产地 = 输入区呈现层（作答态 > 助手形态 > 自助原文），此处只触发刷新
    composer.syncPlaceholder();
    assistantModeIcon.hidden = !assistant;
    // 助手形态里的会话由助手安排：用户侧「＋」不出现（宿主侧另有同一判据的拒收，见
    // chatPanel 的 `new_session` 分支）。切回自助形态即恢复。
    newSessionBtn.hidden = assistant;
    // 空态口径随形态重裁决（emptyStateView 域内单点判形态）：切到助手隐藏自助角色空态，
    // 切回自助恢复角色化空态（updateRole 域内已判形态，此处无分支）
    emptyStateView.updateRole(currentRoleName, currentRolePacks);
    emptyStateView.update();
    // 按钮语义随形态重算：切到助手去掉停止态（微信心智，发送了就脱手）；
    // 切回自助恢复运行时控制（停止/暂停矩阵）
    syncComposer();
    // 顶部状态签随形态收放：切回自助不显示托管状态，切回助手按当前骨架重算
    hostedStatusView.refresh();
  }

  // textarea 自适应高度（Enter 发送 / Shift+Enter 换行）
  // SSOT：高度上限单一真理源 — 从 CSS 令牌(--input-max-h)的计算值读取，
  // JS 与 CSS 共用同一上限，杜绝双源漂移。
  // overflow 动态切换：空内容/未满高时 hidden（无滚动条轨道），超限才 auto
  const inputMaxHeight = parseInt(window.getComputedStyle(input).maxHeight, 10) || 180;
  function autoResize(): void {
    input.style.height = 'auto';
    const h = Math.min(input.scrollHeight, inputMaxHeight);
    input.style.height = h + 'px';
    // 仅当内容超过最大高度时才显示滚动条
    input.style.overflowY = input.scrollHeight > inputMaxHeight ? 'auto' : 'hidden';
  }
  function sendMessage(): void {
    // ask 作答期：底部输入框 = 当前题的作答代理（ASK-DOCK-2 同体卡）。
    // 单一手势：选项只把答案预填进框，**回车 / 发送键**才提交（不再有「记下本题答案」这一击）。
    // 文本不再开新轮（那样内核会在新轮第一次迭代把在途提问整批作废，每题回填 [ASK_ABORTED]）。
    // 判据用复答条自身是否激活（它才是「有哪些题」的真源），骨架相位只作宿主侧兜底。
    if (askDock.isActive()) {
      const raw = input.value.trim();
      // 空文本：提交键此刻本就 disabled（矩阵只认 hasInput），键盘 Enter 也不该造出一条空回答
      if (!raw) return;
      // 先清框再消费：消费路径可能就地预填下一题的草稿，顺序反了会把它擦掉
      input.value = '';
      input.style.height = 'auto';
      input.style.overflowY = 'hidden';
      autoResize();
      reportComposerState(); // 框已清空，宿主侧的「有未发送文本」判据要同步
      const consumed = askDock.submitDraft(raw);
      if (!consumed) {
        // 未消费（本题只能点选、且文本对不上任何选项）：原样还回去，不吞用户已经写下的字
        input.value = raw;
        autoResize();
        reportComposerState();
        activityDrawerView.showActivity(
          'info',
          l10n.t('This question is answered by picking an option above'),
        );
      }
      syncComposer();
      return;
    }
    // 骨架已声明 waiting(ask) 但复答条未激活（旧 bundle / 竞态漏网）：仍拒收，不在中途开新轮。
    if (skeletonState.phase === 'waiting' && skeletonState.reason === 'ask') {
      activityDrawerView.showActivity(
        'info',
        l10n.t('Waiting for answers — answer each question in the card above'),
      );
      return;
    }
    // 引用回复快照（COPY-2 形态优化）：此处**只读**，真正消费必须在三条早退之后——
    // 提前 consume 会让「插话满员 / 图片 blocked / 整轮限额」拒发时静默吞掉引用
    //（快照已清、胶囊仍挂屏 = DOM 与状态分叉，用户重发得重新右键选中）。
    const raw = input.value.trim();
    // IMG-10（2026-10-29 拍板：纯图不激活发送）：拦下是既定行为，但**必须说明原因**——
    // 按钮灰着 + Enter 无反应会被读成「按键失灵」；有无候选图只有采集层知道，故判据外置。
    // 空判据含引用快照：正文为空但挂着引用也算有载荷（引用块本身即内容）。
    if (!raw && !quoteDraft.get()) return imageCapture.explainEmptySend();
    // 插话满员预检（INPUT-LIMIT-1）：满员时宿主整条拒收，若先清框用户文本随警告消失（丢内容=背刺）
    // ⇒ **清框前**用队列投影预检，满员即拒发。paused 带补充 / done 走 chat 不入队，不预检（宿主闸门兜底）。
    const isInterjectRoute = deriveSessionUiState(skeletonState) === 'thinking';
    // 默认档单条上限预检（A8）：与上一条同一条纪律——**清框前**拦，文本留在输入框。
    // 上限只在排队真源（宿主 inputQueue）与镜像常量两处定义；此处读投影条数，不另算容量。
    if (isInterjectRoute && statusBars.getQueuedCount() >= MAX_QUEUED_INPUTS) {
      activityDrawerView.showActivity(
        'info',
        l10n.t(
          'A message is already queued — it will be sent when this turn finishes; remove or supplement it first',
        ),
      );
      return;
    }
    if (isInterjectRoute && statusBars.getPendingCount() >= MAX_PENDING_INTERJECTIONS) {
      activityDrawerView.showActivity(
        'info',
        l10n.t(
          'Pending queue full ({0}) — remove some in the pending area; your text stays in the input',
          String(MAX_PENDING_INTERJECTIONS),
        ),
      );
      return;
    }
    // 图片发送交付（IMG-2）：取图唯一出口 = 采集层（含 D13 判据）；有图发不出去整条拦下并保留输入框与 chip。
    const sendable = imageCapture.resolveSendable(isInterjectRoute);
    if ('blocked' in sendable) {
      activityDrawerView.showActivity('info', sendable.blocked);
      return;
    }
    // IMG-8 整轮预检（清框前）：三维聚合限额（张数/总字节/token），越界 ⇒ 拒发给数字并保留输入框与 chip
    const turnCheck = imageCapture.checkTurnLimits(findActiveProvider()?.limitTokens);
    if (!turnCheck.ok) return activityDrawerView.showActivity('info', turnCheck.message);
    // 提交点（三条早退已全过）：此刻才展开引用块并**消费**快照（consumeFor = 拼接 + 清状态单点）
    const text = quoteDraft.consumeFor(raw);
    input.value = '';
    input.style.height = 'auto';
    input.style.overflowY = 'hidden';
    // 清输入框后按钮语义也要重算（hasInput 变了）
    syncComposer();
    reportComposerState();
    // 提交点立即删草稿键（不等 250ms 防抖）：文本已经交出去了，若这 250ms 内进程退出，
    // 重启会把「已发出的内容」又填回输入框。宿主侧不再做这件事——它在 sendInput 的
    // await 之后删键，运行期插话的 await 可横跨整轮，会连带删掉用户期间新打的草稿。
    vscode.postMessage({ type: 'composer_draft', sessionId: draftOwner, text: '' });
    // 构建消息：send 意图单消息，宿主按相位路由到 chat / interject / 带文本续跑；技能按名注入
    const selectedSkill = skillPickerView.getSelected();
    const payload: WebviewToExtensionMessage = {
      type: 'input' as const,
      // 输入口只有一种语义：宿主按相位自行分流（空闲=新轮 / 运行中=排队，A8）
      kind: 'send' as const,
      text,
      ...(selectedSkill ? { skillName: selectedSkill.name } : {}),
      // 钉住标记随发送上行：草稿期（尚无会话元数据）锁的清单在首条 send 时补落
      // （正常路径已由 `kind='pin'` 即时落盘，此处只是兜底，宿主写同值=幂等）
      ...(selectedSkill ? { skillPinned: selectedSkill.pinned } : {}),
      ...(currentRefs.length
        ? {
            refs: currentRefs.map((r) => ({
              path: r.path,
              kind: r.kind,
              ...(r.range ? { range: r.range } : {}),
              // 钉住态上行：宿主据此把本会话钉住清单写进会话元数据（引用模式仍只带指针）
              ...(r.pinned ? { pinned: true } : {}),
            })),
          }
        : {}),
      // 会话引用（SESSION-REF-1）：只带指针（sid + 标题快照），不携原始对话；
      // 宿主发送前校验 sid 仍存在，缺失项剔除并给可见警告
      ...(currentSessionRefs.length ? { sessionRefs: [...currentSessionRefs] } : {}),
      // 注入型上下文（HOST-CTX-4 ④）：**只声明通道**，不携带任何内容——数据此刻还没取，
      // 宿主收到后在发送时刻采集（保证模型看到的是最新一份）。
      ...(currentInjections.length ? { injections: [...currentInjections] } : {}),
      // 图片附件（IMG-2）：只带已落盘的真值 `ref`（取图单点见上方 resolveSendable）
      ...(sendable.refs.length ? { attachments: sendable.refs } : {}),
    };
    vscode.postMessage(payload);
    // 发出即起表：3 秒内一条宿主下行帧都没有 = 通道可疑，必须让用户看见（不许静默丢）
    sendReceipt.arm();
    // 注入 chip 发送后无条件清（HOST-CTX-4 ③）：瞬态数据无「钉住」语义，留着等于每轮悄悄塞一份
    currentInjections = [];
    activeFileTokens = pendingActiveFileTokens = undefined;
    attachmentRowView.hideInjectionReceipt();
    // 引用发送后处置（判据 = chip 的 pinned）：未钉住的即消费清除；钉住的常驻，下一轮仍随消息发出
    currentRefs = currentRefs.filter((r) => r.pinned);
    // 会话引用无钉住语义：发送即清（与注入 chip 同一条「瞬态」纪律）
    currentSessionRefs = [];
    renderAttachmentRow();
    // 图片 chip 发送后整批收场（IMG-2）：留着会变成下一轮的重复附件（图已在数据目录）
    if (sendable.refs.length > 0) imageCapture.clear();
    // 技能同一 pinned 判据：默认不钉住 ⇒ 发送即清；钉住常驻（域内含重绘）
    skillPickerView.afterSend();
  }
  // 发送按钮：空闲 = 发送；生成中 = 停止（按钮已切为停止方块）；暂停中 = 继续。
  // 生成中插话走 Enter（见下方 keydown，不经此分支）。
  send.addEventListener('click', () => {
    // 停止是唯一硬出口（STOP-HARD-1）：判据不只「按钮有没有 loading class」——
    // class 与骨架相位可能失步（异常/半收场），那时旧判据会落进空发送分支：
    // 空输入被 explainEmptySend 拦下 = 点了完全没反应。界面只要认为在跑（thinking /
    // paused）、且没有待发文字，点它就是停止。两条例外都保留原有能力：
    //   · 作答态 (is-asking)：按钮是「记录 / 提交」，不是停止；
    //   · 有文字：运行中 = 插话、暂停中 = 带补充续跑（走 sendMessage 由宿主按相位路由）。
    const asking = document.body.classList.contains('is-asking');
    const phase = deriveSessionUiState(skeletonState);
    const running = phase === 'thinking' || phase === 'paused';
    if (!asking && (send.classList.contains('loading') || (running && input.value.trim() === ''))) {
      vscode.postMessage({ type: 'stop' });
    } else {
      // done / thinking + 有输入：统一走 sendMessage，宿主按 turn 相位路由
      sendMessage();
    }
  });
  // pauseBtn 双态语义：thinking 发 pause（暂停 / 取消暂停）；paused 发 resume（继续，或带补充续跑）。
  pauseBtn?.addEventListener('click', () => {
    if (deriveSessionUiState(skeletonState) === 'paused') {
      // paused 态：根据输入框内容决定是纯续跑还是带补充续跑
      if (input.value.trim()) {
        // 有输入：走 sendMessage（宿主层根据状态路由到 resumeExecution 带补充）
        sendMessage();
      } else {
        // 空输入：纯续跑
        vscode.postMessage({ type: 'input', kind: 'resume' });
      }
    } else {
      // thinking 态：暂停 / 取消暂停（宿主 handlePause 根据 isPausePending 自动切换）
      vscode.postMessage({ type: 'pause' });
    }
  });
  /**
   * HOST-CTX-1：@ 提及触发点（键入 @ 时的光标位，用于挂载成功后精准撤除该字符）
   *
   * 声明**先于**下方 keydown 监听器注册（HOST-CTX-11：曾置于监听器之后，虽因回调晚于
   * 声明执行而运行时安全，但任何在「注册监听」与「声明」之间插入的同步派发都会踩 TDZ
   * 崩——声明挨着使用点放，不赌执行时序）。
   */
  let mentionTriggerOffset: number | null = null;

  input.addEventListener('keydown', (e) => {
    // isComposing 守卫：中文输入法组合确认（如打字中途按 Enter 选字）不误触发发送
    if (e.isComposing) return;
    // HOST-CTX-1：键入 @ → 请求宿主开文件 QuickPick（多选，选中即挂引用 chip，不注入内容）。
    // '@' 先留在正文（用户 Esc 取消时文本无扰动、想打 @ 字符零骚扰）；宿主确认挂载
    // （addRef source='mention'）后才按触发点撤除。默认的 Enter 发送分支不受影响。
    if (e.key === '@') {
      // selectionStart 在 keydown 期 = '@' 尚未落入文本（keydown 先于字符插入），
      // 故触发点就是当前光标位；记录之，mention_attached 时按此处撤除。
      mentionTriggerOffset = input.selectionStart;
      vscode.postMessage({ type: 'mention_open' });
      return; // 不 preventDefault：让 '@' 正常落入文本（取消场景文本无扰动）
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('input', (e) => {
    autoResize();
    // 作答期：输入框就是当前题的草稿（点选项预填后手改也走这里，选项的「已选」态随之脱落）
    if (askDock.isActive()) askDock.noteDraft(input.value);
    // 手改一个字符 ⇒ 与选项标签不再逐字相同 ⇒ 「来自选项」标记自动脱落
    syncPickedMark();
    // 输入内容变化时，按钮语义（classList 图标）和 disabled 态都要重算
    syncComposer();
    reportComposerState();
    // HOST-CTX-13：@ 提及的**兜底触发路径**（中文输入法 / 粘贴）。
    // 根因：上方 keydown 路径的判据是 `e.key === '@'`——那是**按键事实**，依赖键盘布局与 IME 行为。
    // 中文输入法插入的 @ 不保证走这条路（IME 可能吞掉 keydown 或上报 'Process'/'Unidentified'），
    // 粘贴 @ 则根本不产生 keydown ⇒ 真机实测「需要英文 @ 才有反应」。判据改为**文本事实**：光标前一个字符恰为 '@'。
    // 为何两条路径并存（而非只留 input）：keydown 期 selectionStart 即 '@' 落点（字符尚未插入），offset 语义直接；
    // input 期字符已插入，要减 1。保留 keydown 作快路径，input 兜住它漏掉的场景。双触发由宿主
    // `_mentionQuickPickOpen` in-flight 守卫拦掉（HOST-CTX-11 的守卫在此成为复用地基——不新建第二套防抖机制）。
    // 为何要 inputType 判据：删除文本同样触发 input，若光标恰好停在 '@' 前会把「删到 @ 前面」误判成「插入 @」。
    // 只认 insert 家族（insertText / insertCompositionText / insertFromPaste / …）即可精确表达「刚刚有个字符被放进来」。
    const ie = e as InputEvent;
    if (typeof ie.inputType === 'string' && ie.inputType.startsWith('insert')) {
      const at = input.selectionStart - 1;
      if (at >= 0 && input.value[at] === '@') {
        mentionTriggerOffset = at;
        vscode.postMessage({ type: 'mention_open' });
      }
    }
  });

  /**
   * HOST-CTX-1：撤掉触发 @ 提及的那个 '@' 字符（宿主确认挂载后调用）
   *
   * 判据（不猜）：触发时记录的光标位有效、该位置**恰好是 '@'**——keydown 期
   * selectionStart 就是 '@' 的落点（尚未落入），故直接按索引比对；文本已被用户编辑过
   * （offset 失效）时原样不动。只删一个字符，恢复光标到删除位。
   *
   * HOST-CTX-11 订正「判据三重」的夸大：三条 guard 里真正带语义的**只有落点校验**
   * （`input.value[at] !== '@'`）——另两条（null / 越界）删掉行为等价：`at` 为 null 或
   * 越界时 `input.value[at]` 得 undefined，落点校验同样拦住。故守卫强度配得上「缺一不删」
   * 的只有第三条，而它此前**零测试**（实测：删掉该行 → chatView 448 例全绿）。测试已补
   * （offset 失效 / 越界两例），此处保留前两条是廉价纵深，不是「三重」同权。
   */
  function removeMentionAt(): void {
    const at = mentionTriggerOffset;
    if (at === null || at < 0 || at >= input.value.length) return; // 无记录 / 越界：不猜（纵深，等价于落点校验）
    if (input.value[at] !== '@') return; // 落点已变（用户编辑过）：不猜（唯一语义判据，有守卫）
    input.value = input.value.slice(0, at) + input.value.slice(at + 1);
    mentionTriggerOffset = null; // 一次性：撤完即清，防后续 addRef 误删同一位置
    input.focus();
    const caret = at;
    input.setSelectionRange(caret, caret);
    autoResize();
    syncComposer();
    reportComposerState(); // 删 @ 也是文本变化（可能删空），宿主判据要跟着翻转
  }

  // 历史菜单（会话记录 / 留存区）：渲染、分组与搜索状态收口于 historyMenuView（HOST-SPLIT-1
  // chatView 第 2 刀，域外置工厂；开合/外部收起/Escape/条目委托由 initDropdowns treedd 组件
  // 管理，本域只管数据——协作与分组形态论证见该模块头）。tab/search 监听随元素归属入容器
  //（方案 §2.2 判据）；historyBtn 监听留本文件：同元素双监听器（treedd 开合）顺序敏感，原位置零变化。
  const historyMenuApi = createHistoryMenuView({
    document,
    menuEl: historyMenu,
    tabRecent: historyTabRecent,
    tabArchived: historyTabArchived,
    tabHosted: historyTabHosted,
    archivedCountEl: historyArchivedCount,
    searchInput: historySearch,
    entryBadge: document.getElementById('historyPendingBadge') as HTMLElement,
    postMessage: (msg) => vscode.postMessage(msg),
  });

  // 标题条按钮：改名笔 / 新建「＋」（分叉统一收敛到消息底部——任意 LLM 回答处可分叉，标题条不再冗余入口）
  renameSessionBtn.addEventListener('click', () => vscode.postMessage({ type: 'rename_request' }));
  newSessionBtn.addEventListener('click', () => vscode.postMessage({ type: 'new_session' }));
  // 助手形态标识条上的工作台入口：只转达点击——「看哪一条会话」的选座判据全在宿主
  // memora.openWorkbench（webview 不得自己挑会话，否则是第二真理源）
  assistantWorkbenchBtn.addEventListener('click', () => {
    if (shouldOpenWorkbench(document)) vscode.postMessage({ type: 'assistant_open_workbench' });
  });
  // ASSISTANT-UI-DECLUTTER-1：重置接线已随按钮移入抽屉 deps.onReset（见上 createAssistantWorkbenchDrawer），
  // 宿主侧确认 + 删除 + 回空态不变；本层不再持有身份条按钮引用。
  // 历史按钮：开合由 treedd 管理（initDropdowns），本层只负责「打开时重置浏览态并请求最新列表」
  //（动作体收口于容器 openFresh；「视图重置挂打开时机、不挂数据下发」的论证见容器模块头 ②）
  historyBtn.addEventListener('click', () => {
    historyMenuApi.openFresh();
  });

  // 任务常驻条（合并单轨）：点击头部展开/收起锚定浮层；浮层轻交互——
  // 点击浮层外区域收起（非 modal：看进度时需同时看正文，故不遮罩全屏）。
  // 监听器**留在本文件**：注册时机与顺序保持原样（匿名监听器原本就未随 dispose 移除），
  // 拆分刀不改时序面，只把内部调用换成容器窄接口。
  const planBarHead = document.getElementById('planBarHead');
  planBarHead?.addEventListener('click', () => {
    planBar.toggleExpanded();
  });
  document.addEventListener('click', (e) => {
    if (planBar.isExpanded() && !planBar.containsTarget(e.target as Node)) {
      planBar.collapse();
    }
  });
  // Esc 收起对齐 dropdown 族键盘契约（dropdown.ts 同款）：展开态任意焦点位置均可关，
  // 仅展开态生效，不干扰输入框（输入框 Esc 无既有语义）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && planBar.isExpanded()) {
      planBar.collapse();
    }
  });

  // 空状态示例提问 chips：点击填入输入框并聚焦。
  // 事件委托于 document，兼容 emptyStateView 动态渲染的 chips（角色切换后新增元素）。
  function onDocumentClick(e: Event): void {
    const chip = (e.target as HTMLElement).closest<HTMLElement>('.suggestion-chip');
    if (!chip) return;
    const prompt = chip.dataset.prompt || '';
    input.value = prompt;
    input.style.height = 'auto';
    input.focus();
    autoResize();
    syncComposer(); // 程序化回填不触发 input 事件，须手动同步可用性与按钮语义
    reportComposerState(); // 引用 chip 回填同样要让宿主知道「输入框里已有字」
  }
  document.addEventListener('click', onDocumentClick);

  // 派活会话卡两段点击委托（折叠闩 + 切会话带 turn 锚）收口于 helper，避免本文件再涨行。
  initDispatchCardClicks(document, (msg) => vscode.postMessage(msg));

  // 下拉菜单：显式回调映射替代原 window.__xxx 全局函数名（去全局污染）
  // 键名与 buildDropdownHtml 的 data-on-select 属性值一一对应。
  // toolbar 为模型选择器（角色切换独立到「角色」视图）
  initDropdowns(document, {
    __modelPickerOnSelect: (id) =>
      id === '+add-provider'
        ? vscode.postMessage({ type: 'open_settings_tab', tab: 'config', addProvider: true })
        : vscode.postMessage({ type: 'chat_set_provider', name: id }),
    // 历史下拉：条目（.treedd__item）点击 → 加载该会话（host 切入并回放，SSOT 剪枝 v2）
    __historyOnSelect: (id) => vscode.postMessage({ type: 'switch_session', sessionId: id }),
    // 加号面板（COMPOSER-PLUS-FLAT-1）：技能名与清除项走同一委托，分流到技能域；两个动作项复用既有入口。
    // 技能 → select（含 __clear_skill；token 撤除、钉住落盘都在域内，零新状态）；
    // image → 触发既有常驻按钮（置灰跳设置仍归 imageCapture，不复制判据）；
    // file  → mention_open（菜单路径无 @ 落点，removeMentionAt 落点校验自动 no-op）。
    __composerPlusOnSelect: (id) => {
      if (id === 'image') imageAttachBtn?.click();
      else if (id === 'file') vscode.postMessage({ type: 'mention_open' });
      else skillPickerView.select(id);
    },
  });

  /**
   * 引用文本 → 输入区胶囊（COPY-2 出口单点）：右键引用选区 / hover「引用此气泡」整条
   * 三入口共用同一出口，避免「谁引用、怎么落胶囊」散在多处漂移。
   * 语义边界仍以 quoteDraft 为真源——文本快照，不进协议、不跨切换残留。
   */
  function applyQuote(text: string): void {
    quoteDraft.set(text);
    renderAttachmentRow();
    input.focus();
  }

  // ─── 右键语义菜单（COPY-2 · Layer B）───
  // 项表外置 `components/contextMenuItems`：表是数据（8 条 when/run），长在视图函数体里会与
  // prettier / max-lines 互相顶牛。此处只注入依赖；场合命中判据仍在 resolveContextMenuCtx 单点。
  // 锁态用**取值函数**而非布尔快照——菜单在弹出时判定，快照会按打开前的旧态显示。
  const contextMenuController = initContextMenu(
    document,
    createContextMenuItems({
      copy: copyText,
      quoteReply: applyQuote,
      post: (m) => vscode.postMessage(m),
      isLocked: () => sessionControlsLocked,
    }),
  );

  // 角色徽章点击 → open_settings_tab(roles)（host 打开设置面板「角色」选项卡，导航单点）。
  // 拍板 2（2026-10-13）：**运行时不禁用**——跳界面不改变任何状态，禁 = 挡无害操作；也不挂
  // updateSessionControlsLock 收口——该锁语义 = 「禁用会重写会话文件的结构动作」（截断 / 分叉），
  // 导航（新建 / 切历史 / 重命名）不属于此类，塞进去即语义污染。权限面如实声明：运行时切换能力
  // **本就可及**（内核 switchRolePack 对话中允许，自动匹配依赖它，设置面板「设为当前」无 busy
  // 守门），本入口只是补上「发现性」，未放宽也未收紧任何切换权限。
  roleBadge?.addEventListener('click', () => {
    vscode.postMessage({ type: 'open_settings_tab', tab: 'roles' });
  });

  /** 接收宿主推送的引用（右键「添加到对话」）：合并去重后渲染气泡行。
   * SSOT = currentRefs 数组；去重判据 = `refKeyOf`（**含行区间**，与宿主缓冲同源）：
   * 整文件与其某段选区是**两条**引用，按 path 去重会让后加的那条静默失效。 */
  function addRefs(refs: ChatRef[]): void {
    const seen = new Set(currentRefs.map(refKeyOf));
    for (const r of dedupeRefs(refs)) {
      const key = refKeyOf(r);
      if (!seen.has(key)) {
        // 新挂载默认不钉住（发完即清）；已存在的走上面 seen 分支，不会重置其 pinned
        //（保留用户已钉的锁）。区间经归一后才入列：非法区间一律降级为整文件引用。
        // 宿主回种（切会话）时带 pinned / missing —— 回种是元数据的单向投影，必须原样接住，
        // 否则「切回来锁就没了」，missing 也会被吞成普通引用。
        const range = normalizeRefRange(r.range);
        currentRefs.push({
          path: r.path,
          kind: r.kind,
          ...(range ? { range } : {}),
          pinned: r.pinned === true,
          ...(r.missing ? { missing: true } : {}),
        });
        seen.add(key);
      }
    }
    renderAttachmentRow();
  }

  /**
   * 会话级钉住清单即时上报（`input.kind='pin'`，**不发送任何消息**）
   *
   * 锁是动作、动作即报到：已建立会话时宿主收到即写会话元数据，不等发送。
   * ⚠️ 草稿期（会话尚未建立、无元数据载体）的加锁**不会落盘**——要等首条消息把草稿
   * flush 成会话后由宿主补落；「草稿期锁了、没发就关窗」会白锁（已知限制）。
   * 载荷只带指针（chatView 自己就是编辑面真源）：引用的 `pinned` 已随 ChatRef 上行，
   * 技能是单槽 ⇒ 只带当前名 + 钉住标记。**本函数不做任何持久化**——元数据是唯一持久面。
   */
  function persistPins(): void {
    const skill = skillPickerView.getSelected();
    vscode.postMessage({
      type: 'input',
      kind: 'pin',
      refs: currentRefs.filter((r) => r.pinned),
      skillName: skill?.name,
      skillPinned: skill?.pinned,
    });
  }

  // 图片采集层（粘贴 / 拖入 / 上传按钮）：采集即写盘（Q1）——校验通过当场上行
  // `image_ingest`，宿主回执经 handleMessage 转 `applyIngestResult` 把 chip 提案值换真。
  // ⚠️ 本层不持行容器（图片行已于 2026-11-11 并入附件行）：候选一变就 `renderAttachmentRow`
  // 整行重绘，行显隐/清空只由 attachmentRowView 判（一个行只能有一个写入者）。
  const imageCapture = createImageCapture({
    doc: document,
    input,
    dropZone: inputWrap,
    post: (msg) => vscode.postMessage(msg),
    notice: (text) => activityDrawerView.showActivity('info', text),
    attachBtn: imageAttachBtn,
    onChange: () => renderAttachmentRow(),
  });

  // 附件行（活动文件 / 注入 / 图片 / 引用回复胶囊 + 引用 chip 编排 + 注入回执）渲染域外置
  // `attachmentRowView`：状态真源全在本闭包，每次重绘只传一份快照，交互经回调回流改真源。
  const attachmentRowView = createAttachmentRowView({
    document,
    row: refChipRow,
    receipt: injectionReceipt,
    post: (m) => vscode.postMessage(m),
    onRemoveInjection: (source) => {
      currentInjections = currentInjections.filter((s) => s !== source);
      renderAttachmentRow();
    },
    // 图片 chip 仍由采集层产 DOM，插在哪由附件行决定（引用组必须连续，见模块头）
    appendImageChips: (parent) => imageCapture.appendChips(parent),
    refHandlers: {
      // 载荷只带协议字段（钉住态不随 open_ref 上行）
      onOpen: (ref) => vscode.postMessage({ type: 'open_ref', ref }),
      onTogglePin: (ref) => {
        // 按身份键匹配（非 path）：同文件不同选区是两条引用，按 path 会一并翻转
        const key = refKeyOf(ref);
        currentRefs = currentRefs.map((r) =>
          refKeyOf(r) === key ? { ...r, pinned: !r.pinned } : r,
        );
        persistPins();
        renderAttachmentRow();
      },
      // 同 pin：按身份键过滤（非 path），否则删一条会带走同 path 的另一条选区引用
      onRemove: (ref) => {
        const key = refKeyOf(ref);
        currentRefs = currentRefs.filter((r) => refKeyOf(r) !== key);
        persistPins();
        renderAttachmentRow();
      },
      // 范围只清引用（活动文件 / 注入 chip 各有语义，不牵连）；pinned 一并清——与 ✕ 一致
      onClearAll: () => {
        currentRefs = [];
        persistPins();
        renderAttachmentRow();
      },
    },
    // 会话引用移除：真源过滤后整行重绘（无上行——会话引用不落盘、不进元数据）
    onRemoveSessionRef: (ref) => {
      currentSessionRefs = currentSessionRefs.filter((r) => r.sessionId !== ref.sessionId);
      renderAttachmentRow();
    },
  });

  /** 附件行重绘：从本闭包取状态快照交给渲染域（引用回复草稿胶囊 / 图片候选数同批取） */
  function renderAttachmentRow(): void {
    attachmentRowView.render({
      activeFile,
      activeFileTokens,
      injections: currentInjections,
      // 图片真源在采集层：这里只取候选计数供行显隐判据（不复制候选数组）
      imageCount: imageCapture.accepted.length + imageCapture.rejected.length,
      refs: currentRefs,
      sessionRefs: currentSessionRefs,
      quoteChip: quoteDraft.chip(),
    });
  }

  // 行元素在脚本加载时已存在；窗口尺寸变化只影响是否溢出，
  // 重算一次边缘类即可——不为「侧栏拖宽」引入 ResizeObserver（Chat 面板拖宽不触发
  // window resize，但此时行内也不滚动，渐隐最多残留到下次滚动/重渲染，代价可接受）。
  // 技能 chip 行的单轨绑定随域移入 `skillPickerView`（工厂创建即绑）；此处只绑附件行
  // （引用 / 活动文件 / 注入 / 图片共用同一行，2026-11-11 汇流后只有这一条）
  bindSingleTrackRow(refChipRow);
  window.addEventListener(
    'resize',
    () => {
      skillPickerView.refreshEdges();
      syncRowEdges(refChipRow);
      // 大纲条（HOST-NAV-1）：视口高变 ⇒ 压密预算重算。sync 内 applyMetrics 总会跑，
      // 故即便轮数/签名未变，也会按新预算重排条列（与上面两行同一 resize 拍子）。
      roundNavController.sync();
    },
    { passive: true },
  );

  /** 润色按钮事件绑定：对输入框内容进行润色（图标按钮，无文本） */
  if (polishBtn) {
    polishBtn.addEventListener('click', () => {
      const text = input.value.trim();
      if (!text) return;
      polishBtn.classList.add('loading');
      polishBtn.setAttribute('aria-busy', 'true');
      const requestId = `${polishViewNonce}-${++polishRequestSeq}`;
      activePolishRequestId = requestId;
      vscode.postMessage({ type: 'polish_input', text, requestId });
    });
  }

  // 复答条渲染（真源 = turn_update.state 的 waiting/ask）
  // 形态：固定槽 #askDock 贴在输入区上方，消息流不留交互卡；questions 来自
  // turn_update.state.questions（宿主 postTurnUpdate 投影派生，非独立消息载荷）。
  function renderAskPhase(questions: PendingQuestionDto[]): void {
    // 挂起批次收口：提问定型 = 本批工具不再执行，未升级预告行退场（幽灵块防残留）
    toolRow.dropStalePendingToolRows();
    askDock.render(questions);
    // ask 挂起 = 本轮确定会续跑：把当前活动 assistant 块登记为续写锚。
    // 为什么必须在这里重设：`pausedAssistantEl` 会被视图重建（`resetChatView`）与中断收场清空，
    // 而续跑的 meta 只认这个锚——锚一缺就落「无锚兜底」建续接骨架，同一轮长出第二个角色名头块
    // （真机症状：ask 作答后出现两行「角色名 · 模型名」）。
    // 复答条渲染是本轮「等作答→必续跑」的唯一信号点；判据仍是「当前块在线」，
    // 不因复答条总能渲染就把悬空块也登记成锚（会指到已脱离文档的旧块上）。
    if (activeAssistantEl?.isConnected) pausedAssistantEl = activeAssistantEl;
  }

  // 首屏刷新
  emptyStateView.update();
  updateRoleBadge(); // 输入区角色徽章（首屏可能有历史推送的角色名）
  emptyStateView.updateRole(currentRoleName, currentRolePacks); // P3：空状态文案随当前角色生长（首屏可能已有角色推送）
  renderModelPicker();
  syncComposer(); // 初始输入为空 → 发送按钮禁用（输入后经 input 事件恢复）

  // 通知 extension：脚本已就绪、监听器已注册，可安全回放会话
  // （消除折叠/展开重建 HTML 时，消息在监听器注册前到达而被丢弃的竞态）
  vscode.postMessage({ type: 'ready' });

  // ─── 可销毁：移除全局监听器 + 清理全部定时器（测试环境隔离 / 页面卸载复用） ───
  // 根因：createChatView 在 window / document 上注册全局监听且内部持有多个定时器，
  // 若无显式销毁，单测每个 mountChatView 都会累积泄漏的监听器（跨测试污染 DOM），
  // 表现为「单独跑全绿、整包跑偶发红灯」的非确定性 flake。
  function dispose(): void {
    window.removeEventListener('message', onMessage);
    document.removeEventListener('click', onDocumentClick);
    if (streamRenderTimer) clearTimeout(streamRenderTimer);
    if (archivingFallbackTimer !== undefined) clearTimeout(archivingFallbackTimer);
    pendingWaitView.dispose();
    if (toolElapsedTimer !== undefined) clearInterval(toolElapsedTimer);
    activityDrawerView.dispose(); // 瞬态条撤出计时器随活动抽屉域收口（第 4 刀）
    statusBars.dispose(); // 三挂载条 DOM 随状态条域收口（第 6 刀）
    imageCapture.dispose(); // 采集层监听器（paste / dragover / drop）必须随 view 收干净
    contextMenuController.dispose(); // 右键菜单 document 级监听随 view 收干净（COPY-2）
    writeConfirmView.dispose(); // 审批卡倒计时定时器随域收口（C-3 域外置）
  }

  return { dispose };
}
