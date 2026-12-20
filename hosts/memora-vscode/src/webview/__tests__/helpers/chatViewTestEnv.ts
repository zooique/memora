/**
 * chatView 测试共享基建（防对拍测试复制夹具成双份真相）
 *
 * 单一真源：`createChatView` 依赖的 HTML 骨架、挂载/分发辅助只在此一份，
 * `chatView.test.ts` 与 `runtimeReplayParity.test.ts` 均从本模块 import——
 * 若 createChatView 增删 DOM 引用，只改这一处，两份测试同步生效。
 */

// @vitest-environment jsdom 不在此标注：jsdom 环境由导入方测试文件的
// `@vitest-environment jsdom` 决定（本文件被测试文件 import，随宿主环境运行）。

import { afterEach, vi } from 'vitest';
import type { TurnState } from '../../../shared/protocol.js';
import { createChatView } from '../../scripts/chatView.js';

/** 覆盖 createChatView 全部 getElementById 引用的最小 HTML 骨架 */
const HTML = `
  <!-- 助手形态顶部身份条：与生产骨架同步（body 顶部第一个元素、无 hidden 属性，
       显隐走 CSS）；#assistantWorkbenchBtn 是工作台的唯一侧栏入口 -->
  <div id="assistantModeBar" class="assistant-mode-bar">
    <span class="assistant-mode-bar__tag"><span class="assistant-mode-bar__dot" aria-hidden="true"></span>Assistant mode</span>
    <span id="assistantState" class="assistant-mode-bar__state" hidden></span>
    <button id="assistantWorkbenchBtn" class="assistant-mode-bar__link" type="button">Workbench</button>
  </div>
  <!-- 助手页内嵌工作台抽屉（INLINE-WORKBENCH-1）：与生产骨架同步 -->
  <section id="assistantWorkbenchDrawer" class="assistant-workbench-drawer" hidden></section>
  <div id="sessionTitleBar" class="session-title-bar">
    <!-- title 与生产骨架同步：只挂内层标题文本（容器级 title 会被无 title 后代继承，历史菜单条目悬停误显示） -->
    <span id="sessionTitleText" title="当前会话"></span>
    <button id="renameSessionBtn"><span class="btn-icon" data-icon="edit"></span></button>
    <span class="session-title-bar__spacer"></span>
    <button id="newSessionBtn"><span class="btn-icon" data-icon="plus"></span></button>
  </div>
  <div id="historyDd" class="treedd session-history" data-treedd data-on-select="__historyOnSelect">
    <button id="historyBtn" class="treedd__trigger"><span class="btn-icon" data-icon="history"></span><span id="historyPendingBadge" class="session-history__entry-badge" hidden></span></button>
    <!-- 镜像生产 DOM 结构（分组切换器 + 搜索框 + 条目容器同级；tab/搜索框不带 .treedd__item） -->
    <div class="treedd__menu">
      <div id="historyTabs" class="session-tabs" role="tablist">
        <button id="historyTabHosted" class="session-tab" type="button" role="tab" aria-selected="false" data-view="hosted">助手</button>
        <button id="historyTabRecent" class="session-tab is-active" type="button" role="tab" aria-selected="true" data-view="recent">我的</button>
        <button id="historyTabArchived" class="session-tab" type="button" role="tab" aria-selected="false" data-view="archived">留存<span id="historyArchivedCount" class="session-tab__count"></span></button>
      </div>
      <input id="historySearch" class="session-search" type="text" placeholder="搜索会话（标题 / 主题 / 摘要）" autocomplete="off" />
      <div id="historyMenu"></div>
    </div>
  </div>
  <div id="planBar" class="plan-bar" hidden>
    <button id="planBarHead" class="plan-bar__head" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="planBarPanel">
      <span id="planBarCount" class="plan-bar__count"></span>
      <span class="plan-bar__progress"><span id="planBarFill" class="plan-bar__fill"></span></span>
      <span id="planBarCurrent" class="plan-bar__current"></span>
      <span id="planBarChevron" class="plan-bar__chevron" aria-hidden="true"></span>
    </button>
    <div id="planBarPanel" class="plan-bar__panel" hidden></div>
  </div>
  <div id="activityBar" class="activity-bar" hidden></div>
  <div id="messages">
    <div id="emptyState" class="empty-state" hidden>
      <div id="emptyTitle" class="empty-title"></div>
      <div id="emptyHint" class="empty-hint"></div>
      <div id="emptySuggestions" class="empty-suggestions"></div>
    </div>
  </div>
  <!-- 镜像生产 DOM：瞬态提示浮层槽（UI-TOAST-1，与 chatPanel.ts 骨架同位置同 id） -->
  <div id="activityToastSlot"></div>
  <!-- 镜像生产 DOM：会话大纲导航条外壳（HOST-NAV-1），条列/浮层由脚本动态构建 -->
  <div id="roundNav" class="round-nav" hidden>
    <div class="round-nav__track"></div>
    <div class="round-nav__panel"><div class="round-nav__list"></div></div>
  </div>
  <!-- 镜像生产 DOM：审批卡归位在输入区紧上方、与 #messages 同级（2026-10-05 修复「卡挂
       滚动容器内不可见」）。本夹具是生产 buildHtml 的手工镜像，结构守卫另由源码级用例锁定。 -->
  <div id="writeConfirmCard" class="write-confirm-card" hidden>
    <div class="write-confirm-card__body">
      <div class="write-confirm-card__head">
        <span class="write-confirm-card__tool" id="writeConfirmTool"></span>
        <span class="write-confirm-card__path" id="writeConfirmPath"></span>
      </div>
      <div class="write-confirm-card__desc" id="writeConfirmDesc"></div>
      <div class="write-confirm-card__countdown" id="writeConfirmCountdown" hidden></div>
      <details class="write-confirm-card__diff">
        <summary>查看内容</summary>
        <pre id="writeConfirmDiff"></pre>
      </details>
      <!-- 等待态提示（2026-10-05 P5 落地 A）：与生产 chatPanel.ts 骨架同步 -->
      <div class="write-confirm-card__hint" id="writeConfirmHint" hidden></div>
      <div class="write-confirm-card__actions">
        <button id="writeConfirmReject" class="write-confirm-card__btn write-confirm-card__btn--reject">拒绝</button>
        <button id="writeConfirmOk" class="write-confirm-card__btn write-confirm-card__btn--ok">确认</button>
      </div>
    </div>
  </div>
  <!-- 镜像生产 DOM：状态抽屉静态骨架（C1）——chip 入口 + panel 两段（控件/时间），
       时间线 #activityDetail 静态固定在 panel 内、不再随瞬态条搬运。 -->
  <button id="dockChip" class="status-dock__chip" type="button" title="状态与活动" aria-expanded="false" hidden></button>
  <div id="dockPanel" class="status-dock__panel" hidden>
    <div id="dockControls" class="status-dock__controls" hidden></div>
    <div id="activityDetail" class="status-dock__timeline">
      <div id="activityList" class="activity-list"></div>
      <div id="activityMetricsEmpty" class="activity-metrics-empty">
        <span>指标默认隐藏（开发者调试信息）。</span>
        <button id="activityMetricsEmptyOpen" class="activity-metrics-empty__open" type="button">在设置中开启</button>
      </div>
      <div id="activityMetrics" class="activity-metrics" hidden></div>
    </div>
  </div>
  <div id="inputBar">
    <button id="scrollToBottomBtn" class="scroll-to-bottom" hidden><span class="btn-icon" data-icon="scroll-bottom"></span></button>
    <div id="inputWrap">
      <!-- 镜像生产 DOM：提问区（ASK-DOCK-2 同体卡）是输入卡片内部的首段，不是独立浮条；
           题面/选项/x 由 askDockView 动态构造，提交手势只有本卡片下方的发送键。 -->
      <section id="askDock" class="ask-dock" hidden aria-live="polite"></section>
      <!-- 与生产骨架同步：附件行在 inputWrap 内、textarea 上（P6 骨架双源同挪纪律） -->
      <div id="skillChips" class="skill-chip-row" hidden></div>
      <!-- 附件行：活动文件 / 注入 / 图片 / 引用回复 / 引用 chip 单点渲染（图片行已并入，2026-11-11） -->
      <div id="refChips" class="skill-chip-row" hidden></div>
      <!-- 输入框包裹层 + 左侧助手图标（生产同构：默认 display:contents / 图标 hidden） -->
      <div id="inputBox" class="input-box">
        <span id="assistantModeIcon" class="assistant-mode-icon" aria-hidden="true" hidden><span data-icon="assistant"></span></span>
        <textarea id="input" placeholder="@ to reference files, / to pick a skill; Enter to send, Shift+Enter for newline"></textarea>
      </div>
      <div id="inputFooter">
        <div class="composer-row composer-row--actions">
          <div class="composer-actions">
            <div class="treedd composer-plus treedd--capsule" data-treedd data-on-select="__composerPlusOnSelect"><button class="treedd__trigger" title="添加到消息" aria-label="添加到消息" aria-haspopup="menu"></button><div class="treedd__menu" role="menu"><div class="skill-picker"></div><div class="treedd__divider"></div></div></div>
            <div class="treedd model-picker treedd--capsule" data-treedd data-on-select="__modelPickerOnSelect"><button class="treedd__trigger"></button><div class="treedd__menu"></div></div>
            <!-- 润色按钮：消费侧 getElementById('polishBtn') 带 null 守卫，缺它不会崩但整条
                 润色链路（点击→loading 态→回填）在夹具里恒不执行＝静默失测（P6 守卫锁此id）。 -->
            <button id="polishBtn" class="polish-btn-icon" title="润色输入内容" aria-label="润色"><span class="btn-icon" data-icon="sparkle"></span></button>
            <!-- 上传图片按钮（Q3，与生产骨架同挪）：消费侧递给 imageCapture 的 attachBtn，
                 缺它 = 按钮置灰/拾取请求链路在夹具里恒不执行＝静默失测（P6 守卫锁此 id）。 -->
            <button id="imageAttachBtn" class="image-attach-btn is-vision-off" aria-disabled="true" title="当前模型未开启图片输入——点击前往设置开启" aria-label="添加图片"><span class="btn-icon" data-icon="image"></span></button>
            <button id="pauseBtn" hidden title="暂停生成" aria-label="暂停生成"><span class="btn-icon" data-icon="pause"></span></button>
            <button id="send"></button>
          </div>
        </div>
        <div class="composer-row composer-row--status">
          <div class="composer-status">
            <button id="currentRoleBadge" class="role-badge" type="button" title="点击管理角色包"></button>
            <!-- 能力徽章：同polishBtn，消费侧 null 守卫 ⇒ 缺它不崩但恒不渲染＝静默失测。 -->
            <span id="currentCapabilityBadge" class="capability-badge" hidden></span>
          </div>
          <!-- ④ 预算可视化：状态行右端上下文占用圆环；构成条 + 本轮注入回执行都在圆环 hover
               卡片内（2026-10-18 移入 / 2026-10-21 迁入，镜像生产 chatPanel.ts：卡片 = 明细文字 +
               构成条 + 回执行，输入条只留圆环单信号） -->
          <div id="contextOccupancy" class="context-ring" hidden>
            <svg class="context-ring__svg" viewBox="0 0 40 40" aria-hidden="true">
              <circle class="context-ring__track" cx="20" cy="20" r="16" />
              <circle class="context-ring__fill" id="occFill" cx="20" cy="20" r="16" />
            </svg>
            <span class="context-ring__percent" id="occPercent">0%</span>
            <!-- 状态抽屉主入口（ENTRY-ON-RING-1，镜像生产 chatPanel.ts）：缺它 = 环入口链路
                 在夹具里恒不执行＝静默失测，守卫锁这些 id。 -->
            <button id="occDockEntry" class="context-ring__entry" type="button" aria-expanded="false"></button>
            <span id="occDockBadge" class="context-ring__badge" hidden></span>
            <div class="context-ring__tip" id="occTip" role="tooltip">
              <div class="context-ring__tip-text" id="occTipText"></div>
              <div id="occSegments" class="context-segments" hidden></div>
              <!-- 本轮注入回执行（HOST-CTX-4 ②，镜像生产 chatPanel.ts：2026-10-21 由状态行徽记迁入卡片底部） -->
              <div id="occInjection" class="context-ring__injection" hidden></div>
              <div id="occEntryHint" class="context-ring__hint" hidden></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
`;

/**
 * 跨用例累积泄漏的 createChatView 销毁句柄（flake 根因：全局监听器未移除）
 * 本模块顶层注册 afterEach 统一销毁——任何 import 本模块的测试文件都获得该守护。
 *
 * 🔴 **必须是列表、不能是单槽**（2026-10-30 实证）：单槽 `let dispose` 下，同一用例
 * 内 mount 两次只会记住最后一次，前一个 view 的 document 级监听（右键菜单委托、
 * 选区复制 guard、采集层 paste）**永不卸载**。这些陈旧 view 会继续响应后续用例的
 * contextmenu / keydown，把 chip / 菜单画进已脱离文档的旧节点 —— 表现为「单跑绿、
 * 整文件跑红」的顺序依赖假红（COPY-2 引用事务用例首踩）。当前文件内有 6 处同 it
 * 双 mount。
 */
let chatViewDisposers: Array<() => void> = [];

// 每个用例结束后显式销毁，防止 window/document 全局监听器跨用例累积泄漏（flake 根因）
afterEach(() => {
  for (const dispose of chatViewDisposers) dispose();
  chatViewDisposers = [];
});

/**
 * 挂载 createChatView 并返回 postMessage mock（ready 消息在此被捕获）
 *
 * @param form 挂载形态（缺省 self = 侧栏；assistant = 托管页）。形态是挂载常量，
 *   由 buildHtml 写进 body[data-form]；这里按同一口径播种，无运行时切换消息。
 */
export function mountChatView(form: 'self' | 'assistant' = 'self'): {
  postMessage: ReturnType<typeof vi.fn>;
} {
  // 🔴 `innerHTML` 只重置**子树**，body 自身的 class 会跨用例残留（2026-10-22
  // UI-CONFIRM-FIT-1 实锤：上一用例留下的 `confirm-active` 让下一用例首个断言直接拿到
  // true，表现为「新写的判据一开始就是 true」的假红，并且掩盖真正的污染源）。
  // fresh page 语义 = body 无任何类（真实 webview 每次 getHtml 重建 body）。
  // 与 _dockExpanded / 定时器等同类：凡「挂在全局宿主上的态」，mount 必须重置到初值。
  document.body.className = '';
  // 形态同理：`data-form` 也是挂在 body 上的全局态，innerHTML 重置不到它
  // （不重置 ⇒ 上一用例的 assistant 形态会漏进下一用例的「默认自助」断言）
  document.body.dataset.form = form;
  document.body.innerHTML = HTML;
  const postMessage = vi.fn();
  const view = createChatView({
    acquireVsCodeApi: () => ({ postMessage }),
    window: window as unknown as Window,
  });
  chatViewDisposers.push(view.dispose);
  return { postMessage };
}

/**
 * 向 webview 分发一条 extension → webview 消息。
 * 审批请求统一补生产必填的 timeoutMs；专门模拟协议缺字段的用例须传 preserveInvalid。
 */
export function dispatch(msg: unknown, options?: { preserveInvalid?: boolean }): void {
  let data = msg;
  if (
    !options?.preserveInvalid &&
    typeof msg === 'object' &&
    msg !== null &&
    (msg as { type?: unknown }).type === 'write_confirm_request' &&
    !('timeoutMs' in msg)
  ) {
    data = { ...msg, timeoutMs: 30 * 60 * 1000 };
  }
  window.dispatchEvent(new MessageEvent('message', { data }));
}

/**
 * 发送 `turn_update` 状态快照（按钮语义唯一真源）
 *
 * 按钮语义（loading/icon/title/disabled）只由 `turn_update.state` 驱动，
 * legacy `status` / `pause_pending` 不参与骨架容器。本辅助统一收口各用例的
 * 驱动消息构造，rounds 取空数组（按钮语义不消费 rounds）。
 */
export function dispatchTurn(state: TurnState): void {
  dispatch({ type: 'turn_update', rounds: [], state });
}

/**
 * 收集一条 AI 消息块内全部正文的 textContent（单容器结构：正文 = 该轮唯一 .msg-body）。
 * Markdown 段落 <p> 产生的换行符对「正文语义拼接断言」无意义，统一移除后比对。
 *
 * @param el  assistant 消息根节点（.msg.assistant）
 * @returns  去除首尾空白与段落换行的完整正文文本
 */
export function collectAllBodyText(el: Element): string {
  return Array.from(el.querySelectorAll('.msg-body'))
    .map((b) => (b as HTMLElement).textContent ?? '')
    .join('')
    .replace(/\r?\n/g, '')
    .trim();
}
