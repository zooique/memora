/**
 * 问答闭环容器底栏（ACTIONS-SSOT-1）
 *
 * 底栏 = 复制整链 + 轮级动作（真源 `components/roundActions`）+ 时间戳。
 * 判据与执行全部在真源；本文件只做三件**呈现差异段**：
 *   ① 图标按钮形态（DOM 契约：.msg-copy-icon / .msg-regenerate-icon / .msg-fork-icon /
 *      .msg-delete-icon，顺序 = 复制 → 重新生成 → 分叉 → 删除）；
 *   ② 从 DOM 读取轮级锚点（`roundActionCtx` 单点：构建 / 点击 / 锁刷新三处共用）；
 *   ③ 整链文本提取（`roundChainText`，底栏专属——菜单不做「复制整链」）。
 *
 * 为什么外置：chatView 逼近 max-lines 闸（阈值与取数口径同源见 `eslint.config.mjs`），
 * 本模块接管底栏后 chatView 净减行；同时「段级 .msg-footer」已退役（容器底栏是唯一可见
 * 操作面，旧段级 footer 恒被 CSS 隐藏），留着就是第三份动作面（不带伤原则：接管即退役）。
 */
import * as l10n from '@vscode/l10n';

import type { WebviewToExtensionMessage } from '../../shared/protocol.js';
import { copyText } from '../helpers/selectionClipboard.js';
import { fmtTime } from '../helpers/fmtTime.js';
import { ROUND_ACTIONS, findRoundAction, type RoundActionCtx } from '../components/roundActions.js';
import { createIcon } from './icons.js';

/** 底栏图标按钮类名（DOM / 测试契约；呈现映射归本面，真源表不掺 UI 类名） */
const BTN_CLASS: Record<(typeof ROUND_ACTIONS)[number]['id'], string> = {
  regenerate: 'msg-regenerate-icon',
  fork: 'msg-fork-icon',
  'delete-turn': 'msg-delete-icon',
};

/**
 * 从容器解析轮级动作锚点（**单一读取点**）。
 *
 * 为什么读 DOM 而不缓存：`commitTurnTs` / `commitRoundId` 都在建栏之后回填
 * （运行中 roundId 只写 `.msg`、不回填容器），缓存快照必然过期。
 *
 * @param group 容器元素（可为 null：按钮尚未入树时的兜底）
 * @returns 空锚（不可用）或本轮真实锚点
 */
function roundActionCtx(group: HTMLElement | null): RoundActionCtx {
  if (!group) return { roundId: '', startedAt: '' };
  const firstSeg = group.querySelector<HTMLElement>('.msg.assistant');
  return {
    // 轮身份优先容器自身；运行中容器可能仍是空串 ⇒ 回退首段（commitRoundId 的回填位置）
    roundId: group.dataset.roundId || firstSeg?.dataset.roundId || '',
    // 起点 ts 仅喂时间戳显示（fmtTime）：不用作任何动作锚点（锚 = roundId）
    startedAt: firstSeg?.dataset.ts ?? '',
  };
}

/**
 * 整条问答的复制文本：用户提问 + 本轮全部 assistant 原始 Markdown。
 *
 * 用户提问取容器前一个兄弟（`.msg-wrapper`，其 textContent 即提问正文）；
 * assistant 段取 dataset.rawText（流式定稿后已是完整原文，不是渲染后的可见文本）。
 *
 * @param group 容器元素
 * @returns 以空行分隔的整链文本
 */
function roundChainText(group: HTMLElement): string {
  const parts: string[] = [];
  const user = group.previousElementSibling;
  if (user instanceof HTMLElement && user.classList.contains('msg-wrapper')) {
    const text = user.textContent?.trim();
    if (text) parts.push(text);
  }
  group.querySelectorAll<HTMLElement>('.msg.assistant').forEach((seg) => {
    const text = (seg.dataset.rawText ?? '').trim();
    if (text) parts.push(text);
  });
  return parts.join('\n\n');
}

/** 底栏构建参数 */
export interface RoundFooterOptions {
  /** 容器元素（footer 挂在其底部） */
  group: HTMLElement;
  /** 内容是否未定稿（流式 true → is-pending 隐藏；回放 / 一次性 false） */
  pending: boolean;
  /** 会话结构锁（建栏瞬间的锁态，决定轮级按钮初始 disabled） */
  locked: boolean;
  /** 发消息（chatView 注入 vscode.postMessage） */
  post: (msg: WebviewToExtensionMessage) => void;
  /**
   * 引用文本 → 输入区（chatView 注入 applyQuote，与右键引用选区同一出口）。
   * 仅 assistant 形态的「引用此回答」按钮消费；self 不注入也能建栏（缺省无按钮）。
   */
  quote?: (text: string) => void;
  /**
   * 挂载形态（ASSISTANT-WECHAT-UX-1）：缺省 `'self'` = 全量底栏（复制 + 三个轮级动作）；
   * `'assistant'` = 微信心智，只留「复制整链」——重新生成 / 分叉 / 删除是工程操作，
   * 不在脱手对话窗露面。判据只在呈现层取值；真源 `ROUND_ACTIONS` 与右键菜单逐字不动
   * （self 形态、右键菜单仍消费全集，避免改真源表带伤）。
   */
  form?: 'self' | 'assistant';
}

/**
 * 构建容器底栏（幂等：已有 footer 直接返回）。
 *
 * @param opts 见 {@link RoundFooterOptions}
 */
export function buildRoundGroupFooter(opts: RoundFooterOptions): void {
  const { group, pending, locked, post, quote, form = 'self' } = opts;
  // 幂等：同容器重复建栏会叠出两份操作行
  if (group.querySelector('.round-group__footer')) return;
  const footer = document.createElement('div');
  footer.className = 'round-group__footer';
  if (pending) footer.classList.add('is-pending');
  const actions = document.createElement('div');
  actions.className = 'round-group__actions';
  // 复制整链：底栏专属动作（菜单没有「复制整链」），故不入轮级真源表，避免两处定义同一动作
  const copyBtn = createIcon(
    'copy',
    l10n.t('Copy the whole Q&A (your prompt and all replies)'),
    'msg-copy-icon',
  );
  copyBtn.addEventListener('click', () => copyText(roundChainText(group)));
  actions.appendChild(copyBtn);
  // 引用此回答（BUBBLE-QUOTE-1）：助手形态专属。整条正文 = 本轮所有 assistant 段的原始
  // Markdown（不含用户提问——「引用此类气泡正文」的拍板口径），复用聊天窗注入的 applyQuote
  // 出口，与右键引用选区同一胶囊链。self 形态不建此按钮，逐字不变。
  // 按钮恒建、点击时才读 rawText：建栏时流式正文尚未回填（写点在 chatView 的流式追加处），
  // 建栏期取值会恒空 ⇒ 与 roundActionCtx 同范式，运行时读 DOM 才是唯一可信时点。
  if (form === 'assistant' && quote) {
    const quoteBtn = createIcon('quote', l10n.t('Quote this answer'), 'msg-quote-icon');
    quoteBtn.addEventListener('click', () => {
      const answerText = [...group.querySelectorAll<HTMLElement>('.msg.assistant')]
        .map((seg) => (seg.dataset.rawText ?? '').trim())
        .filter(Boolean)
        .join('\n\n');
      if (answerText) quote(answerText);
    });
    actions.appendChild(quoteBtn);
  }
  // 失败重试（RECOVERY-RETRY-1）：助手形态按微信心智不露工程操作，但「重发」是聊天级动作
  // （对应气泡旁的红色叹号重发）。按钮恒建、默认隐藏，由收场点按终态显形；
  // 执行复用轮级真源表 regenerate（删本轮及之后 + 重发原文），不新造重试协议。
  // 已完成轮不露——regenerate 有破坏性，脱手窗里误点的代价是丢后续轮。
  if (form === 'assistant') {
    const retry = findRoundAction('regenerate');
    if (retry) {
      const btn = createIcon(retry.icon, retry.title(), BTN_CLASS[retry.id]);
      btn.dataset.roundAction = 'retry';
      btn.hidden = true;
      btn.addEventListener('click', () => {
        // 点击时重读锚点：骨架期建栏尚无 roundId
        const live = roundActionCtx(group);
        if (!live.roundId) return;
        retry.run(live, { post });
      });
      actions.appendChild(btn);
    }
  }
  // 轮级动作：文案 / 图标 / 判据 / 执行全部取自真源，本面只负责图标按钮形态。
  // 助手形态只留复制整链（微信心智：脱手对话窗不露工程操作）；self 形态逐字走全集。
  // 真源表 ROUND_ACTIONS 本身不改——右键菜单与 self 底栏仍消费全集，避免改判据带伤。
  if (form === 'self') {
    const ctx = roundActionCtx(group);
    ROUND_ACTIONS.forEach((action) => {
      // title 是方法（真源表在语言包就绪前求值，字符串会把语言写死）
      const btn = createIcon(action.icon, action.title(), BTN_CLASS[action.id]);
      btn.dataset.roundAction = action.id;
      btn.disabled = !action.available(ctx, locked);
      btn.addEventListener('click', () => {
        // 点击时重读锚点（建栏后 commitTurnTs / commitRoundId 可能已回填）
        action.run(roundActionCtx(group), { post });
      });
      actions.appendChild(btn);
    });
  }
  footer.appendChild(actions);
  // 时间戳：锚 = 本轮起点（首段 ts）；流式建栏时为空，由 settleRoundFooter 补写。
  // 助手形态也要时间（微信气泡流保留时刻），独立取锚，不依赖 self 分支内的 ctx。
  const time = fmtTime(roundActionCtx(group).startedAt);
  if (time) {
    const timeEl = document.createElement('span');
    timeEl.className = 'msg-time';
    timeEl.textContent = time;
    footer.appendChild(timeEl);
  }
  group.appendChild(footer);
}

/**
 * 终态显形（settle 单点）：移除 is-pending + 按当前锚补建缺失的时间戳。
 *
 * 运行时建栏时首段 `dataset.ts` 恒空 → 时间戳元素未创建；settle 前 commitTurnTs 已回填，
 * 本函数经同一个 `roundActionCtx` 读取点补建（不另写第二份「首段 ts」提取——旧实现
 * 在 chatView 里重新 `querySelector('.msg.assistant')` 属平行判据）。
 *
 * @param group 容器（无 footer 时什么也不做：诚实的「未建栏」由调用方自己决策）
 * @param failed 本轮终态是否为失败/中断：助手形态据此显形重试按钮，其余形态无副作用
 */
export function settleRoundGroupFooter(group: HTMLElement, failed = false): void {
  const footer = group.querySelector<HTMLElement>('.round-group__footer');
  if (!footer) return;
  footer.classList.remove('is-pending');
  const retry = footer.querySelector<HTMLElement>('[data-round-action="retry"]');
  if (retry) retry.hidden = !failed;
  const time = fmtTime(roundActionCtx(group).startedAt);
  if (time && !footer.querySelector('.msg-time')) {
    const timeEl = document.createElement('span');
    timeEl.className = 'msg-time';
    timeEl.textContent = time;
    footer.appendChild(timeEl);
  }
}

/**
 * 按当前锁态刷新全部轮级动作按钮的 disabled（单一刷新入口）。
 *
 * 取代旧的「删除按钮 / 分叉按钮各扫一遍 + 各写一份锚点提取」双实现——
 * 现由真源 `available()` 统一裁决，锁刷新与菜单弹出时判据天然同源。
 *
 * @param root   扫描根（通常 document）
 * @param locked 当前会话结构锁
 */
export function refreshRoundActionButtons(root: ParentNode, locked: boolean): void {
  root.querySelectorAll<HTMLButtonElement>('[data-round-action]').forEach((btn) => {
    const action = findRoundAction(btn.dataset.roundAction ?? '');
    if (!action) return; // 未知 id 不猜语义：留旧态而非静默放开
    btn.disabled = !action.available(
      roundActionCtx(btn.closest<HTMLElement>('.round-group')),
      locked,
    );
  });
}
