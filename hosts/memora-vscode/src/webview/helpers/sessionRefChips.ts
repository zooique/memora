/**
 * 会话引用 chip（附件行成员）
 *
 * 来源 = 助手页内嵌工作台抽屉（`assistantWorkbenchDrawer`）的「引用会话（读摘要）」按钮：
 * 点一下把那条会话挂到**下一轮**上下文，输入区附件行出现一枚 chip，发送后即清（无钉住）。
 *
 * 本模块**只产 DOM 与纯函数、不持状态**：`currentSessionRefs` 的唯一真源在 chatView，
 * 交互一律经回调回流（与 `refChips` 同构）。会话引用是**指针**：真实读取发生在模型侧
 * （`read_memory_summary`，`{ sid }`），本模块与挂载动作都不读会话内容。
 *
 * 标签为什么带 sid 尾段：会话标题在首轮后不再更新，只有 sid 稳定——标题给人认，
 * 尾段给「同一标题的会话」消歧。纯函数单独导出，便于单测去重与标签而不搭 DOM。
 *
 * @module sessionRefChips
 */
import * as l10n from '@vscode/l10n';
import type { SessionRef } from '../../shared/protocol.js';
import { getIconSvg } from '../scripts/icons.js';

/** 会话 chip 的交互出口（状态归调用方，本模块不写 `currentSessionRefs`） */
export interface SessionRefChipHandlers {
  /** 移除单条（✕）：按 sessionId 过滤由调用方完成 */
  onRemove(ref: SessionRef): void;
}

/**
 * 取会话 id 的末段（`2026-11-30-abc` → `abc`）
 *
 * 会话 id 的形态是 `日期-尾段`；尾段是同一会话最短的稳定身份。id 不含分隔符时回退原串，
 * 空串保持空串（调用方不会拿到 `undefined` 拼进 UI）。
 *
 * @param sessionId 会话标识
 * @returns 末段（无分隔符 = 原串）
 */
export function sessionRefShortId(sessionId: string): string {
  const segments = sessionId.split('-').filter((s) => s.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : sessionId;
}

/**
 * 会话 chip 的可见标签：`标题 · sid 尾段`（无标题 / 标题与尾段同值 ⇒ 只显示尾段）
 *
 * @param ref 会话引用
 * @returns 可见文案
 */
export function sessionRefChipLabel(ref: SessionRef): string {
  const tail = sessionRefShortId(ref.sessionId);
  const title = (ref.title ?? '').trim();
  return title && title !== tail ? `${title} · ${tail}` : tail;
}

/**
 * 追加一条会话引用（按 sessionId 去重，已存在则原样返回新数组）
 *
 * 去重判据只有 sessionId：同一会话的标题快照可能不同，但身份不变；重复挂载不产生第二枚 chip。
 *
 * @param list 当前会话引用（真源在调用方）
 * @param next 待追加引用
 * @returns 新数组（调用方据此整体替换，便于触发重绘）
 */
export function appendSessionRef(list: readonly SessionRef[], next: SessionRef): SessionRef[] {
  if (list.some((r) => r.sessionId === next.sessionId)) return [...list];
  return [...list, next];
}

/**
 * 把会话 chip 追加到附件行
 *
 * 复用 `.skill-chip*` 形态（不造新视觉范式）：图标 + 标签 + ✕；无 🔒（会话引用没有钉住语义，
 * 发送后一律清除）。完整 sid 与「只读摘要」的说明放 title / aria-label——可见文本过长会挤爆
 * 窄面板，且这两项信息是「hover 才需要」的精确层。
 *
 * @param row 附件行容器（已清空、非隐藏）
 * @param refs 当前会话引用全量（唯一真源在调用方）
 * @param handlers 交互出口
 */
export function appendSessionRefChips(
  row: HTMLElement,
  refs: readonly SessionRef[],
  handlers: SessionRefChipHandlers,
): void {
  for (const ref of refs) {
    const chip = document.createElement('span');
    chip.className = 'skill-chip session-chip';
    chip.dataset.sessionId = ref.sessionId;

    const icon = document.createElement('span');
    icon.className = 'skill-chip__icon';
    icon.innerHTML = getIconSvg('assistant', 11, 11);
    icon.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'skill-chip__name';
    name.textContent = sessionRefChipLabel(ref);
    // 诚实措辞：模型读的是轮次摘要，不是原始对话——避免用户误以为「整段聊天已被塞进去」
    name.title = l10n.t(
      'Round summaries only, read on demand via read_memory_summary; raw dialogue is not included. ({0})',
      ref.sessionId,
    );

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'skill-chip__remove';
    remove.innerHTML = getIconSvg('close', 11, 11);
    const removeLabel = l10n.t('Remove referenced session: {0}', ref.sessionId);
    remove.setAttribute('title', removeLabel);
    remove.setAttribute('aria-label', removeLabel);
    remove.addEventListener('click', () => handlers.onRemove(ref));

    chip.append(icon, name, remove);
    row.appendChild(chip);
  }
}
