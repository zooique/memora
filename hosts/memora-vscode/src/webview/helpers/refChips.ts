/**
 * 文件引用 chip：只负责 DOM 与交互回调，不持有引用状态。
 * 引用状态由 chatView 持有；钉住排序只影响渲染，失效项保留且仍可移除。
 */

import * as l10n from '@vscode/l10n';
import type { ChatRef } from '../../shared/protocol.js';
import { formatRefRange, normalizeRefRange } from '../../shared/refKey.js';
import { getIconSvg } from '../scripts/icons.js';

/** 引用 chip 的交互回调；引用状态由调用方持有，本模块只上报动作。 */
export interface RefChipHandlers {
  /** 打开并定位引用；上行只含 path/kind/range，不含 pinned/missing。 */
  onOpen(ref: ChatRef): void;
  /** 切换钉住：只决定发送后是否保留，不移除引用。 */
  onTogglePin(ref: ChatRef): void;
  /** 移除一条引用；同文件的不同选区按各自引用身份处理。 */
  onRemove(ref: ChatRef): void;
  /** 清空文件引用（含钉住项），不影响其他附件。 */
  onClearAll(): void;
}

/**
 * 可见文本只取路径末段；完整路径仍用于 title、aria-label、打开与发送。
 * 输入约定为 POSIX `/` 分隔的规范相对路径；空末段时返回原串。
 * 同名文件的可见标签不消歧，靠 title 区分。
 */
export function refDisplayName(path: string): string {
  const segs = path.split('/');
  return segs[segs.length - 1] || path;
}

/** 向调用方已清空的附件行追加文件引用与清空按钮；其他附件及行内顺序由调用方负责。 */
export function appendRefChips(
  row: HTMLElement,
  refs: readonly ChatRef[],
  handlers: RefChipHandlers,
): void {
  // 稳定排序：钉住项置顶，同组保持原顺序；不修改调用方的 refs。
  const ordered = [...refs].sort((a, b) => Number(b.pinned) - Number(a.pinned));
  for (const ref of ordered) {
    const chip = document.createElement('span');
    chip.className = 'skill-chip';
    // is-pinned 仅作状态与测试锚点，钉住视觉在 pin 按钮上。
    if (ref.pinned) {
      chip.classList.add('is-pinned');
    }
    const icon = document.createElement('span');
    icon.className = 'skill-chip__icon';
    icon.innerHTML = getIconSvg(ref.kind === 'folder' ? 'folder' : 'file', 11, 11);
    icon.setAttribute('aria-hidden', 'true');
    chip.appendChild(icon);
    // 非法区间按整文件引用处理：不显示行号，也不把 range 放进打开载荷。
    const markedRange = normalizeRefRange(ref.range);
    const label = `${ref.path}${formatRefRange(markedRange)}`;
    // 路径与行号共用同一打开动作；range 保持协议的 1-based 闭区间。
    const openRef = (): void => {
      handlers.onOpen({
        path: ref.path,
        kind: ref.kind,
        ...(markedRange ? { range: markedRange } : {}),
      });
    };
    const name = document.createElement('span');
    name.className = 'skill-chip__name';
    name.textContent = refDisplayName(ref.path);
    // 给用户的行号提示使用自然语句，不复用 #L5-L24 形式的协议标签。
    const rangeHint = markedRange
      ? l10n.t(
          ' and locates line {0}',
          `${markedRange.start}${markedRange.start === markedRange.end ? '' : `-${markedRange.end}`}`,
        )
      : '';
    // title 保留完整路径；正常引用说明「仅指针、按需读取」，失效引用说明仍可移除。
    name.title = ref.missing
      ? l10n.t(
          'This reference is no longer valid (the file no longer exists); it can still be removed. Original path: {0}',
          ref.path,
        )
      : l10n.t(
          'Pointer only; the model reads the content on demand (no budget cost). Click to open in the editor{0} ({1})',
          rangeHint,
          ref.path,
        );
    // span 不是原生按钮，需补齐键盘操作。
    name.setAttribute('role', 'button');
    name.tabIndex = 0;
    name.addEventListener('click', openRef);
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openRef();
      }
    });
    chip.appendChild(name);
    if (markedRange) {
      // 行号单独成 span，避免继承文件名的省略号截断。
      const rng = document.createElement('span');
      rng.className = 'skill-chip__range';
      rng.textContent = formatRefRange(markedRange);
      rng.title = name.title;
      rng.setAttribute('role', 'button');
      rng.tabIndex = 0;
      rng.addEventListener('click', openRef);
      rng.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openRef();
        }
      });
      chip.appendChild(rng);
    }
    // missing 只能由宿主判定；失效项不静默删除，仍展示并允许移除。
    if (ref.missing) {
      chip.classList.add('is-missing');
      const missingNote = document.createElement('span');
      missingNote.className = 'skill-chip__note';
      missingNote.textContent = l10n.t('Invalid (file no longer exists)');
      chip.appendChild(missingNote);
    }
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'skill-chip__pin';
    if (ref.pinned) {
      pin.classList.add('is-on');
    }
    pin.innerHTML = getIconSvg(ref.pinned ? 'lock' : 'lock-open', 11, 11);
    pin.setAttribute('aria-pressed', String(ref.pinned));
    pin.setAttribute(
      'title',
      // 与技能 chip 共用钉住文案：钉住项发送后保留，未钉住项发送后清除。
      ref.pinned ? l10n.t('Unpin (cleared after sending)') : l10n.t('Pinned (kept after sending)'),
    );
    pin.setAttribute(
      'aria-label',
      ref.pinned ? l10n.t('Unpin: {0}', label) : l10n.t('Pin: {0}', label),
    );
    pin.addEventListener('click', () => handlers.onTogglePin(ref));
    chip.appendChild(pin);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'skill-chip__remove';
    remove.innerHTML = getIconSvg('close', 11, 11);
    remove.setAttribute('title', l10n.t('Remove reference: {0}', label));
    remove.setAttribute('aria-label', l10n.t('Remove reference: {0}', label));
    remove.addEventListener('click', () => handlers.onRemove(ref));
    chip.appendChild(remove);
    row.appendChild(chip);
  }
  // 有文件引用即提供批量清空；只清这一组，不影响会话引用、图片或其他附件。
  // 调用方更新 currentRefs 后会发 pin 上行；草稿态无会话 id 时宿主不落盘，本模块不直接发消息。
  if (refs.length > 0) {
    const clearAll = document.createElement('button');
    clearAll.type = 'button';
    clearAll.className = 'ref-chips__clear';
    clearAll.innerHTML = getIconSvg('close', 11, 11);
    clearAll.setAttribute('title', l10n.t('Clear all references (including pinned)'));
    clearAll.setAttribute('aria-label', l10n.t('Clear all references'));
    clearAll.addEventListener('click', () => handlers.onClearAll());
    row.appendChild(clearAll);
  }
}
